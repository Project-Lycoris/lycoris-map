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

/// 由 `-- no-transaction` 并发建索引迁移托管的索引精确规格（用于安全恢复与启动校验）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ManagedConcurrentIndex {
    pub version: i64,
    pub name: &'static str,
    pub table: &'static str,
    pub expected_def: &'static str,
}

pub const MANAGED_CONCURRENT_INDEXES: &[ManagedConcurrentIndex] = &[
    ManagedConcurrentIndex {
        version: 23,
        name: "idx_map_markers_active_location_geom_gist",
        table: "map_markers",
        expected_def: "CREATE INDEX idx_map_markers_active_location_geom_gist ON public.map_markers USING gist (((location)::geometry)) WHERE (is_public AND ((review_status)::text = 'APPROVED'::text) AND (NOT deactivated) AND (location IS NOT NULL))",
    },
    ManagedConcurrentIndex {
        version: 24,
        name: "idx_map_markers_active_location_geog_gist",
        table: "map_markers",
        expected_def: "CREATE INDEX idx_map_markers_active_location_geog_gist ON public.map_markers USING gist (location) WHERE (is_public AND ((review_status)::text = 'APPROVED'::text) AND (NOT deactivated) AND (location IS NOT NULL))",
    },
    ManagedConcurrentIndex {
        version: 25,
        name: "idx_map_markers_active_legacy_null",
        table: "map_markers",
        expected_def: "CREATE INDEX idx_map_markers_active_legacy_null ON public.map_markers USING btree (category, id) WHERE (is_public AND ((review_status)::text = 'APPROVED'::text) AND (NOT deactivated) AND (location IS NULL))",
    },
    ManagedConcurrentIndex {
        version: 26,
        name: "idx_map_markers_active_search_trgm",
        table: "map_markers",
        expected_def: "CREATE INDEX idx_map_markers_active_search_trgm ON public.map_markers USING gin (marker_search_text((title)::text, description, (category)::text, categories, opening_hours_note) gin_trgm_ops) WHERE (is_public AND ((review_status)::text = 'APPROVED'::text) AND (NOT deactivated))",
    },
    ManagedConcurrentIndex {
        version: 27,
        name: "idx_map_marker_translations_search_trgm",
        table: "map_marker_translations",
        expected_def: "CREATE INDEX idx_map_marker_translations_search_trgm ON public.map_marker_translations USING gin (translation_search_text((title)::text, description) gin_trgm_ops)",
    },
    ManagedConcurrentIndex {
        version: 28,
        name: "idx_map_markers_pending_public",
        table: "map_markers",
        expected_def: "CREATE INDEX idx_map_markers_pending_public ON public.map_markers USING btree (updated_at DESC, id DESC) WHERE (is_public AND ((review_status)::text = 'PENDING'::text) AND (NOT deactivated))",
    },
    ManagedConcurrentIndex {
        version: 29,
        name: "idx_map_markers_user_public_id",
        table: "map_markers",
        expected_def: "CREATE INDEX idx_map_markers_user_public_id ON public.map_markers USING btree (user_public_id, created_at DESC, id DESC) WHERE (user_public_id IS NOT NULL)",
    },
    ManagedConcurrentIndex {
        version: 30,
        name: "idx_map_markers_mark_image",
        table: "map_markers",
        expected_def: "CREATE INDEX idx_map_markers_mark_image ON public.map_markers USING btree (mark_image) WHERE (mark_image IS NOT NULL)",
    },
    ManagedConcurrentIndex {
        version: 31,
        name: "idx_map_markers_updated_id",
        table: "map_markers",
        expected_def: "CREATE INDEX idx_map_markers_updated_id ON public.map_markers USING btree (updated_at DESC, id DESC)",
    },
    ManagedConcurrentIndex {
        version: 32,
        name: "idx_marker_edit_proposals_pending",
        table: "marker_edit_proposals",
        expected_def: "CREATE INDEX idx_marker_edit_proposals_pending ON public.marker_edit_proposals USING btree (created_at DESC, id DESC) WHERE ((status)::text = 'PENDING'::text)",
    },
    ManagedConcurrentIndex {
        version: 33,
        name: "idx_marker_edit_proposals_marker_status",
        table: "marker_edit_proposals",
        expected_def: "CREATE INDEX idx_marker_edit_proposals_marker_status ON public.marker_edit_proposals USING btree (marker_id, status)",
    },
    ManagedConcurrentIndex {
        version: 34,
        name: "idx_marker_edit_proposals_proposer",
        table: "marker_edit_proposals",
        expected_def: "CREATE INDEX idx_marker_edit_proposals_proposer ON public.marker_edit_proposals USING btree (proposer_public_id, created_at DESC, id DESC) WHERE (proposer_public_id IS NOT NULL)",
    },
    ManagedConcurrentIndex {
        version: 35,
        name: "idx_marker_image_proposals_pending",
        table: "marker_image_proposals",
        expected_def: "CREATE INDEX idx_marker_image_proposals_pending ON public.marker_image_proposals USING btree (created_at DESC, id DESC) WHERE ((status)::text = 'PENDING'::text)",
    },
    ManagedConcurrentIndex {
        version: 36,
        name: "idx_marker_image_proposals_image_url",
        table: "marker_image_proposals",
        expected_def: "CREATE INDEX idx_marker_image_proposals_image_url ON public.marker_image_proposals USING btree (image_url)",
    },
    ManagedConcurrentIndex {
        version: 37,
        name: "idx_marker_image_proposals_marker_status",
        table: "marker_image_proposals",
        expected_def: "CREATE INDEX idx_marker_image_proposals_marker_status ON public.marker_image_proposals USING btree (marker_id, status)",
    },
    ManagedConcurrentIndex {
        version: 38,
        name: "idx_marker_image_proposals_proposer",
        table: "marker_image_proposals",
        expected_def: "CREATE INDEX idx_marker_image_proposals_proposer ON public.marker_image_proposals USING btree (proposer_public_id, created_at DESC, id DESC) WHERE (proposer_public_id IS NOT NULL)",
    },
    ManagedConcurrentIndex {
        version: 39,
        name: "idx_marker_favorites_user_id",
        table: "marker_favorites",
        expected_def: "CREATE INDEX idx_marker_favorites_user_id ON public.marker_favorites USING btree (user_public_id, id)",
    },
    ManagedConcurrentIndex {
        version: 40,
        name: "idx_marker_favorites_marker_id",
        table: "marker_favorites",
        expected_def: "CREATE INDEX idx_marker_favorites_marker_id ON public.marker_favorites USING btree (marker_id)",
    },
    ManagedConcurrentIndex {
        version: 41,
        name: "idx_users_username",
        table: "users",
        expected_def: "CREATE INDEX idx_users_username ON public.users USING btree (username) WHERE (username IS NOT NULL)",
    },
    ManagedConcurrentIndex {
        version: 42,
        name: "idx_users_lower_username",
        table: "users",
        expected_def: "CREATE INDEX idx_users_lower_username ON public.users USING btree (lower((username)::text)) WHERE (username IS NOT NULL)",
    },
    ManagedConcurrentIndex {
        version: 43,
        name: "idx_users_lower_email",
        table: "users",
        expected_def: "CREATE INDEX idx_users_lower_email ON public.users USING btree (lower((email)::text)) WHERE (email IS NOT NULL)",
    },
    ManagedConcurrentIndex {
        version: 44,
        name: "idx_marker_image_uploads_expired_cleanup",
        table: "marker_image_uploads",
        expected_def: "CREATE INDEX idx_marker_image_uploads_expired_cleanup ON public.marker_image_uploads USING btree (expires_at) WHERE ((status)::text = 'EXPIRED'::text)",
    },
];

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
    #[error(
        "托管并发索引 {0} 缺失或处于 INVALID 状态，请先修复并重新运行 `lycoris-backend --migrate`"
    )]
    InvalidIndex(String),
    #[error("已存在同名索引 {index} 但定义与预期不符，拒绝自动删除或接管（实际: {actual}）")]
    IndexDefinitionMismatch {
        index: String,
        expected: String,
        actual: String,
    },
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

