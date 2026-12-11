//! 速率限制：注册按客户端 IP，登录按“IP+账号”和“IP”双计数，均使用 Redis 原子计数。
//!
//! 注册与 Java 一致，默认按客户端 IP 计数，默认 5 次 / 600 秒。计数用 Lua
//! `INCR` + 首次 `PEXPIRE` 原子完成；Redis 故障时返回 [`RateLimitOutcome::Unavailable`]，
//! 绝不回退到内存无上限放行。
//!
//! 登录采用“原子预占”：校验密码前在一个 Lua 中读取两个计数器，任一已达上限即拒绝；
//! 否则两个都自增，占用本次尝试的名额（并发突发也无法越过上限）。凭据错误保持预占，
//! 成功登录则删除“IP+账号”计数并把 IP 计数减一，因此成功不消耗额度。

use std::net::IpAddr;
use std::time::Duration;

use fred::clients::Client;
use fred::prelude::*;
use sha2::{Digest, Sha256};

/// 注册计数：ARGV `[window_ms]`；返回 `{自增后的计数, 剩余 TTL(ms)}`。
const INCR_SCRIPT: &str = r#"
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return {count, redis.call('PTTL', KEYS[1])}
"#;

/// 归还单槽额度（用于并发重复请求冲突时回退多余计数，不为负且保留原 TTL）。
const RELEASE_SUBJECT_SCRIPT: &str = r#"
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if current > 0 then
  redis.call('DECR', KEYS[1])
end
return 1
"#;

/// 幂等限流：KEYS `[count_key, dedup_key]`，ARGV `[max_attempts, window_ms]`；
/// 若 `dedup_key` 已存在则直接放行（不重复扣减配额）；否则若 `count >= max_attempts`
/// 返回限流与剩余 TTL，未达上限时原子递增并写入 `dedup_key`，其过期时间严格受当前计数窗口
/// 剩余 TTL 约束（避免窗口末端的失败请求跨窗口绕过下一窗口配额）。
const INCR_IDEMPOTENT_SCRIPT: &str = r#"
if redis.call('EXISTS', KEYS[2]) == 1 then
  return {0, 0}
end
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local max_attempts = tonumber(ARGV[1])
if current >= max_attempts then
  return {1, redis.call('PTTL', KEYS[1])}
end
local count = redis.call('INCR', KEYS[1])
local ttl = tonumber(ARGV[2])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ttl)
  redis.call('SET', KEYS[2], '1', 'PX', ttl)
else
  local remaining = redis.call('PTTL', KEYS[1])
  if remaining > 0 then
    redis.call('SET', KEYS[2], '1', 'PX', remaining)
  elseif remaining == 0 then
    -- Counter is in its final expiry millisecond: preserve its original expiry
    -- without renewing the full window, and do not write a lingering dedup key.
  else
    redis.call('PEXPIRE', KEYS[1], ttl)
    redis.call('SET', KEYS[2], '1', 'PX', ttl)
  end
end
return {0, 0}
"#;

/// 登录原子预占：KEYS `[acct, ip]`，ARGV `[max_acct, max_ip, window_ms]`；
/// 返回 `{是否触发, 剩余 TTL(ms)}`。任一已达上限则只读返回、不自增；否则两个都 `INCR`
/// （首次自增时 `PEXPIRE`）并返回允许。这样每个进行中的尝试都先占一个名额，杜绝突发绕过。
const LOGIN_ACQUIRE_SCRIPT: &str = r#"
local acct = tonumber(redis.call('GET', KEYS[1]) or '0')
local ip = tonumber(redis.call('GET', KEYS[2]) or '0')
local max_acct = tonumber(ARGV[1])
local max_ip = tonumber(ARGV[2])
if acct >= max_acct or ip >= max_ip then
  local ttl = 0
  if acct >= max_acct then ttl = redis.call('PTTL', KEYS[1]) end
  if ip >= max_ip then
    local t = redis.call('PTTL', KEYS[2])
    if t > ttl then ttl = t end
  end
  return {1, ttl}
end
local a = redis.call('INCR', KEYS[1])
if a == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[3]) end
local b = redis.call('INCR', KEYS[2])
if b == 1 then redis.call('PEXPIRE', KEYS[2], ARGV[3]) end
return {0, 0}
"#;

