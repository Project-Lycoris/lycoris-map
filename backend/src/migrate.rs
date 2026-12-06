//! Embedded schema migrations and read-only startup verification.
//!
//! Normal startup calls [`verify_applied`] and never executes DDL. Apply changes
//! explicitly with `--migrate`; already populated databases without SQLx history
//! must pass [`crate::baseline::adopt_baseline`] before their baseline is registered.
//! Applied migration files, including comments, must retain their original checksums.

use std::collections::{HashMap, HashSet};

use sqlx::AssertSqlSafe;
use sqlx::Connection as _;
use sqlx::Executor as _;
use sqlx::PgConnection;
use sqlx::PgPool;
use sqlx::Row as _;
use sqlx::migrate::{Migrate as _, Migration, Migrator};
use sqlx::postgres::PgRow;

use crate::baseline::BaselineMismatch;
use crate::baseline::expected;

/// 编译期内嵌的迁移集合（源目录 `migrations/`）。
pub static MIGRATOR: Migrator = sqlx::migrate!();

#[derive(Debug, thiserror::Error)]
pub enum MigrationError {
    #[error("目标库尚未应用迁移（缺少 _sqlx_migrations 表），请先运行 `lycoris-backend --migrate`")]
    NotMigrated,
    #[error("目标库缺少迁移 {0}，请运行 `lycoris-backend --migrate`")]
    Missing(i64),
    #[error("目标库存在未知的已应用迁移 {0}，当前代码没有该版本")]
    UnknownApplied(i64),
    #[error("迁移 {0} 的校验和与当前代码不一致，禁止对已有库直接套用")]
    ChecksumMismatch(i64),
    #[error("迁移 {0} 未成功完成，目标库处于未完成状态")]
    Failed(i64),
    #[error("托管并发索引 {0} 处于 INVALID 状态，请先清理并重新运行 `lycoris-backend --migrate`")]
    InvalidIndex(String),
    #[error(
        "检测到已有业务表但缺少基线迁移记录，请先运行 `lycoris-backend --adopt-baseline` 核对接管，禁止重复建表"
    )]
    ExistingSchemaNeedsAdoption,
    #[error("当前代码没有基线迁移 {0}")]
    BaselineNotEmbedded(i64),
    #[error("{0}")]
    BaselineMismatch(BaselineMismatch),
    #[error("接管等待 SQLx 迁移锁超时；可能有其他迁移或接管正在执行，请稍后重试")]
    LockUnavailable,
    #[error("_sqlx_migrations 历史表格式与 SQLx 期望不一致，拒绝接管")]
    HistoryTableMismatch,
    #[error("迁移执行失败")]
    Execute(#[from] sqlx::migrate::MigrateError),
    #[error("数据库错误")]
    Database(#[from] sqlx::Error),
}

/// 从单语句 `-- no-transaction` 并发索引迁移中提取目标索引名（严格限定小写 ASCII 标识符）。
pub fn concurrent_index_target(migration: &Migration) -> Option<String> {
    if !migration.no_tx {
        return None;
    }
    let body = migration
        .sql
        .as_str()
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("--"))
        .collect::<Vec<_>>()
        .join(" ");
    let prefix = "CREATE INDEX CONCURRENTLY ";
    let rest = body
        .get(..prefix.len())
        .filter(|head| head.eq_ignore_ascii_case(prefix))
        .and_then(|_| body.get(prefix.len()..))?;
    let name = rest.split_whitespace().next()?;
    let valid_ident = !name.is_empty()
        && name.starts_with("idx_")
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    valid_ident.then(|| name.to_string())
}

