//! Email challenges: required TLS, keyed digests, atomic single-use consumption
//! and per-email cooldown shared by registration and password recovery.
mod tencent_ses;
use crate::config::{Config, ConfigError};
use fred::{clients::Client, prelude::*};
use hmac::{Hmac, KeyInit, Mac};
use lettre::{
    AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor, message::Mailbox,
    transport::smtp::authentication::Credentials,
};
use serde::Deserialize;
use sha2::Sha256;
use std::{future::Future, net::IpAddr, pin::Pin, sync::Arc, time::Duration};
pub use tencent_ses::SesConfig;
use tokio::sync::Semaphore;

pub const CODE_TTL_SECONDS: u32 = 600;
pub const RESEND_SECONDS: u32 = 60;
pub const COOLDOWN_SECONDS: u32 = 3600;

// No Debug: these values contain authentication credentials.
#[derive(Clone)]
pub struct SmtpConfig {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub from: Mailbox,
}
impl SmtpConfig {
    pub fn from_env() -> Result<Option<Self>, ConfigError> {
        let read = |key: &'static str| {
            std::env::var(key)
                .ok()
                .filter(|s| !s.trim().is_empty())
                .ok_or(ConfigError::Missing(key))
        };
        let Ok(host) = read("SMTP_HOST") else {
            return Ok(None);
        };
        if read("SMTP_SECURITY")? != "starttls" {
            return Err(ConfigError::Invalid("SMTP_SECURITY"));
        }
        let port = read("SMTP_PORT")?
            .parse::<u16>()
            .map_err(|_| ConfigError::Invalid("SMTP_PORT"))?;
        if port == 0 {
            return Err(ConfigError::Invalid("SMTP_PORT"));
        }
        let from = Mailbox::new(
            Some(read("SMTP_FROM_NAME")?),
            read("SMTP_FROM_ADDRESS")?
                .parse()
                .map_err(|_| ConfigError::Invalid("SMTP_FROM_ADDRESS"))?,
        );
        Ok(Some(Self {
            host,
            port,
            username: read("SMTP_USERNAME")?,
            password: read("SMTP_PASSWORD")?,
            from,
        }))
    }
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Purpose {
    Register,
    ResetPassword,
}
impl Purpose {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Register => "register",
            Self::ResetPassword => "reset_password",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodeError {
    Invalid,
    InvalidEmail,
    RecipientRejected(u32),
    Limited(u32),
    Locked(u32),
    Unavailable,
    DeliveryFailed(u32),
    /// Transport timeout before the store has computed the retry delay.
    TimedOut,
    /// Delivery may have occurred. Never automatically retry or refund quota.
    DeliveryUnconfirmed(u32),
}
pub type SendResult<'a> = Pin<Box<dyn Future<Output = Result<(), CodeError>> + Send + 'a>>;
/// Injected transport allows integration tests to capture mail without sending
/// to real recipients. The production path uses SES with a TLS SMTP fallback.
pub trait CodeMailer: Send + Sync {
    fn send<'a>(
        &'a self,
        email: &'a str,
        purpose: Purpose,
        code: &'a str,
        chinese: bool,
    ) -> SendResult<'a>;
}
struct SmtpMailer {
    transport: AsyncSmtpTransport<Tokio1Executor>,
    from: Mailbox,
}

// Only authentication and TLS setup failures are known sender failures.
// RFC 5321 allows 550 for both policy and address rejections, so treat
// ambiguous replies as policy limits. Never inspect or log recipient text.
fn smtp_rejection(status: u16) -> CodeError {
    match status {
        454 | 530 | 534 | 535 | 538 => CodeError::Unavailable,
        551 | 553 => CodeError::RecipientRejected(RESEND_SECONDS),
        _ => CodeError::Limited(RESEND_SECONDS),
    }
}

impl CodeMailer for SmtpMailer {
    fn send<'a>(
        &'a self,
        email: &'a str,
        purpose: Purpose,
        code: &'a str,
        chinese: bool,
    ) -> SendResult<'a> {
        Box::pin(async move {
            let action = match (purpose, chinese) {
                (Purpose::Register, true) => "注册账号",
                (Purpose::ResetPassword, true) => "重置密码",
                (Purpose::Register, false) => "register your account",
                (Purpose::ResetPassword, false) => "reset your password",
            };
            let (subject, body) = if chinese {
                (
                    "Lycoris Maps 邮箱验证码",
                    format!(
                        "你的验证码：{code}\n\n用于{action}，10 分钟内有效，仅可使用一次。\n若不是你本人请求，请忽略这封邮件，不要向任何人透露验证码。\n\nLycoris Maps"
                    ),
                )
            } else {
                (
                    "Lycoris Maps verification code",
                    format!(
                        "Your verification code: {code}\n\nUse this code to {action}. It expires in 10 minutes and can only be used once.\nIf you did not request this email, ignore it. Do not share the code.\n\nLycoris Maps"
                    ),
                )
            };
            let message = Message::builder()
                .from(self.from.clone())
                .to(email.parse().map_err(|_| CodeError::InvalidEmail)?)
                .subject(subject)
                .body(body)
                .map_err(|_| CodeError::Unavailable)?;
            self.transport.send(message).await.map_err(|error| {
                // Never emit the SMTP error text. It can contain recipient data.
                let stage = if error.is_timeout() {
                    "timeout"
                } else if error.is_tls() {
                    "tls"
                } else if error.status().is_some() {
                    "rejected"
                } else {
                    "transport"
                };
                tracing::error!(provider = "smtp", stage, "verification delivery failed");
                if let Some(status) = error.status() {
                    smtp_rejection(status.into())
                } else if error.is_tls() {
                    CodeError::Unavailable
                } else {
                    CodeError::TimedOut
                }
            })?;
            Ok(())
        })
    }
}