fn normalize_sql_ws(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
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
/// 迁移在**独占物理连接**上执行：先持有 SQLx 同款迁移 advisory lock 并校验既有迁移历史，
/// 仅在历史干净且索引表名/定义精确匹配时才对未登记并发索引执行恢复（`INVALID` 执行
/// `DROP INDEX CONCURRENTLY` 重建；`VALID` 补记 `_sqlx_migrations`），不匹配则直接报错；
/// 迁移完成后校验全部托管索引均存在、有效且定义精确匹配。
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
    let applied_ok = validate_history_before_recovery(connection).await?;
    recover_managed_concurrent_indexes(connection, &applied_ok).await?;
    MIGRATOR
        .run(&mut *connection)
        .await
        .map_err(MigrationError::from)?;
    verify_managed_indexes_valid_on_conn(connection).await?;
    let _ = connection.unlock().await;
    Ok(())
}

/// 在执行任何索引恢复动作之前，先核验 `_sqlx_migrations` 历史表本身没有脏记录、未知版本或校验和冲突。
async fn validate_history_before_recovery(
    connection: &mut PgConnection,
) -> Result<HashSet<i64>, MigrationError> {
    let history_exists: bool =
        sqlx::query_scalar("SELECT pg_catalog.to_regclass('_sqlx_migrations') IS NOT NULL")
            .fetch_one(&mut *connection)
            .await?;
    if !history_exists {
        return Ok(HashSet::new());
    }

    let rows: Vec<PgRow> = sqlx::query("SELECT version, checksum, success FROM _sqlx_migrations")
        .fetch_all(&mut *connection)
        .await?;
    let mut applied = HashMap::with_capacity(rows.len());
    for row in rows {
        let version: i64 = row.try_get("version")?;
        let checksum: Vec<u8> = row.try_get("checksum")?;
        let success: bool = row.try_get("success")?;
        if !success {
            return Err(MigrationError::Execute(sqlx::migrate::MigrateError::Dirty(
                version,
            )));
        }
        if !MIGRATOR.version_exists(version) {
            return Err(MigrationError::Execute(
                sqlx::migrate::MigrateError::VersionMissing(version),
            ));
        }
        applied.insert(version, checksum);
    }
    for migration in MIGRATOR.iter() {
        if let Some(checksum) = applied.get(&migration.version)
            && checksum.as_slice() != migration.checksum.as_ref()
        {
            return Err(MigrationError::Execute(
                sqlx::migrate::MigrateError::VersionMismatch(migration.version),
            ));
        }
    }
    Ok(applied.into_keys().collect())
}