/// 成功登录后的额度归还不消耗额度：KEYS `[acct, ip]`；删除“IP+账号”计数，
/// IP 计数在大于 0 时原子 `DECR`（不把不存在的 key 变成 -1，也不清除 TTL）。
const LOGIN_RELEASE_SCRIPT: &str = r#"
redis.call('DEL', KEYS[1])
local current = tonumber(redis.call('GET', KEYS[2]) or '0')
if current > 0 then
  redis.call('DECR', KEYS[2])
end
return 1
"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RateLimitOutcome {
    Allowed,
    /// 达到上限；`retry_after_seconds` 为触发上限计数器的剩余 TTL（向上取整，至少 1 秒）。
    Limited {
        retry_after_seconds: i64,
    },
    Unavailable,
}

/// 由毫秒 TTL 换算剩余秒数：向上取整，至少 1。
fn retry_after_seconds(ttl_ms: i64) -> i64 {
    (ttl_ms.max(1) + 999) / 1000
}

/// 限流 key 使用的客户端来源：IPv4 取完整地址；IPv6 取 /64 前缀。
///
/// 一个用户通常可以自由使用整段 /64，按完整 IPv6 计数等于没有上限。
/// IPv4-mapped IPv6（`::ffff:a.b.c.d`）按其 IPv4 计数，避免同一来源两种写法各占一份额度。
pub fn client_bucket(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => v4.to_string(),
            None => {
                let segments = v6.segments();
                format!(
                    "{:x}:{:x}:{:x}:{:x}::/64",
                    segments[0], segments[1], segments[2], segments[3]
                )
            }
        },
    }
}

