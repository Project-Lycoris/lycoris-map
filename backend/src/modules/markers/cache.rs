//! 查询缓存：以 Redis 单个 generation 键做跨实例失效，以进程内有界 LRU 存 ID 列表。
//!
//! 设计要点：
//! - 缓存值仅保存 `Vec<i64>`，绝不缓存可见性结论或点位内容；
//! - 命中后仍回 PostgreSQL 重新校验 `is_public AND review_status='APPROVED'` 并读取最新内容，
//!   因此缓存失效、过期或未命中都不会被当作授权；
//! - 命名空间版本仍由 Redis 中唯一的 `{namespace}:gen` 键原子 `INCR` 维护（每命名空间仅
//!   1 个永续整数键），避免多实例间缓存陈旧；
//! - 公开接口 `/nearby` 与 `/viewport` 的查询结果不再写入共享的 96 MB `noeviction` Redis，
//!   而是存入进程内固定上限的 LRU 缓存，彻底阻断匿名高频不同经纬度查询把认证 Redis 写满
//!   导致全站登录/注册 503 的 OOM DoS，同时消除 Redis AOF 写入放大。

use fred::clients::Client;
use fred::prelude::*;
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::time::timeout;

/// `nearby` 缓存 TTL（秒）。
pub const NEARBY_TTL_SECONDS: u64 = 12;
/// `viewport` 缓存 TTL（秒）。
pub const VIEWPORT_TTL_SECONDS: u64 = 10;
/// 单条 Redis 命令的最长等待；超时按“不可用”处理，直接回源 PostgreSQL，
/// 不会排队到全局 HTTP 超时。
const REDIS_COMMAND_TIMEOUT: Duration = Duration::from_millis(500);
/// 进程内有界 ID 列表缓存上限，避免任意经纬度扰动无界增长进程内存。
const LOCAL_CACHE_MAX_ENTRIES: usize = 1024;

struct LocalEntry {
    ids: Vec<i64>,
    expires_at: Instant,
}

#[derive(Default)]
struct LocalIdCache {
    entries: HashMap<String, LocalEntry>,
    order: VecDeque<String>,
}

impl LocalIdCache {
    fn get(&mut self, key: &str, now: Instant) -> Option<Vec<i64>> {
        let expired = self
            .entries
            .get(key)
            .is_some_and(|entry| entry.expires_at <= now);
        if expired {
            self.entries.remove(key);
            self.order.retain(|item| item != key);
            return None;
        }
        let ids = self.entries.get(key)?.ids.clone();
        self.touch(key);
        Some(ids)
    }

    fn insert(&mut self, key: String, ids: Vec<i64>, ttl: Duration, now: Instant) {
        self.evict_expired(now);
        if self.entries.contains_key(&key) {
            self.entries.insert(
                key.clone(),
                LocalEntry {
                    ids,
                    expires_at: now + ttl,
                },
            );
            self.touch(&key);
            return;
        }
        while self.entries.len() >= LOCAL_CACHE_MAX_ENTRIES {
            let Some(oldest) = self.order.pop_front() else {
                self.entries.clear();
                break;
            };
            self.entries.remove(&oldest);
        }
        self.order.push_back(key.clone());
        self.entries.insert(
            key,
            LocalEntry {
                ids,
                expires_at: now + ttl,
            },
        );
    }

    fn touch(&mut self, key: &str) {
        if let Some(pos) = self.order.iter().position(|item| item == key) {
            self.order.remove(pos);
            self.order.push_back(key.to_string());
        }
    }

    fn evict_expired(&mut self, now: Instant) {
        while let Some(front) = self.order.front() {
            let is_expired = self
                .entries
                .get(front)
                .is_none_or(|entry| entry.expires_at <= now);
            if !is_expired {
                break;
            }
            if let Some(key) = self.order.pop_front() {
                self.entries.remove(&key);
            }
        }
    }
}

fn local_cache() -> &'static Mutex<LocalIdCache> {
    static CACHE: OnceLock<Mutex<LocalIdCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(LocalIdCache::default()))
}

/// 查询缓存句柄；`enabled=false` 时所有操作退化为不缓存。
#[derive(Clone)]
pub struct MarkerCache {
    redis: Client,
    enabled: bool,
    namespace: String,
}

impl MarkerCache {
    pub fn new(redis: Client, enabled: bool, namespace: impl Into<String>) -> Self {
        Self {
            redis,
            enabled,
            namespace: namespace.into(),
        }
    }

    pub fn namespace(&self) -> &str {
        &self.namespace
    }

    fn generation_key(&self) -> String {
        format!("{}:gen", self.namespace)
    }