/// 对空库执行迁移（`--migrate`）。SQLx 会自行维护 `_sqlx_migrations` 与事务。
///
/// 若目标库已存在基线业务表却还没有对应迁移记录，则拒绝直接建表并提示使用
/// `--adopt-baseline`；只有空库或已由 SQLx 管理的库才会执行迁移。
///
/// 迁移在**独占物理连接**上执行（与已验收的接管一致）：先持有 SQLx 同款迁移 advisory lock，
/// 自动清理未完成并发建索引迁移遗留的 `INVALID` 索引后再执行 `MIGRATOR.run`，完成后校验所有托管
/// 并发索引均为 `indisvalid = true`；退出时主动关闭物理连接确保锁不泄漏。
pub async fn run(pool: &PgPool) -> Result<(), MigrationError> {
    if needs_adoption(pool).await? {
        return Err(MigrationError::ExistingSchemaNeedsAdoption);
    }
    let mut connection = pool.acquire().await?.detach();
    let result = run_locked(&mut connection).await;
    if connection.close().await.is_err() {
        tracing::warn!("关闭迁移连接失败");
    }
    result
}

async fn run_locked(connection: &mut PgConnection) -> Result<(), MigrationError> {
    connection.lock().await?;
    recover_invalid_concurrent_indexes(connection).await?;
    MIGRATOR
        .run(&mut *connection)
        .await
        .map_err(MigrationError::from)?;
    verify_managed_indexes_valid(connection).await?;
    let _ = connection.unlock().await;
    Ok(())
}

/// 在已持有迁移锁的前提下，若某个尚未记录为成功的并发索引迁移遗留了同名 `INVALID` 索引
/// （例如前一次 `CREATE INDEX CONCURRENTLY` 中断），执行 `DROP INDEX CONCURRENTLY` 清理以便安全重试。
/// 已处于 `VALID` 状态的未登记同名索引绝不自动删除，交由后续迁移显式报错等待人工核查。
async fn recover_invalid_concurrent_indexes(
    connection: &mut PgConnection,
) -> Result<(), MigrationError> {
    let history_exists: bool =
        sqlx::query_scalar("SELECT to_regclass('_sqlx_migrations') IS NOT NULL")
            .fetch_one(&mut *connection)
            .await?;
    let applied_ok: HashSet<i64> = if history_exists {
        sqlx::query_scalar("SELECT version FROM _sqlx_migrations WHERE success = true")
            .fetch_all(&mut *connection)
            .await?
            .into_iter()
            .collect()
    } else {
        HashSet::new()
    };

    for migration in MIGRATOR.iter() {
        if applied_ok.contains(&migration.version) {
            continue;
        }
        let Some(index_name) = concurrent_index_target(migration) else {
            continue;
        };
        let valid: Option<bool> = sqlx::query_scalar(
            "SELECT i.indisvalid
             FROM pg_index i
             JOIN pg_class c ON c.oid = i.indexrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relname = $1",
        )
        .bind(&index_name)
        .fetch_optional(&mut *connection)
        .await?;
        if valid == Some(false) {
            tracing::warn!(
                version = migration.version,
                index = %index_name,
                "dropping INVALID index left behind by an interrupted CREATE INDEX CONCURRENTLY"
            );
            connection
                .execute(AssertSqlSafe(format!(
                    "DROP INDEX CONCURRENTLY IF EXISTS public.{index_name}"
                )))
                .await?;
        }
    }
    Ok(())
}

async fn verify_managed_indexes_valid(connection: &mut PgConnection) -> Result<(), MigrationError> {
    let managed: Vec<String> = MIGRATOR
        .iter()
        .filter_map(concurrent_index_target)
        .collect();
    if managed.is_empty() {
        return Ok(());
    }
    let bad: Option<String> = sqlx::query_scalar(
        "SELECT name
         FROM unnest($1::text[]) AS t(name)
         LEFT JOIN (
             SELECT c.relname::text AS relname, i.indisvalid
             FROM pg_index i
             JOIN pg_class c ON c.oid = i.indexrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
         ) idx ON idx.relname = t.name
         WHERE idx.indisvalid IS DISTINCT FROM true
         ORDER BY name
         LIMIT 1",
    )
    .bind(&managed)
    .fetch_optional(&mut *connection)
    .await?;
    if let Some(name) = bad {
        return Err(MigrationError::InvalidIndex(name));
    }
    Ok(())
}