/// 在只读校验事务内固定 deparser 展示参数：`quote_all_identifiers = off`，并动态纳入
/// `pg_trgm` / `postgis` 扩展实际安装所在的 schema（兼容托管库将扩展安装在 `extensions` 等非 `public`
/// schema 的布局），确保 `pg_get_indexdef` 输出规范化的 `gin_trgm_ops` 与几何类型。
async fn pin_canonical_deparser_settings(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<(), MigrationError> {
    sqlx::query("SET LOCAL quote_all_identifiers = off")
        .execute(&mut **tx)
        .await?;
    let ext_schemas: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT n.nspname::text
         FROM pg_catalog.pg_extension e
         JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
         WHERE e.extname IN ('pg_trgm', 'postgis')
           AND n.nspname NOT IN ('public', 'pg_catalog')
         ORDER BY n.nspname::text",
    )
    .fetch_all(&mut **tx)
    .await?;
    let mut search_path = Vec::with_capacity(ext_schemas.len() + 2);
    // 必须把 pg_catalog 放在最前，杜绝其它 schema 中同名对象遮蔽系统目录视图与函数。
    search_path.push("pg_catalog".to_string());
    search_path.push("public".to_string());
    search_path.extend(ext_schemas);
    sqlx::query(
        "SELECT pg_catalog.set_config(
            'search_path',
            (SELECT pg_catalog.string_agg(pg_catalog.quote_ident(s), ', ' ORDER BY ord)
             FROM pg_catalog.unnest($1::text[]) WITH ORDINALITY AS t(s, ord)),
            true
        )",
    )
    .bind(&search_path)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// 在已持有迁移锁且历史校验干净的前提下，安全恢复未记录成功的托管并发索引迁移：