/// 规范化账号标识（trim + 小写）后取 sha256 前 16 位十六进制，避免明文标识写入 Redis key。
pub fn identity_key(identity: &str) -> String {
    let normalized = identity.trim().to_lowercase();
    let digest = Sha256::digest(normalized.as_bytes());
    let mut hex = String::with_capacity(16);
    for byte in digest.iter().take(8) {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// 幂等请求键（仅 trim，保留大小写，与 PostgreSQL `client_request_id` 一致）取 sha256 前 32 位十六进制。
pub fn request_id_key(request_id: &str) -> String {
    let normalized = request_id.trim();
    let digest = Sha256::digest(normalized.as_bytes());
    let mut hex = String::with_capacity(32);
    for byte in digest.iter().take(16) {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

#[derive(Clone)]
pub struct RegisterRateLimiter {
    redis: Client,
    namespace: String,
    max_attempts: i64,
    window_ms: i64,
    command_timeout: Duration,
}

impl RegisterRateLimiter {
    pub fn new(
        redis: Client,
        namespace: impl Into<String>,
        max_attempts: u32,
        window: Duration,
        command_timeout: Duration,
    ) -> Self {
        Self {
            redis,
            namespace: namespace.into(),
            max_attempts: i64::from(max_attempts.max(1)),
            window_ms: i64::try_from(window.as_millis().max(1)).unwrap_or(i64::MAX),
            command_timeout,
        }
    }

    pub async fn try_acquire(&self, ip: IpAddr) -> RateLimitOutcome {
        self.try_acquire_subject(&client_bucket(ip)).await
    }

    /// 按任意来源标识计数（例如账号 public_id）；与 [`Self::try_acquire`] 共用窗口与上限。
    pub async fn try_acquire_subject(&self, subject: &str) -> RateLimitOutcome {
        let key = format!("{}:{}", self.namespace, subject);
        // 依赖卡住时按不可用处理，绝不无上限放行。
        let count = tokio::time::timeout(
            self.command_timeout,
            self.redis.eval::<(i64, i64), _, _, _>(
                INCR_SCRIPT,
                vec![key],
                vec![self.window_ms.to_string()],
            ),
        )
        .await;
        match count {
            Ok(Ok((count, _))) if count <= self.max_attempts => RateLimitOutcome::Allowed,
            Ok(Ok((_, ttl_ms))) => RateLimitOutcome::Limited {
                retry_after_seconds: retry_after_seconds(ttl_ms),
            },
            Ok(Err(_)) | Err(_) => RateLimitOutcome::Unavailable,
        }
    }

    /// 并发冲突/未命中时归还 1 次槽位，不为负且不重置窗口 TTL。
    pub async fn release_subject(&self, subject: &str) {
        let key = format!("{}:{}", self.namespace, subject);
        let _ = tokio::time::timeout(
            self.command_timeout,
            self.redis.eval::<i64, _, _, _>(
                RELEASE_SUBJECT_SCRIPT,
                vec![key],
                Vec::<String>::new(),
            ),
        )
        .await;
    }

    /// 按 `(subject, request_id)` 原子幂等扣减配额：同一幂等键的并发重放只消耗 1 次额度。
    pub async fn try_acquire_subject_idempotent(
        &self,
        subject: &str,
        request_id: &str,
    ) -> RateLimitOutcome {
        let count_key = format!("{}:{}", self.namespace, subject);
        let dedup_key = format!(
            "{}:req:{}:{}",
            self.namespace,
            subject,
            request_id_key(request_id)
        );
        let result = tokio::time::timeout(
            self.command_timeout,
            self.redis.eval::<(i64, i64), _, _, _>(
                INCR_IDEMPOTENT_SCRIPT,
                vec![count_key, dedup_key],
                vec![self.max_attempts.to_string(), self.window_ms.to_string()],
            ),
        )
        .await;
        match result {
            Ok(Ok((0, _))) => RateLimitOutcome::Allowed,
            Ok(Ok((_, ttl_ms))) => RateLimitOutcome::Limited {
                retry_after_seconds: retry_after_seconds(ttl_ms),
            },
            Ok(Err(_)) | Err(_) => RateLimitOutcome::Unavailable,
        }
    }
}

/// 登录限流：同一窗口内分别按“客户端 IP + 规范化账号”和“客户端 IP”统计尝试次数。
///
/// 两个计数器独立：账号维度避免他人故意输错锁死真实用户（不做只按账号的全局锁），
/// IP 维度限制单来源的横向猜解。校验密码前原子预占名额，并发突发无法越过上限；
/// 凭据错误保持占用，成功登录归还额度。
#[derive(Clone)]
pub struct LoginRateLimiter {
    redis: Client,
    namespace: String,
    max_per_account: i64,
    max_per_ip: i64,
    window_ms: i64,
    command_timeout: Duration,
}

impl LoginRateLimiter {
    pub fn new(
        redis: Client,
        namespace: impl Into<String>,
        max_per_account: u32,
        max_per_ip: u32,
        window: Duration,
        command_timeout: Duration,
    ) -> Self {
        Self {
            redis,
            namespace: namespace.into(),
            max_per_account: i64::from(max_per_account.max(1)),
            max_per_ip: i64::from(max_per_ip.max(1)),
            window_ms: i64::try_from(window.as_millis().max(1)).unwrap_or(i64::MAX),
            command_timeout,
        }
    }

    fn ip_key(&self, ip: IpAddr) -> String {
        format!("{}:login:ip:{}", self.namespace, client_bucket(ip))
    }

    fn account_key(&self, ip: IpAddr, identity: &str) -> String {
        format!(
            "{}:login:acct:{}:{}",
            self.namespace,
            client_bucket(ip),
            identity_key(identity)
        )
    }

    /// 校验密码前原子预占一个名额：任一计数器已达上限则 `Limited`（不自增），
    /// 否则两个计数器都 `INCR` 并返回 `Allowed`。Redis 故障时 `Unavailable`（fail closed）。
    pub async fn acquire(&self, ip: IpAddr, identity: &str) -> RateLimitOutcome {
        let result = tokio::time::timeout(
            self.command_timeout,
            self.redis.eval::<(i64, i64), _, _, _>(
                LOGIN_ACQUIRE_SCRIPT,
                vec![self.account_key(ip, identity), self.ip_key(ip)],
                vec![
                    self.max_per_account.to_string(),
                    self.max_per_ip.to_string(),
                    self.window_ms.to_string(),
                ],
            ),
        )
        .await;
        match result {
            Ok(Ok((0, _))) => RateLimitOutcome::Allowed,
            Ok(Ok((_, ttl_ms))) => RateLimitOutcome::Limited {
                retry_after_seconds: retry_after_seconds(ttl_ms),
            },
            Ok(Err(_)) | Err(_) => RateLimitOutcome::Unavailable,
        }
    }

    /// 成功登录后归还额度：删除“IP+账号”计数并把 IP 计数减一（不为负、保留 TTL）。
    /// 失败只记录，不影响已通过的登录。
    pub async fn release(&self, ip: IpAddr, identity: &str) {
        let result = tokio::time::timeout(
            self.command_timeout,
            self.redis.eval::<i64, _, _, _>(
                LOGIN_RELEASE_SCRIPT,
                vec![self.account_key(ip, identity), self.ip_key(ip)],
                Vec::<String>::new(),
            ),
        )
        .await;
        if !matches!(result, Ok(Ok(_))) {
            tracing::warn!(
                target: "lycoris_backend::ratelimit",
                "登录成功但归还限流额度失败"
            );
        }
    }
}

/// 将 IPv4-mapped IPv6（`::ffff:127.0.0.1`）还原为 IPv4，确保双栈监听时与 `TRUSTED_PROXIES` 匹配。
fn canonical_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(_) => ip,
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(ip),
    }
}

/// 解析用于限流的客户端 IP。
///
/// 默认使用实际连接 IP；仅当连接来自显式配置的可信代理时才读取
/// `X-Forwarded-For` 第一段，避免调用方自选限流身份。坏 IP 回退连接 IP。
pub fn resolve_client_ip(
    connect_ip: Option<IpAddr>,
    headers: &axum::http::HeaderMap,
    trusted_proxies: &[IpAddr],
) -> IpAddr {
    let fallback = connect_ip
        .map(canonical_ip)
        .unwrap_or(IpAddr::from([0, 0, 0, 0]));
    let trusted = connect_ip.is_some_and(|ip| {
        let normalized = canonical_ip(ip);
        trusted_proxies
            .iter()
            .any(|proxy| canonical_ip(*proxy) == normalized)
    });
    if !trusted {
        return fallback;
    }
    let Some(forwarded) = headers.get("x-forwarded-for") else {
        return fallback;
    };
    let Ok(raw) = forwarded.to_str() else {
        return fallback;
    };
    raw.split(',')
        .next()
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .and_then(|part| part.parse::<IpAddr>().ok())
        .map(canonical_ip)
        .unwrap_or(fallback)
}

#[cfg(test)]
mod tests {
    use super::{client_bucket, identity_key, request_id_key, resolve_client_ip};
    use axum::http::{HeaderMap, HeaderValue};
    use std::net::IpAddr;

    fn headers(xff: Option<&str>) -> HeaderMap {
        let mut map = HeaderMap::new();
        if let Some(value) = xff {
            map.insert("x-forwarded-for", HeaderValue::from_str(value).unwrap());
        }
        map
    }

    #[test]
    fn untrusted_connection_ignores_forwarded_header() {
        let connect = IpAddr::from([10, 0, 0, 5]);
        let trusted: [IpAddr; 0] = [];
        assert_eq!(
            resolve_client_ip(Some(connect), &headers(Some("1.2.3.4")), &trusted),
            connect
        );
    }

    #[test]
    fn trusted_proxy_uses_first_forwarded_ip() {
        let connect = IpAddr::from([10, 0, 0, 5]);
        let trusted = [connect];
        assert_eq!(
            resolve_client_ip(Some(connect), &headers(Some("1.2.3.4, 10.0.0.1")), &trusted),
            IpAddr::from([1, 2, 3, 4])
        );
    }

    #[test]
    fn malformed_forwarded_falls_back_to_connection() {
        let connect = IpAddr::from([10, 0, 0, 5]);
        let trusted = [connect];
        assert_eq!(
            resolve_client_ip(Some(connect), &headers(Some("not-an-ip")), &trusted),
            connect
        );
    }

    #[test]
    fn ipv6_sources_share_one_bucket_per_64() {
        let parse = |value: &str| value.parse::<IpAddr>().unwrap();
        // 同一 /64 内任意换地址都落在同一计数器。
        assert_eq!(
            client_bucket(parse("2001:db8:1:2::1")),
            client_bucket(parse("2001:db8:1:2:ffff:abcd:1234:5678"))
        );
        assert_eq!(client_bucket(parse("2001:db8:1:2::1")), "2001:db8:1:2::/64");
        // 相邻 /64 仍是不同来源。
        assert_ne!(
            client_bucket(parse("2001:db8:1:2::1")),
            client_bucket(parse("2001:db8:1:3::1"))
        );
        // IPv4 与 IPv4-mapped IPv6 是同一来源。
        assert_eq!(client_bucket(parse("203.0.113.9")), "203.0.113.9");
        assert_eq!(client_bucket(parse("::ffff:203.0.113.9")), "203.0.113.9");
    }

    #[test]
    fn identity_key_normalizes_and_hashes() {
        // trim + 小写后同口径：用户名与邮箱共用一个键片段。
        assert_eq!(identity_key(" Alice "), identity_key("alice"));
        assert_eq!(
            identity_key("ALICE@Example.com"),
            identity_key(" alice@example.com ")
        );
        assert_eq!(
            identity_key("alice").len(),
            16,
            "取 sha256 前 8 字节 = 16 位十六进制"
        );
        assert_ne!(identity_key("alice"), identity_key("bob"));
        assert!(
            identity_key("alice")
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit()),
            "键片段必须是十六进制"
        );
    }

    #[test]
    fn request_id_key_trims_and_preserves_case() {
        assert_eq!(request_id_key("  Req-AbC  "), request_id_key("Req-AbC"));
        assert_ne!(
            request_id_key("Req-AbC"),
            request_id_key("req-abc"),
            "client_request_id 大小写敏感，Redis 去重键不得折叠大小写"
        );
        assert_eq!(request_id_key("Req-AbC").len(), 32);
    }

    #[tokio::test]
    async fn incr_idempotent_script_pttl_zero_preserves_expiry_and_writes_no_dedup() {
        use super::INCR_IDEMPOTENT_SCRIPT;
        use fred::prelude::{ClientLike as _, LuaInterface as _};

        let url =
            std::env::var("TEST_REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:56379".into());
        assert!(
            url.starts_with("redis://127.0.0.1:"),
            "only synthetic loopback Redis"
        );
        let client =
            fred::types::Builder::from_config(fred::types::config::Config::from_url(&url).unwrap())
                .build()
                .unwrap();
        client.init().await.unwrap();

        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let count_key = format!("lycoris:test:rl:pttl0:cnt:{suffix}");
        let dedup_key = format!("lycoris:test:rl:pttl0:req:{suffix}");
        // 在单次原子 Lua EVAL 中将 KEYS[1] 写入可控绝对过期时间（PX 12345），通过词法作用域拦截
        // `PTTL(KEYS[1])` 返回 0，其余所有命令（EXISTS/GET/INCR/PEXPIRE/SET）均透传给真实 Redis 8.10.1；
        // 零时间窗口依赖，100% 确定性验证生产 `INCR_IDEMPOTENT_SCRIPT` 在 `remaining == 0` 分支下：
        // 1) 真实调用了 `PTTL(KEYS[1])`（pttl_intercepted == 1）；
        // 2) 允许请求并递增计数到 2（outcome == 0, after_val == 2）；
        // 3) 计数器绝对到期毫秒 `PEXPIRETIME` 完全未被续期（pxat_unchanged == 1）；
        // 4) 不写入跨窗口残留的 dedup_key（dedup_exists == 0）。
        let harness = format!(
            r#"
local real_call = redis.call
real_call('SET', KEYS[1], '1', 'PX', 12345)
local before_pxat = real_call('PEXPIRETIME', KEYS[1])
local pttl_intercepted = 0
local res
do
  local redis = {{
    call = function(cmd, ...)
      if cmd == 'PTTL' and select(1, ...) == KEYS[1] then
        pttl_intercepted = pttl_intercepted + 1
        return 0
      end
      return real_call(cmd, ...)
    end
  }}
  res = (function()
{INCR_IDEMPOTENT_SCRIPT}
  end)()
end
local after_pxat = real_call('PEXPIRETIME', KEYS[1])
local dedup_exists = real_call('EXISTS', KEYS[2])
local after_val = tonumber(real_call('GET', KEYS[1]) or '0')
real_call('DEL', KEYS[1], KEYS[2])
return {{pttl_intercepted, res[1], after_val, (before_pxat > 0 and before_pxat == after_pxat) and 1 or 0, dedup_exists}}
"#
        );

        let (pttl_intercepted, outcome, after_val, pxat_unchanged, dedup_exists): (
            i64,
            i64,
            i64,
            i64,
            i64,
        ) = client
            .eval(
                &harness,
                vec![count_key, dedup_key],
                vec!["2".to_string(), "60000".to_string()],
            )
            .await
            .unwrap();
        assert_eq!(pttl_intercepted, 1, "应确定性进入 PTTL(KEYS[1]) == 0 分支");
        assert_eq!(outcome, 0, "剩余最后一个槽位应放行");
        assert_eq!(after_val, 2, "计数应原子递增至 2");
        assert_eq!(
            pxat_unchanged, 1,
            "PTTL == 0 时绝不得调用 PEXPIRE 将已满计数器续期成一整轮 60s"
        );
        assert_eq!(
            dedup_exists, 0,
            "PTTL == 0 时不得写入跨窗口残留的 dedup_key"
        );
    }
}