const RESERVE: &str = r#"
local locked = redis.call('PTTL', KEYS[2])
if locked > 0 then return {2, locked} end
local resend = redis.call('PTTL', KEYS[4])
if resend > 0 then return {1, resend} end
for i = 5, 7 do
 local max = ({5, 30, 200})[i-4]
 if tonumber(redis.call('GET', KEYS[i]) or '0') >= max then return {1, redis.call('PTTL', KEYS[i])} end
end
for i = 5, 7 do
 local n = redis.call('INCR', KEYS[i])
 if n == 1 then redis.call('PEXPIRE', KEYS[i], i == 7 and 86400000 or 3600000) end
end
redis.call('SET', KEYS[4], '1', 'PX', 60000)
-- Keep the active challenge and its existing expiry untouched until acceptance.
-- Store quota window expirations so a late refund cannot debit the next window.
redis.call('HSET', KEYS[8], 'digest', ARGV[1], 'nonce', ARGV[2],
  'hour', redis.call('PEXPIRETIME', KEYS[5]), 'day', redis.call('PEXPIRETIME', KEYS[7]))
redis.call('PEXPIRE', KEYS[8], 45000)
return {0, 0}
"#;
const FINISH: &str = r#"
if redis.call('HGET', KEYS[2], 'nonce') ~= ARGV[1] then return -1 end
local retry = math.max(0, redis.call('PTTL', KEYS[4]))
if ARGV[2] == 'accepted' then
 if redis.call('EXISTS', KEYS[3]) == 1 then
  redis.call('DEL', KEYS[2])
  return -1
 end
 redis.call('HSET', KEYS[2], 'ready', '1')
 redis.call('HDEL', KEYS[2], 'hour', 'day')
 redis.call('PEXPIRE', KEYS[2], 600000)
 redis.call('RENAME', KEYS[2], KEYS[1])
else
 -- An uncertain code is never valid. Remember only its keyed digest on
 -- the old challenge, without renewing its TTL or creating a new challenge.
 if ARGV[2] == 'unknown' and redis.call('HGET', KEYS[1], 'ready') == '1' then
  redis.call('HSET', KEYS[1], 'uncertain:' .. redis.call('HGET', KEYS[2], 'digest'), '1')
 end
 -- Refund known rejections only within the original quota windows.
 -- Recipient/policy blocks retain mailbox, source and cooldown charges.
 if ARGV[2] == 'rejected' or ARGV[2] == 'blocked' then
  for i, field in ipairs({'hour','day'}) do
   local k = KEYS[i+4]
   if (i == 2 or ARGV[2] == 'rejected')
      and redis.call('PEXPIRETIME', k) == tonumber(redis.call('HGET', KEYS[2], field))
      and tonumber(redis.call('GET', k) or '0') > 0 then
    redis.call('DECR', k)
   end
  end
 end
 redis.call('DEL', KEYS[2])
end
return retry
"#;
const CONSUME: &str = r#"
local locked = redis.call('PTTL', KEYS[2])
if locked > 0 then return {2, locked} end
if redis.call('HGET', KEYS[1], 'ready') ~= '1' then return {3, 0} end
if redis.call('HGET', KEYS[1], 'digest') == ARGV[1] then
 if ARGV[2] == 'consume' then redis.call('DEL', KEYS[1], KEYS[3], KEYS[4]) end
 return {0, 0}
end
-- A code from a delayed or unconfirmed message cannot authenticate, but
-- entering it should not lock the mailbox or clear existing failures.
if redis.call('HEXISTS', KEYS[1], 'uncertain:' .. ARGV[1]) == 1
   or redis.call('HGET', KEYS[4], 'digest') == ARGV[1] then return {3, 0} end
local failures = redis.call('INCR', KEYS[3])
if failures == 1 then redis.call('PEXPIRE', KEYS[3], 3600000) end
if failures >= 5 then
 redis.call('SET', KEYS[2], '1', 'PX', 3600000)
 redis.call('DEL', KEYS[1], KEYS[3])
 return {2, 3600000}