    /// 当前命名空间版本。`None` 表示禁用或 Redis 不可用，调用方应直接回源。
    ///
    /// 缺失 generation key 时隐含版本 `0`；失效函数的 `INCR` 会把它提升为 `1`，
    /// 从而切换命名空间。
    pub async fn current_generation(&self) -> Option<i64> {
        if !self.enabled {
            return None;
        }
        match timeout(
            REDIS_COMMAND_TIMEOUT,
            self.redis.get::<Option<String>, _>(self.generation_key()),
        )
        .await
        {
            Ok(Ok(None)) => Some(0),
            Ok(Ok(Some(value))) => value.trim().parse::<i64>().ok(),
            _ => None,
        }
    }

    /// 读取缓存 ID 列表。miss / 过期 / 锁异常一律返回 `None`。
    pub async fn read_ids(&self, key: &str) -> Option<Vec<i64>> {
        if !self.enabled {
            return None;
        }
        let mut cache = local_cache().lock().ok()?;
        cache.get(key, Instant::now())
    }

    /// 写入进程内有界 LRU 缓存；绝不向认证 Redis 写入任意视口/邻近键。
    pub async fn write_ids(&self, key: &str, ids: &[i64], ttl_seconds: u64) {
        if !self.enabled || ttl_seconds == 0 {
            return;
        }
        if let Ok(mut cache) = local_cache().lock() {
            cache.insert(
                key.to_string(),
                ids.to_vec(),
                Duration::from_secs(ttl_seconds),
                Instant::now(),
            );
        }
    }

    /// 提交后失效（供阶段 3 写接口调用）：原子 `INCR` generation。缺失时从 `0` 提升为
    /// `1`，之后每次调用都继续递增，命名空间必然变化。禁用缓存时立即返回、不访问 Redis。
    ///
    /// 与读路径相同的 500ms 边界：超时映射为 Fred `ErrorKind::Timeout`。缓存失效失败只作为
    /// 受控日志处理，调用方不得因此把已提交的写入报告为失败。
    pub async fn invalidate(&self) -> Result<i64, fred::error::Error> {
        if !self.enabled {
            return Ok(0);
        }
        match timeout(
            REDIS_COMMAND_TIMEOUT,
            self.redis.incr(self.generation_key()),
        )
        .await
        {
            Ok(result) => result,
            Err(_elapsed) => Err(fred::error::Error::new(
                fred::error::ErrorKind::Timeout,
                "marker cache invalidate timed out",
            )),
        }
    }

    /// `nearby` 缓存 key，包含全部影响结果的参数与 generation。
    ///
    /// 经纬度用 `f64::to_bits` 的固定宽度十六进制编码，精确保留请求值（可往返还原），
    /// 避免小数第 5 位等细微差异的请求共享缓存结果；不为迎合缓存而改动查询条件。
    pub fn nearby_key(
        &self,
        generation: i64,
        lat: f64,
        lng: f64,
        radius_meters: i32,
        category: &str,
    ) -> String {
        format!(
            "{}:nearby:v2:g{}:lat={:016x}|lng={:016x}|r={}|c={}",
            self.namespace,
            generation,
            lat.to_bits(),
            lng.to_bits(),
            radius_meters,
            category
        )
    }

    /// `viewport` 缓存 key，包含边界与已归一、排序、去重的类别集合；边界同样按
    /// `f64::to_bits` 精确编码。
    pub fn viewport_key(
        &self,
        generation: i64,
        min_lat: f64,
        max_lat: f64,
        min_lng: f64,
        max_lng: f64,
        category_part: &str,
    ) -> String {
        format!(
            "{}:viewport:v1:g{}:minLat={:016x}|maxLat={:016x}|minLng={:016x}|maxLng={:016x}|cat={}",
            self.namespace,
            generation,
            min_lat.to_bits(),
            max_lat.to_bits(),
            min_lng.to_bits(),
            max_lng.to_bits(),
            category_part
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_id_cache_is_bounded_and_evicts_oldest() {
        let mut cache = LocalIdCache::default();
        let now = Instant::now();
        for idx in 0..(LOCAL_CACHE_MAX_ENTRIES + 25) {
            cache.insert(
                format!("k:{idx}"),
                vec![idx as i64],
                Duration::from_secs(10),
                now,
            );
        }
        assert_eq!(cache.entries.len(), LOCAL_CACHE_MAX_ENTRIES);
        assert!(cache.get("k:0", now).is_none());
        assert_eq!(
            cache.get(&format!("k:{}", LOCAL_CACHE_MAX_ENTRIES + 24), now),
            Some(vec![(LOCAL_CACHE_MAX_ENTRIES + 24) as i64])
        );
    }

    #[test]
    fn local_id_cache_expires_entries_by_ttl() {
        let mut cache = LocalIdCache::default();
        let now = Instant::now();
        cache.insert("k:ttl".to_string(), vec![1, 2], Duration::from_secs(5), now);
        assert_eq!(
            cache.get("k:ttl", now + Duration::from_secs(4)),
            Some(vec![1, 2])
        );
        assert_eq!(cache.get("k:ttl", now + Duration::from_secs(5)), None);
    }
}