/// 判断目标库是否“已有业务表但尚无已登记的基线迁移”。
async fn needs_adoption(pool: &PgPool) -> Result<bool, sqlx::Error> {
    let history: Option<String> =
        sqlx::query_scalar("SELECT to_regclass('_sqlx_migrations')::text")
            .fetch_one(pool)
            .await?;
    let baseline_applied = match history {
        Some(_) => {
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM _sqlx_migrations WHERE version = $1)")
                .bind(expected::BASELINE_VERSION)
                .fetch_one(pool)
                .await?
        }
        None => false,
    };
    if baseline_applied {
        return Ok(false);
    }
    let tables: Vec<String> = expected::BASELINE_TABLES
        .iter()
        .map(|name| name.to_string())
        .collect();
    let present: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM unnest($1::text[]) AS t(name) \
         WHERE to_regclass('public.' || t.name) IS NOT NULL",
    )
    .bind(&tables)
    .fetch_one(pool)
    .await?;
    Ok(present > 0)
}

/// 只读校验：确认所有内嵌迁移都已在目标库成功应用且校验和一致。
/// 不修改数据库结构；普通启动调用它。
///
/// 同时拒绝三类脏状态：应用过但代码中已不存在的未知版本、`success=false`
/// 的未完成记录、以及校验和不一致的被篡改记录。
pub async fn verify_applied(pool: &PgPool) -> Result<(), MigrationError> {
    let present: Option<String> =
        sqlx::query_scalar("SELECT to_regclass('_sqlx_migrations')::text")
            .fetch_one(pool)
            .await?;
    if present.is_none() {
        return Err(MigrationError::NotMigrated);
    }

    let rows: Vec<PgRow> = sqlx::query("SELECT version, checksum, success FROM _sqlx_migrations")
        .fetch_all(pool)
        .await?;

    let mut applied: HashMap<i64, (Vec<u8>, bool)> = HashMap::with_capacity(rows.len());
    for row in rows {
        let version: i64 = row.try_get("version")?;
        let checksum: Vec<u8> = row.try_get("checksum")?;
        let success: bool = row.try_get("success")?;
        applied.insert(version, (checksum, success));
    }

    // 先检查记录本身：任何未完成记录都必须报错（即使版本未知）。
    for (&version, (_, success)) in &applied {
        if !*success {
            return Err(MigrationError::Failed(version));
        }
    }
    // 再检查未知版本：数据库里存在但代码中没有。
    for &version in applied.keys() {
        if !MIGRATOR.version_exists(version) {
            return Err(MigrationError::UnknownApplied(version));
        }
    }
    // 最后检查内嵌迁移是否都已应用且校验和一致。
    for migration in MIGRATOR.iter() {
        match applied.get(&migration.version) {
            None => return Err(MigrationError::Missing(migration.version)),
            Some((checksum, _)) => {
                if checksum.as_slice() != migration.checksum.as_ref() {
                    return Err(MigrationError::ChecksumMismatch(migration.version));
                }
            }
        }
    }

    // 所有托管并发索引必须有效（与 verify-copy.py 保持一致，避免带病启动）。
    let managed: Vec<String> = MIGRATOR
        .iter()
        .filter_map(concurrent_index_target)
        .collect();
    if !managed.is_empty() {
        let invalid: Option<String> = sqlx::query_scalar(
            "SELECT c.relname::text
             FROM pg_index i
             JOIN pg_class c ON c.oid = i.indexrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
               AND c.relname = ANY($1)
               AND NOT i.indisvalid
             ORDER BY c.relname
             LIMIT 1",
        )
        .bind(&managed)
        .fetch_optional(pool)
        .await?;
        if let Some(name) = invalid {
            return Err(MigrationError::InvalidIndex(name));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_all_concurrent_index_migrations() {
        let targets: Vec<(i64, String)> = MIGRATOR
            .iter()
            .filter_map(|m| concurrent_index_target(m).map(|idx| (m.version, idx)))
            .collect();
        assert_eq!(targets.len(), 22);
        assert_eq!(targets.first().map(|(v, _)| *v), Some(17));
        assert_eq!(targets.last().map(|(v, _)| *v), Some(38));
    }
}