/// - 同名索引表名/唯一性/完整定义与预期不一致（无论 valid 或 invalid）：硬失败，绝不误删无关索引；
/// - 精确匹配预期定义且 `indisvalid = false`（中断遗留）：`DROP INDEX CONCURRENTLY` 后交由 `MIGRATOR.run` 重建；
/// - 精确匹配预期定义且 `indisvalid = true && indisready = true`（建完后断连未记账）：补写 `_sqlx_migrations`。
async fn recover_managed_concurrent_indexes(
    connection: &mut PgConnection,
    applied_ok: &HashSet<i64>,
) -> Result<(), MigrationError> {
    for spec in MANAGED_CONCURRENT_INDEXES {
        if applied_ok.contains(&spec.version) {
            continue;
        }
        let existing: Option<(String, bool, bool, bool, String)> = {
            let mut tx = connection.begin().await?;
            pin_canonical_deparser_settings(&mut tx).await?;
            let row = sqlx::query_as(
                "SELECT t.relname::text, i.indisunique, i.indisvalid, i.indisready, pg_catalog.pg_get_indexdef(i.indexrelid)
                 FROM pg_catalog.pg_index i
                 JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
                 JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'public' AND c.relname = $1",
            )
            .bind(spec.name)
            .fetch_optional(&mut *tx)
            .await?;
            tx.commit().await?;
            row
        };

        let Some((table_name, is_unique, is_valid, is_ready, actual_def)) = existing else {
            continue;
        };

        let def_matches = !is_unique
            && table_name == spec.table
            && normalize_sql_ws(&actual_def) == normalize_sql_ws(spec.expected_def);
        if !def_matches {
            return Err(MigrationError::IndexDefinitionMismatch {
                index: spec.name.to_string(),
                expected: spec.expected_def.to_string(),
                actual: actual_def,
            });
        }

        if !is_valid {
            tracing::warn!(
                version = spec.version,
                index = spec.name,
                table = spec.table,
                "dropping verified INVALID index left behind by an interrupted CREATE INDEX CONCURRENTLY"
            );
            connection
                .execute(AssertSqlSafe(format!(
                    "DROP INDEX CONCURRENTLY IF EXISTS public.{}",
                    spec.name
                )))
                .await?;
        } else if is_ready {
            let Some(migration) = MIGRATOR.iter().find(|m| m.version == spec.version) else {
                continue;
            };
            tracing::info!(
                version = spec.version,
                index = spec.name,
                "adopting verified VALID concurrent index whose migration history insert was interrupted"
            );
            connection
                .ensure_migrations_table("_sqlx_migrations")
                .await?;
            connection.skip("_sqlx_migrations", migration).await?;
        } else {
            return Err(MigrationError::InvalidIndex(spec.name.to_string()));
        }
    }
    Ok(())
}

#[derive(sqlx::FromRow)]
struct ManagedIndexState {
    name: String,
    table_name: Option<String>,
    indisunique: Option<bool>,
    indisvalid: Option<bool>,
    indisready: Option<bool>,
    indexdef: Option<String>,
}

/// 在固定 deparser 参数（`quote_all_identifiers = off`、`search_path = public, pg_catalog`）的短只读事务中
/// 校验所有托管并发索引均存在、`indisvalid = true`、`indisready = true`，且表名与定义精确匹配。
async fn verify_managed_indexes_valid_on_conn(
    connection: &mut PgConnection,
) -> Result<(), MigrationError> {
    let mut tx = connection.begin().await?;
    let result = verify_managed_indexes_valid_in_tx(&mut tx).await;
    let _ = tx.rollback().await;
    result
}