end
return {3, 0}
"#;

#[derive(Clone)]
pub struct EmailCodes {
    redis: Client,
    namespace: String,
    secret: Option<Arc<str>>,
    timeout: Duration,
    mailer: Option<Arc<dyn CodeMailer>>,
    slots: Arc<Semaphore>,
}
impl EmailCodes {
    pub fn new(redis: Client, config: &Config) -> Result<Self, ConfigError> {
        let mailer = config
            .smtp
            .as_ref()
            .map(|smtp| {
                let transport = AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&smtp.host)
                    .map_err(|_| ConfigError::Invalid("SMTP_HOST"))?
                    .port(smtp.port)
                    .credentials(Credentials::new(
                        smtp.username.clone(),
                        smtp.password.clone(),
                    ))
                    .timeout(Some(Duration::from_secs(10)))
                    .build();
                Ok::<Arc<dyn CodeMailer>, ConfigError>(Arc::new(SmtpMailer {
                    transport,
                    from: smtp.from.clone(),
                }))
            })
            .transpose()?;
        let mailer = match (&config.ses, mailer) {
            (Some(ses), Some(backup)) => Some(Arc::new(tencent_ses::TencentMailer::new(
                ses.clone(),
                backup,
            )) as Arc<dyn CodeMailer>),
            (Some(_), None) => return Err(ConfigError::Missing("SMTP_HOST")),
            (None, smtp) => smtp,
        };
        Ok(Self {
            redis,
            namespace: format!("{}:email:v1", config.session_namespace),
            secret: config.email_verification_secret.as_deref().map(Arc::from),
            timeout: config.redis_command_timeout,
            mailer,
            slots: Arc::new(Semaphore::new(4)),
        })
    }
    pub fn with_mailer(mut self, mailer: Arc<dyn CodeMailer>) -> Self {
        self.mailer = Some(mailer);
        self
    }
    pub fn available(&self) -> bool {
        self.secret.is_some() && self.mailer.is_some()
    }
    fn digest(&self, parts: &[&str]) -> Result<String, CodeError> {
        let secret = self.secret.as_ref().ok_or(CodeError::Unavailable)?;
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
            .map_err(|_| CodeError::Unavailable)?;
        for part in parts {
            mac.update(&(part.len() as u64).to_be_bytes());
            mac.update(part.as_bytes());
        }
        Ok(mac
            .finalize()
            .into_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect())
    }
    fn keys(&self, email: &str, purpose: Purpose) -> Result<Vec<String>, CodeError> {
        let base = format!("{}:{}", self.namespace, self.digest(&["email", email])?);
        Ok(vec![
            format!("{base}:{}", purpose.as_str()),
            format!("{base}:locked"),
            format!("{base}:failures"),
            format!("{base}:resend"),
            format!("{base}:sends"),
        ])
    }
    async fn eval(
        &self,
        script: &str,
        keys: Vec<String>,
        args: Vec<String>,
    ) -> Result<(i64, i64), CodeError> {
        let result = tokio::time::timeout(
            self.timeout,
            self.redis.eval::<(i64, i64), _, _, _>(script, keys, args),
        )
        .await
        .map_err(|_| CodeError::Unavailable)?
        .map_err(|_| CodeError::Unavailable)?;
        match result.0 {
            0 => Ok(result),
            1 => Err(CodeError::Limited(seconds(result.1))),
            2 => Err(CodeError::Locked(seconds(result.1))),
            _ => Err(CodeError::Invalid),
        }
    }
    /// Reserve the challenge and all send limits in one Redis transaction.
    pub async fn reserve(
        &self,
        email: &str,
        purpose: Purpose,
        binding: &str,
        ip: IpAddr,
        code: &str,
    ) -> Result<String, CodeError> {
        let mut keys = self.keys(email, purpose)?;
        keys.push(format!(
            "{}:ip:{}",
            self.namespace,
            self.digest(&["ip", &crate::ratelimit::client_bucket(ip)])?
        ));
        keys.push(self.budget_key());
        keys.push(format!("{}:pending", keys[0]));
        let nonce = uuid::Uuid::new_v4().to_string();
        self.eval(
            RESERVE,
            keys,
            vec![
                self.digest(&["code", email, purpose.as_str(), binding, code])?,
                nonce.clone(),
            ],
        )
        .await?;
        Ok(nonce)
    }
    pub async fn finish(
        &self,
        email: &str,
        purpose: Purpose,
        nonce: &str,
        accepted: bool,
    ) -> Result<(), CodeError> {
        self.complete(
            email,
            purpose,
            nonce,
            if accepted { "accepted" } else { "rejected" },
        )
        .await
        .map(|_| ())
    }
    async fn complete(
        &self,
        email: &str,
        purpose: Purpose,
        nonce: &str,
        outcome: &str,
    ) -> Result<u32, CodeError> {
        let keys = self.keys(email, purpose)?;
        let pending = format!("{}:pending", keys[0]);
        let retry = tokio::time::timeout(
            self.timeout,
            self.redis.eval::<i64, _, _, _>(
                FINISH,
                vec![
                    keys[0].clone(),
                    pending,
                    keys[1].clone(),
                    keys[3].clone(),
                    keys[4].clone(),
                    self.budget_key(),
                ],
                vec![nonce.to_string(), outcome.to_string()],
            ),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .filter(|ms| *ms >= 0)
        .ok_or_else(|| {
            tracing::error!(stage = "redis_finish", "verification finalization failed");
            CodeError::Unavailable
        })?;
        Ok(seconds(retry))
    }
    pub async fn send(
        &self,
        email: &str,
        purpose: Purpose,
        binding: &str,
        ip: IpAddr,
        chinese: bool,
    ) -> Result<(), CodeError> {
        let mailer = self.mailer.as_ref().ok_or_else(|| {
            tracing::error!(stage = "configuration", "verification delivery disabled");
            CodeError::Unavailable
        })?;
        let _slot =
            tokio::time::timeout(Duration::from_secs(3), self.slots.clone().acquire_owned())
                .await
                .ok()
                .and_then(Result::ok)
                .ok_or_else(|| {
                    tracing::warn!(stage = "queue", "verification delivery busy");
                    CodeError::DeliveryFailed(3)
                })?;
        let code = random_code()?;
        let nonce = self
            .reserve(email, purpose, binding, ip, &code)
            .await
            .inspect_err(|err| {
                if *err == CodeError::Unavailable {
                    tracing::error!(stage = "redis_reserve", "verification reservation failed");
                }
            })?;
        let started = std::time::Instant::now();
        let result = tokio::time::timeout(
            Duration::from_secs(15),
            mailer.send(email, purpose, &code, chinese),
        )
        .await
        .unwrap_or(Err(CodeError::TimedOut));
        let outcome = match result {
            Ok(()) => "accepted",
            Err(CodeError::TimedOut | CodeError::DeliveryUnconfirmed(_)) => "unknown",
            Err(CodeError::RecipientRejected(_) | CodeError::Limited(_)) => "blocked",
            Err(_) => "rejected",
        };
        let retry = match self.complete(email, purpose, &nonce, outcome).await {
            Ok(retry) => retry,
            // A successful provider reply alone does not establish that Redis
            // activated the code. Avoid implying the new code is safe to use.
            Err(_) if matches!(outcome, "accepted" | "unknown") => {
                return Err(CodeError::DeliveryUnconfirmed(RESEND_SECONDS));
            }
            Err(error) => return Err(error),
        };
        let elapsed_ms = started.elapsed().as_millis() as u64;
        if let Err(error) = result {
            tracing::error!(outcome, elapsed_ms, "verification delivery unavailable");
            return Err(match error {
                CodeError::RecipientRejected(_) => CodeError::RecipientRejected(retry),
                CodeError::Limited(_) => CodeError::Limited(retry),
                CodeError::TimedOut | CodeError::DeliveryUnconfirmed(_) => {
                    CodeError::DeliveryUnconfirmed(retry)
                }
                _ => CodeError::DeliveryFailed(retry),
            });
        }
        tracing::info!(elapsed_ms, "verification delivery accepted");
        Ok(())
    }
    fn budget_key(&self) -> String {
        format!("{}:send-budget", self.namespace)
    }
    pub(crate) async fn verify_registration(
        &self,
        email: &str,
        code: &str,
    ) -> Result<(), CodeError> {
        self.verify(email, Purpose::Register, "register", code, "check")
            .await
    }
    pub async fn consume(
        &self,
        email: &str,
        purpose: Purpose,
        binding: &str,
        code: &str,
    ) -> Result<(), CodeError> {
        self.verify(email, purpose, binding, code, "consume").await
    }
    async fn verify(
        &self,
        email: &str,
        purpose: Purpose,
        binding: &str,
        code: &str,
        mode: &str,
    ) -> Result<(), CodeError> {
        if code.is_empty() || code.len() > 64 {
            return Err(CodeError::Invalid);
        }
        let keys = self.keys(email, purpose)?;
        let mut challenge_keys = keys[..3].to_vec();
        challenge_keys.push(format!("{}:pending", keys[0]));
        self.eval(
            CONSUME,
            challenge_keys,
            vec![
                self.digest(&["code", email, purpose.as_str(), binding, code])?,
                mode.into(),
            ],
        )
        .await?;
        Ok(())
    }
}
fn seconds(ms: i64) -> u32 {
    ((ms.max(1) + 999) / 1000).min(i64::from(u32::MAX)) as u32
}
pub fn normalize_email(email: &str) -> Result<String, CodeError> {
    let email = email.trim().to_lowercase();
    if email.len() > 254
        || email.contains(['\r', '\n'])
        || email.parse::<lettre::Address>().is_err()
    {
        return Err(CodeError::InvalidEmail);
    }
    Ok(email)
}
fn random_code() -> Result<String, CodeError> {
    let mut code = String::with_capacity(6);
    while code.len() < 6 {
        let mut byte = [0u8];
        getrandom::fill(&mut byte).map_err(|_| CodeError::Unavailable)?;
        if byte[0] < 250 {
            code.push(char::from(b'0' + byte[0] % 10));
        }
    }
    Ok(code)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn smtp_refunds_address_quota_only_for_setup_errors() {
        for status in [454, 530, 534, 535, 538] {
            assert_eq!(smtp_rejection(status), CodeError::Unavailable);
        }
        for status in [551, 553] {
            assert_eq!(smtp_rejection(status), CodeError::RecipientRejected(60));
        }
        for status in [421, 450, 550, 552, 554] {
            assert_eq!(smtp_rejection(status), CodeError::Limited(60));
        }
    }

    #[test]
    fn validates_email_and_generates_six_digits() {
        assert_eq!(
            normalize_email("  TEST@Example.com ").unwrap(),
            "test@example.com"
        );
        for email in ["no-at", "a@example.com\r\nBcc: x@example.com", ""] {
            assert!(normalize_email(email).is_err());
        }
        for _ in 0..100 {
            let code = random_code().unwrap();
            assert_eq!(code.len(), 6);
            assert!(code.bytes().all(|b| b.is_ascii_digit()));
        }
    }
}