async fn verify_managed_indexes_valid_on_pool(pool: &PgPool) -> Result<(), MigrationError> {
    let mut tx = pool.begin().await?;
    let result = verify_managed_indexes_valid_in_tx(&mut tx).await;
    let _ = tx.rollback().await;
    result
}

async fn verify_managed_indexes_valid_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<(), MigrationError> {
    let managed_names: Vec<&'static str> = MANAGED_CONCURRENT_INDEXES
        .iter()
        .map(|spec| spec.name)
        .collect();
    if managed_names.is_empty() {
        return Ok(());
    }
    pin_canonical_deparser_settings(tx).await?;
    let rows: Vec<ManagedIndexState> = sqlx::query_as(
        "SELECT t.name, idx.table_name, idx.indisunique, idx.indisvalid, idx.indisready, idx.indexdef
         FROM pg_catalog.unnest($1::text[]) AS t(name)
         LEFT JOIN (
             SELECT
                 c.relname::text AS relname,
                 tbl.relname::text AS table_name,
                 i.indisunique,
                 i.indisvalid,
                 i.indisready,
                 pg_catalog.pg_get_indexdef(i.indexrelid) AS indexdef
             FROM pg_catalog.pg_index i
             JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
             JOIN pg_catalog.pg_class tbl ON tbl.oid = i.indrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
         ) idx ON idx.relname = t.name",
    )
    .bind(&managed_names)
    .fetch_all(&mut **tx)
    .await?;

    let by_name: HashMap<String, ManagedIndexState> = rows
        .into_iter()
        .map(|row| (row.name.clone(), row))
        .collect();

    for spec in MANAGED_CONCURRENT_INDEXES {
        let Some(state) = by_name.get(spec.name) else {
            return Err(MigrationError::InvalidIndex(spec.name.to_string()));
        };
        let (Some(table_name), Some(is_unique), Some(is_valid), Some(is_ready), Some(actual_def)) = (
            state.table_name.as_deref(),
            state.indisunique,
            state.indisvalid,
            state.indisready,
            state.indexdef.as_deref(),
        ) else {
            return Err(MigrationError::InvalidIndex(spec.name.to_string()));
        };
        if !is_valid || !is_ready {
            return Err(MigrationError::InvalidIndex(spec.name.to_string()));
        }
        if is_unique
            || table_name != spec.table
            || normalize_sql_ws(actual_def) != normalize_sql_ws(spec.expected_def)
        {
            return Err(MigrationError::IndexDefinitionMismatch {
                index: spec.name.to_string(),
                expected: spec.expected_def.to_string(),
                actual: actual_def.to_string(),
            });
        }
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

/// 只读校验：确认所有内嵌迁移都已在目标库成功应用、校验和一致且全部托管并发索引完整有效。
/// 不修改数据库结构；普通启动调用它。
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

    // 与 migrate::run 共用同一左连接校验器：缺失、无效或定义被替换的托管并发索引均拒绝启动。
    verify_managed_indexes_valid_on_pool(pool).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_concurrent_index_specs_cover_all_migrator_concurrent_indexes() {
        let from_migrator: Vec<(i64, String)> = MIGRATOR
            .iter()
            .filter_map(|m| concurrent_index_target(m).map(|idx| (m.version, idx)))
            .collect();
        let from_specs: Vec<(i64, String)> = MANAGED_CONCURRENT_INDEXES
            .iter()
            .map(|spec| (spec.version, spec.name.to_string()))
            .collect();
        assert_eq!(from_migrator, from_specs);
        assert_eq!(from_specs.len(), 22);
        assert_eq!(from_specs.first().map(|(v, _)| *v), Some(23));
        assert_eq!(from_specs.last().map(|(v, _)| *v), Some(44));
    }
}