#[cfg(test)]
mod redis_tests {
    use super::*;

    const EMAIL: &str = "test@example.test";

    async fn store() -> EmailCodes {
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
        let mut config = Config::new("unused", &url);
        config.session_namespace = format!("email-test:{}", uuid::Uuid::new_v4());
        config.email_verification_secret = Some("synthetic-test-key-at-least-32-bytes".into());
        EmailCodes::new(client, &config).unwrap()
    }
    async fn reserve(store: &EmailCodes, purpose: Purpose, code: &str) -> String {
        store
            .reserve(
                EMAIL,
                purpose,
                "binding",
                "127.0.0.1".parse().unwrap(),
                code,
            )
            .await
            .unwrap()
    }
    async fn issue(store: &EmailCodes, purpose: Purpose, code: &str) {
        let nonce = reserve(store, purpose, code).await;
        store.finish(EMAIL, purpose, &nonce, true).await.unwrap();
    }
    async fn expire(store: &EmailCodes, key: &str) {
        store.redis.pexpire::<i64, _>(key, 1, None).await.unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    async fn expiry(store: &EmailCodes, key: &str) -> i64 {
        store
            .redis
            .eval(
                "return redis.call('PEXPIRETIME', KEYS[1])",
                vec![key.to_owned()],
                Vec::<String>::new(),
            )
            .await
            .unwrap()
    }

    // Use the real send path with a synthetic, deterministic transport result.
    struct FailedSend(CodeError);
    impl CodeMailer for FailedSend {
        fn send<'a>(&'a self, _: &'a str, _: Purpose, _: &'a str, _: bool) -> SendResult<'a> {
            Box::pin(std::future::ready(Err(self.0)))
        }
    }

    #[tokio::test]
    async fn resend_failure_preserves_original_deadline_and_charges_the_right_limits() {
        for (failure, address, global) in [
            (CodeError::Unavailable, 1_i64, 1_i64),
            (CodeError::TimedOut, 2, 2),
            (CodeError::RecipientRejected(60), 2, 1),
            (CodeError::Limited(60), 2, 1),
        ] {
            let store = store().await.with_mailer(Arc::new(FailedSend(failure)));
            let purpose = Purpose::Register;
            let keys = store.keys(EMAIL, purpose).unwrap();
            issue(&store, purpose, "000123").await;
            expire(&store, &keys[3]).await;
            // Simulate an active challenge already near the end of its life.
            store
                .redis
                .pexpire::<i64, _>(&keys[0], 30_000, None)
                .await
                .unwrap();
            let deadline = expiry(&store, &keys[0]).await;
            assert!(deadline > 0);

            let ip = "127.0.0.1".parse().unwrap();
            let result = store.send(EMAIL, purpose, "binding", ip, true).await;
            assert!(matches!(
                (failure, result),
                (
                    CodeError::Unavailable,
                    Err(CodeError::DeliveryFailed(1..=60))
                ) | (
                    CodeError::TimedOut,
                    Err(CodeError::DeliveryUnconfirmed(1..=60))
                ) | (
                    CodeError::RecipientRejected(_),
                    Err(CodeError::RecipientRejected(1..=60))
                ) | (CodeError::Limited(_), Err(CodeError::Limited(1..=60)))
            ));
            assert_eq!(expiry(&store, &keys[0]).await, deadline);
            assert_eq!(expiry(&store, &format!("{}:pending", keys[0])).await, -2);
            assert!(matches!(
                store
                    .reserve(EMAIL, Purpose::ResetPassword, "other", ip, "000456")
                    .await,
                Err(CodeError::Limited(1..=60))
            ));
            for (key, spent) in [(&keys[4], address), (&store.budget_key(), global)] {
                assert_eq!(store.redis.get::<i64, _>(key).await.unwrap(), spent);
            }
            let source = format!(
                "{}:ip:{}",
                store.namespace,
                store.digest(&["ip", "127.0.0.1"]).unwrap()
            );
            assert_eq!(store.redis.get::<i64, _>(source).await.unwrap(), 2);
            assert_eq!(
                store.consume(EMAIL, purpose, "binding", "000123").await,
                Ok(())
            );
        }
    }

    #[tokio::test]
    async fn unconfirmed_codes_neither_authenticate_nor_change_existing_failure_limits() {
        for consume_old in [false, true] {
            let store = store().await;
            let purpose = Purpose::Register;
            let keys = store.keys(EMAIL, purpose).unwrap();
            issue(&store, purpose, "111111").await;
            let active_until = expiry(&store, &keys[0]).await;
            for _ in 0..4 {
                assert_eq!(
                    store.consume(EMAIL, purpose, "binding", "999999").await,
                    Err(CodeError::Invalid)
                );
            }
            let failures_until = expiry(&store, &keys[2]).await;
            // Check both the response race and multiple lost acknowledgements.
            for code in ["222222", "333333"] {
                expire(&store, &keys[3]).await;
                let nonce = reserve(&store, purpose, code).await;
                assert_eq!(
                    store.consume(EMAIL, purpose, "binding", code).await,
                    Err(CodeError::Invalid)
                );
                store
                    .complete(EMAIL, purpose, &nonce, "unknown")
                    .await
                    .unwrap();
            }
            for code in ["333333", "222222", "333333"] {
                assert_eq!(
                    store.consume(EMAIL, purpose, "binding", code).await,
                    Err(CodeError::Invalid)
                );
                assert_eq!(
                    store.verify(EMAIL, purpose, "binding", code, "check").await,
                    Err(CodeError::Invalid)
                );
            }
            assert_eq!(store.redis.get::<i64, _>(&keys[2]).await.unwrap(), 4);
            assert_eq!(expiry(&store, &keys[2]).await, failures_until);
            assert_eq!(expiry(&store, &keys[0]).await, active_until);
            if consume_old {
                assert_eq!(
                    store.consume(EMAIL, purpose, "binding", "111111").await,
                    Ok(())
                );
                assert_eq!(expiry(&store, &keys[0]).await, -2);
            } else {
                assert!(matches!(
                    store.consume(EMAIL, purpose, "binding", "999999").await,
                    Err(CodeError::Locked(_))
                ));
            }
        }
    }

    #[tokio::test]
    async fn unconfirmed_first_send_cannot_create_a_challenge() {
        let store = store().await;
        let purpose = Purpose::ResetPassword;
        let keys = store.keys(EMAIL, purpose).unwrap();
        let nonce = reserve(&store, purpose, "111111").await;
        store
            .complete(EMAIL, purpose, &nonce, "unknown")
            .await
            .unwrap();
        assert_eq!(expiry(&store, &keys[0]).await, -2);
        assert_eq!(
            store.consume(EMAIL, purpose, "binding", "111111").await,
            Err(CodeError::Invalid)
        );
        assert_eq!(expiry(&store, &keys[2]).await, -2);
        assert_eq!(
            store.finish(EMAIL, purpose, &nonce, true).await,
            Err(CodeError::Unavailable)
        );
    }

    #[tokio::test]
    async fn provider_blocks_exhaust_address_limit_even_when_global_slots_are_refunded() {
        let store = store().await;
        let purpose = Purpose::ResetPassword;
        let keys = store.keys(EMAIL, purpose).unwrap();
        for _ in 0..5 {
            let nonce = reserve(&store, purpose, "222222").await;
            store
                .complete(EMAIL, purpose, &nonce, "blocked")
                .await
                .unwrap();
            expire(&store, &keys[3]).await;
        }
        assert_eq!(
            store.redis.get::<i64, _>(store.budget_key()).await.unwrap(),
            0
        );
        assert!(matches!(
            store
                .reserve(
                    EMAIL,
                    Purpose::Register,
                    "register",
                    "127.0.0.2".parse().unwrap(),
                    "333333"
                )
                .await,
            Err(CodeError::Limited(3500..=3600))
        ));
    }

    #[tokio::test]
    async fn pending_code_only_replaces_the_old_code_on_matching_acceptance() {
        let store = store().await;
        let purpose = Purpose::ResetPassword;
        let keys = store.keys(EMAIL, purpose).unwrap();
        issue(&store, purpose, "111111").await;
        expire(&store, &keys[3]).await;
        let stale = reserve(&store, purpose, "222222").await;
        expire(&store, &format!("{}:pending", keys[0])).await;
        expire(&store, &keys[3]).await;
        let current = reserve(&store, purpose, "333333").await;
        for accepted in [false, true] {
            assert_eq!(
                store.finish(EMAIL, purpose, &stale, accepted).await,
                Err(CodeError::Unavailable)
            );
        }
        assert_eq!(store.redis.get::<i64, _>(&keys[4]).await.unwrap(), 3);
        assert_eq!(
            store.consume(EMAIL, purpose, "binding", "333333").await,
            Err(CodeError::Invalid)
        );
        store.finish(EMAIL, purpose, &current, true).await.unwrap();
        for obsolete in ["111111", "222222"] {
            assert_eq!(
                store.consume(EMAIL, purpose, "binding", obsolete).await,
                Err(CodeError::Invalid)
            );
        }
        assert_eq!(
            store.consume(EMAIL, purpose, "binding", "333333").await,
            Ok(())
        );
    }

    #[tokio::test]
    async fn consuming_the_old_code_or_locking_the_address_cancels_the_inflight_resend() {
        for lock in [false, true] {
            let store = store().await;
            let purpose = Purpose::Register;
            let keys = store.keys(EMAIL, purpose).unwrap();
            issue(&store, purpose, "111111").await;
            expire(&store, &keys[3]).await;
            let pending = reserve(&store, purpose, "222222").await;
            if lock {
                for _ in 0..4 {
                    assert_eq!(
                        store.consume(EMAIL, purpose, "binding", "000000").await,
                        Err(CodeError::Invalid)
                    );
                }
                assert!(matches!(
                    store.consume(EMAIL, purpose, "binding", "000000").await,
                    Err(CodeError::Locked(_))
                ));
            } else {
                assert_eq!(
                    store.consume(EMAIL, purpose, "binding", "111111").await,
                    Ok(())
                );
            }
            assert_eq!(
                store.finish(EMAIL, purpose, &pending, true).await,
                Err(CodeError::Unavailable)
            );
            if lock {
                expire(&store, &keys[1]).await;
            }
            for code in ["111111", "222222"] {
                assert_eq!(
                    store.consume(EMAIL, purpose, "binding", code).await,
                    Err(CodeError::Invalid)
                );
            }
        }
    }

    #[tokio::test]
    async fn late_refunds_only_affect_the_original_window_once() {
        for rolled_over in [0, 1] {
            let store = store().await;
            let purpose = Purpose::Register;
            let keys = store.keys(EMAIL, purpose).unwrap();
            issue(&store, purpose, "111111").await;
            expire(&store, &keys[3]).await;
            let nonce = reserve(&store, purpose, "222222").await;
            let quotas = [&keys[4], &store.budget_key()];
            // Advance one quota window independently of the other.
            store
                .redis
                .set::<(), _, _>(
                    quotas[rolled_over],
                    3,
                    Some(Expiration::EX(90)),
                    None,
                    false,
                )
                .await
                .unwrap();
            // Remaining retry time must come from the current cooldown, not
            // restart at sixty seconds when a slow provider finally rejects.
            store
                .redis
                .pexpire::<i64, _>(&keys[3], 48_000, None)
                .await
                .unwrap();
            assert!(matches!(
                store.complete(EMAIL, purpose, &nonce, "rejected").await,
                Ok(1..=48)
            ));
            assert_eq!(
                store.finish(EMAIL, purpose, &nonce, false).await,
                Err(CodeError::Unavailable)
            );
            assert_eq!(
                store
                    .redis
                    .get::<i64, _>(quotas[rolled_over])
                    .await
                    .unwrap(),
                3
            );
            assert_eq!(
                store
                    .redis
                    .get::<i64, _>(quotas[1 - rolled_over])
                    .await
                    .unwrap(),
                1
            );
        }
    }

    #[tokio::test]
    async fn fifth_error_locks_both_purposes_resend_cannot_reset_and_cooldown_expires() {
        let store = store().await;
        issue(&store, Purpose::Register, "123456").await;
        let keys = store.keys("test@example.test", Purpose::Register).unwrap();
        let digest: String = store.redis.hget(&keys[0], "digest").await.unwrap();
        assert_eq!(
            digest,
            store
                .digest(&["code", EMAIL, "register", "binding", "123456"])
                .unwrap()
        );
        for _ in 0..4 {
            assert_eq!(
                store
                    .consume("test@example.test", Purpose::Register, "binding", "000000")
                    .await,
                Err(CodeError::Invalid)
            );
        }
        expire(&store, &keys[3]).await;
        issue(&store, Purpose::ResetPassword, "654321").await;
        assert_eq!(
            store
                .consume(
                    "test@example.test",
                    Purpose::ResetPassword,
                    "binding",
                    "000000"
                )
                .await,
            Err(CodeError::Locked(3600))
        );
        let ttl: i64 = store.redis.pttl(&keys[1]).await.unwrap();
        assert!((3_590_000..=3_600_000).contains(&ttl));
        assert!(matches!(
            store
                .reserve(
                    "test@example.test",
                    Purpose::Register,
                    "binding",
                    "127.0.0.2".parse().unwrap(),
                    "111111"
                )
                .await,
            Err(CodeError::Locked(_))
        ));
        assert!(matches!(
            store
                .consume("test@example.test", Purpose::Register, "binding", "123456")
                .await,
            Err(CodeError::Locked(_))
        ));
        expire(&store, &keys[1]).await;
        expire(&store, &keys[3]).await;
        issue(&store, Purpose::Register, "111111").await;
        assert_eq!(
            store
                .consume("test@example.test", Purpose::Register, "binding", "000000")
                .await,
            Err(CodeError::Invalid)
        );
        assert_eq!(
            store
                .consume("test@example.test", Purpose::Register, "binding", "111111")
                .await,
            Ok(())
        );
    }
    #[tokio::test]
    async fn code_is_single_use_under_concurrency_and_bound_to_email_purpose_and_account_version() {
        let store = store().await;
        issue(&store, Purpose::Register, "123456").await;
        assert_eq!(
            store
                .consume("other@example.test", Purpose::Register, "binding", "123456")
                .await,
            Err(CodeError::Invalid)
        );
        assert_eq!(
            store
                .consume(
                    "test@example.test",
                    Purpose::ResetPassword,
                    "binding",
                    "123456"
                )
                .await,
            Err(CodeError::Invalid)
        );
        assert_eq!(
            store
                .consume(
                    "test@example.test",
                    Purpose::Register,
                    "different-account-version",
                    "123456"
                )
                .await,
            Err(CodeError::Invalid)
        );
        let mut jobs = Vec::new();
        for _ in 0..10 {
            let store = store.clone();
            jobs.push(tokio::spawn(async move {
                store
                    .consume("test@example.test", Purpose::Register, "binding", "123456")
                    .await
            }));
        }
        let mut accepted = 0;
        for job in jobs {
            if job.await.unwrap().is_ok() {
                accepted += 1;
            }
        }
        assert_eq!(accepted, 1);
    }
    #[tokio::test]
    async fn undelivered_expired_and_superseded_challenges_are_not_usable() {
        let store = store().await;
        let nonce = store
            .reserve(
                "test@example.test",
                Purpose::Register,
                "binding",
                "127.0.0.1".parse().unwrap(),
                "123456",
            )
            .await
            .unwrap();
        assert_eq!(
            store
                .consume("test@example.test", Purpose::Register, "binding", "123456")
                .await,
            Err(CodeError::Invalid)
        );
        store
            .finish("test@example.test", Purpose::Register, &nonce, false)
            .await
            .unwrap();
        assert_eq!(
            store
                .consume("test@example.test", Purpose::Register, "binding", "123456")
                .await,
            Err(CodeError::Invalid)
        );
        let keys = store.keys("test@example.test", Purpose::Register).unwrap();
        assert!(matches!(
            store
                .reserve(
                    "test@example.test",
                    Purpose::Register,
                    "binding",
                    "127.0.0.1".parse().unwrap(),
                    "123456"
                )
                .await,
            Err(CodeError::Limited(_))
        ));
        expire(&store, &keys[3]).await;
        let next = store
            .reserve(
                "test@example.test",
                Purpose::Register,
                "binding",
                "127.0.0.1".parse().unwrap(),
                "654321",
            )
            .await
            .unwrap();
        assert_eq!(
            store
                .finish("test@example.test", Purpose::Register, &nonce, true)
                .await,
            Err(CodeError::Unavailable)
        );
        assert_eq!(
            store
                .consume("test@example.test", Purpose::Register, "binding", "654321")
                .await,
            Err(CodeError::Invalid)
        );
        store
            .finish("test@example.test", Purpose::Register, &next, true)
            .await
            .unwrap();
        expire(&store, &keys[0]).await;
        assert_eq!(
            store
                .consume("test@example.test", Purpose::Register, "binding", "654321")
                .await,
            Err(CodeError::Invalid)
        );
    }
    #[tokio::test]
    async fn hourly_email_budget_survives_resends_and_different_ips() {
        let store = store().await;
        let keys = store.keys("test@example.test", Purpose::Register).unwrap();
        for _ in 0..5 {
            issue(&store, Purpose::Register, "123456").await;
            expire(&store, &keys[3]).await;
        }
        assert!(matches!(
            store
                .reserve(
                    "test@example.test",
                    Purpose::ResetPassword,
                    "binding",
                    "127.0.0.2".parse().unwrap(),
                    "123456"
                )
                .await,
            Err(CodeError::Limited(3500..=3600))
        ));
    }
}
