//! 用户数据访问。
//!
//! 固定查询全部使用 SQLx 编译期宏（`query_file_as!` / `query_file_scalar!` /
//! `query_file!`）与 `queries/*.sql`，由 `.sqlx` 离线元数据提供编译期类型与列检查。
//! 所有业务参数一律 `bind`；真正动态的库名（临时测试库）另用运行期 `AssertSqlSafe`。
//!
//! 并发要点：
//! - 改密/重置/删除/恢复都以 `row_version`（可选再带旧密码、`session_version`）
//!   作为条件更新，避免旧请求覆盖并发重置。
//! - 注册在 `pg_advisory_xact_lock` 下重新检查用户名与规范化邮箱（历史数据允许重复，
//!   不能加唯一索引，也不能自动清理账号），再插入；密码哈希在持锁前完成。

use std::collections::HashSet;
use std::time::Duration;

use chrono::{DateTime, Utc};
use sqlx::Row;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::media::{ImageStore, MediaDirectory, parse_media_url};

/// 后台定期巡检并重试 `pending_media_deletions` 的间隔。
pub const MEDIA_DELETION_SWEEP_INTERVAL: Duration = Duration::from_secs(60);

/// 自主注销后，保留的公开点位与历史提案所使用的匿名署名占位符。
pub const DELETED_ACCOUNT_LABEL: &str = "[deleted]";

/// PostgreSQL `char_length` limit shared by accounts and attribution snapshots.
/// Migration 0012 widens legacy attribution columns to match existing accounts.
pub const USERNAME_MAX: usize = 255;

/// 注册唯一性检查共用的事务级 advisory lock key。
///
/// 任何 Rust 注册入口都必须先取得该锁；它是唯一约束缺失期间的临时兜底。
/// 值本身无业务含义，只要全进程一致即可。
pub const REGISTER_ADVISORY_LOCK_KEY: i64 = 0x4C59_434F_5249_5301;

/// `users` 行，与 `schema-baseline.sql` 结构一一对应。
///
/// 含 `password`，因此 Debug 经过脱敏，避免后续诊断整份输出历史哈希或明文。
#[derive(Clone, PartialEq, Eq)]
pub struct UserRow {
    pub id: i32,
    pub public_id: Uuid,
    pub username: Option<String>,
    pub nickname: Option<String>,
    pub email: Option<String>,
    pub password: Option<String>,
    pub avatar_url: Option<String>,
    pub pronouns: Option<String>,
    pub signature: Option<String>,
    pub role: String,
    pub deleted: bool,
    pub deleted_at: Option<DateTime<Utc>>,
    pub session_version: i64,
    pub row_version: i64,
}

impl std::fmt::Debug for UserRow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UserRow")
            .field("id", &self.id)
            .field("public_id", &self.public_id)
            .field("username", &self.username)
            .field("role", &self.role)
            .field("deleted", &self.deleted)
            .field("session_version", &self.session_version)
            .field("row_version", &self.row_version)
            .field("password", &"<redacted>")
            .finish_non_exhaustive()
    }
}

impl UserRow {
    pub fn is_admin(&self) -> bool {
        self.role.eq_ignore_ascii_case("ADMIN")
    }

    pub fn username_or_empty(&self) -> &str {
        self.username.as_deref().unwrap_or("")
    }
}

/// 条件更新返回的版本对。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VersionRow {
    pub session_version: i64,
    pub row_version: i64,
}

/// A username may contain `@`. Match both namespaces without changing username
/// case, and count an account only once when its username and email both match.
pub async fn find_active_by_identity(
    pool: &sqlx::PgPool,
    identity: &str,
) -> Result<Vec<UserRow>, sqlx::Error> {
    let email = identity.to_lowercase();
    let (mut candidates, emails) = tokio::try_join!(
        find_active_by_username(pool, identity),
        find_active_by_email(pool, &email),
    )?;
    candidates.extend(emails);
    candidates.sort_unstable_by_key(|user| user.id);
    candidates.dedup_by_key(|user| user.id);
    Ok(candidates)
}

pub async fn find_active_by_id<'e, E>(executor: E, id: i32) -> Result<Option<UserRow>, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query_file_as!(UserRow, "queries/find_active_by_id.sql", id)
        .fetch_optional(executor)
        .await
}

pub async fn find_any_by_id<'e, E>(executor: E, id: i32) -> Result<Option<UserRow>, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query_file_as!(UserRow, "queries/find_any_by_id.sql", id)
        .fetch_optional(executor)
        .await
}

/// 按用户名精确匹配的未删除账号；历史库可能重复，调用方需自行判断数量。
pub async fn find_active_by_username<'e, E>(
    executor: E,
    username: &str,
) -> Result<Vec<UserRow>, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query_file_as!(UserRow, "queries/find_active_by_username.sql", username)
        .fetch_all(executor)
        .await
}

/// 按规范化（小写）邮箱匹配的未删除账号；历史库可能重复。
pub async fn find_active_by_email<'e, E>(
    executor: E,
    email_lower: &str,
) -> Result<Vec<UserRow>, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query_file_as!(UserRow, "queries/find_active_by_email.sql", email_lower)
        .fetch_all(executor)
        .await
}

/// 用户名是否已被任意账号（含软删除）占用。
pub async fn username_exists_any<'e, E>(executor: E, username: &str) -> Result<bool, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    let exists = sqlx::query_file_scalar!("queries/username_exists_any.sql", username)
        .fetch_one(executor)
        .await?;
    Ok(exists.unwrap_or(false))
}

/// 规范化（小写）邮箱是否已被任意账号（含软删除）占用。
pub async fn email_exists_any<'e, E>(executor: E, email_lower: &str) -> Result<bool, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    let exists = sqlx::query_file_scalar!("queries/email_exists_any.sql", email_lower)
        .fetch_one(executor)
        .await?;
    Ok(exists.unwrap_or(false))
}

/// 新用户名是否会与登录标识的另一个命名空间冲突：已有账号（含软删除）的邮箱。
///
/// 登录同时按用户名和邮箱匹配，命中多个账号时一律失败。若允许用户名等于他人邮箱，
/// 任何人都能注册一个“影子”账号，让邮箱主人永远无法用邮箱登录。
pub async fn username_matches_any_email<'e, E>(
    executor: E,
    username: &str,
) -> Result<bool, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE lower(email) = lower($1))")
        .bind(username)
        .fetch_one(executor)
        .await
}

/// 新邮箱是否已被某个账号（含软删除）用作用户名；历史用户名允许含 `@`。
pub async fn email_matches_any_username<'e, E>(
    executor: E,
    email_lower: &str,
) -> Result<bool, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE lower(username) = $1)")
        .bind(email_lower)
        .fetch_one(executor)
        .await
}

/// 插入新用户：`role=USER`、`deleted=false`、版本从 0 开始。
pub async fn insert_user<'e, E>(
    executor: E,
    username: &str,
    nickname: &str,
    email_lower: &str,
    password_hash: &str,
) -> Result<UserRow, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query_file_as!(
        UserRow,
        "queries/insert_user.sql",
        Uuid::new_v4(),
        username,
        nickname,
        email_lower,
        password_hash
    )
    .fetch_one(executor)
    .await
}

/// 条件更新资料；返回更新后的行；版本冲突返回 `None`。
pub async fn update_profile<'e, E>(
    executor: E,
    id: i32,
    expected_row_version: i64,
    nickname: Option<&str>,
    pronouns: Option<&str>,
    signature: Option<&str>,
) -> Result<Option<UserRow>, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query_file_as!(
        UserRow,
        "queries/update_profile.sql",
        nickname,
        pronouns,
        signature,
        id,
        expected_row_version
    )
    .fetch_optional(executor)
    .await
}

/// 历史明文成功登录后升级为 BCrypt：条件更新保证并发重置不会被旧登录覆盖。
/// 返回是否命中原密码与版本。
pub async fn upgrade_legacy_password<'e, E>(
    executor: E,
    id: i32,
    expected_password: &str,
    expected_row_version: i64,
    new_password_hash: &str,
) -> Result<bool, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    let result = sqlx::query_file!(
        "queries/upgrade_legacy_password.sql",
        new_password_hash,
        id,
        expected_password,
        expected_row_version
    )
    .execute(executor)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// 改密：要求旧密码与 `row_version`/`session_version` 同时匹配，防止并发重置被旧登录覆盖。
pub async fn change_password<'e, E>(
    executor: E,
    id: i32,
    expected_password: &str,
    expected_row_version: i64,
    expected_session_version: i64,
    new_password_hash: &str,
) -> Result<Option<VersionRow>, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query_file_as!(
        VersionRow,
        "queries/change_password.sql",
        new_password_hash,
        id,
        expected_password,
        expected_row_version,
        expected_session_version
    )
    .fetch_optional(executor)
    .await
}

/// 管理员重置密码；已删除账号不更新。
pub async fn reset_password<'e, E>(
    executor: E,
    id: i32,
    expected_row_version: i64,
    new_password_hash: &str,
) -> Result<Option<VersionRow>, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query_file_as!(
        VersionRow,
        "queries/reset_password.sql",
        new_password_hash,
        id,
        expected_row_version
    )
    .fetch_optional(executor)
    .await
}

/// 软删除；仅未删除账号可删。返回是否命中。
pub async fn soft_delete<'e, E>(
    executor: E,
    id: i32,
    expected_row_version: i64,
) -> Result<bool, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    let result = sqlx::query_file!("queries/soft_delete.sql", id, expected_row_version)
        .execute(executor)
        .await?;
    Ok(result.rows_affected() == 1)
}

/// 恢复；仅已删除账号可恢复。返回是否命中。
pub async fn restore<'e, E>(
    executor: E,
    id: i32,
    expected_row_version: i64,
) -> Result<bool, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    let result = sqlx::query_file!("queries/restore.sql", id, expected_row_version)
        .execute(executor)
        .await?;
    Ok(result.rows_affected() == 1)
}

/// 管理员分页查询：`q` 空串表示全部，否则大小写不敏感模糊匹配用户名/昵称/邮箱。
/// 排序固定 `id DESC`（与 Java 一致）。返回 `(总数, 当页行)`。
pub async fn search_for_admin(
    pool: &sqlx::PgPool,
    q: &str,
    page: i64,
    size: i64,
) -> Result<(i64, Vec<UserRow>), sqlx::Error> {
    let trimmed = q.trim();
    let pattern = if trimmed.is_empty() {
        None
    } else {
        Some(format!(
            "%{}%",
            crate::modules::markers::moderation::escape_like(trimmed)
        ))
    };
    let numeric_id =
        if !trimmed.is_empty() && trimmed.chars().all(|character| character.is_ascii_digit()) {
            trimmed.parse::<i64>().ok()
        } else {
            None
        };
    let total: i64 = sqlx::query_file_scalar!(
        "queries/admin_users_count.sql",
        pattern.as_deref(),
        numeric_id
    )
    .fetch_one(pool)
    .await?
    .unwrap_or(0);
    let offset = page.saturating_mul(size);
    let rows = sqlx::query_file_as!(
        UserRow,
        "queries/admin_users_page.sql",
        pattern.as_deref(),
        numeric_id,
        size,
        offset,
    )
    .fetch_all(pool)
    .await?;
    Ok((total, rows))
}

/// 在同一 `REPEATABLE READ READ ONLY` 快照内执行管理员用户分页查询，确保 `total`、
/// 资料字段、`deleted` 与 `self_deleted` 来自完全一致的数据库视图。
pub async fn search_for_admin_snapshot(
    pool: &sqlx::PgPool,
    q: &str,
    page: i64,
    size: i64,
) -> Result<(i64, Vec<(UserRow, bool)>), sqlx::Error> {
    let trimmed = q.trim();
    let pattern = if trimmed.is_empty() {
        None
    } else {
        Some(format!(
            "%{}%",
            crate::modules::markers::moderation::escape_like(trimmed)
        ))
    };
    let numeric_id =
        if !trimmed.is_empty() && trimmed.chars().all(|character| character.is_ascii_digit()) {
            trimmed.parse::<i64>().ok()
        } else {
            None
        };

    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await?;

    let total: i64 = sqlx::query_file_scalar!(
        "queries/admin_users_count.sql",
        pattern.as_deref(),
        numeric_id
    )
    .fetch_one(&mut *tx)
    .await?
    .unwrap_or(0);

    let offset = page.saturating_mul(size);
    let raw_rows = sqlx::query(
        r#"
        SELECT id, public_id, username, nickname, email, password, avatar_url, pronouns, signature,
               role, deleted, deleted_at, session_version, row_version, self_deleted
        FROM public.users
        WHERE ($1::text IS NULL OR username ILIKE $1 ESCAPE '\'
               OR nickname ILIKE $1 ESCAPE '\' OR email ILIKE $1 ESCAPE '\'
               OR ($2::bigint IS NOT NULL AND id = $2))
        ORDER BY id DESC
        LIMIT $3 OFFSET $4
        "#,
    )
    .bind(pattern.as_deref())
    .bind(numeric_id)
    .bind(size)
    .bind(offset)
    .fetch_all(&mut *tx)
    .await?;

    tx.commit().await?;

    let mut items = Vec::with_capacity(raw_rows.len());
    for row in raw_rows {
        let user = UserRow {
            id: row.try_get("id")?,
            public_id: row.try_get("public_id")?,
            username: row.try_get("username")?,
            nickname: row.try_get("nickname")?,
            email: row.try_get("email")?,
            password: row.try_get("password")?,
            avatar_url: row.try_get("avatar_url")?,
            pronouns: row.try_get("pronouns")?,
            signature: row.try_get("signature")?,
            role: row.try_get("role")?,
            deleted: row.try_get("deleted")?,
            deleted_at: row.try_get("deleted_at")?,
            session_version: row.try_get("session_version")?,
            row_version: row.try_get("row_version")?,
        };
        let self_deleted: bool = row.try_get("self_deleted")?;
        items.push((user, self_deleted));
    }

    Ok((total, items))
}

/// 在用户写事务首步加 `FOR SHARE` 锁校验账号仍处于有效状态，与 `self_delete_account`
/// 的 `FOR UPDATE` 锁严格串行，防止已过鉴权的并发写入在账号注销后重新创建私有数据。
pub async fn lock_active_user_for_write(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: i32,
) -> Result<bool, sqlx::Error> {
    let active: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM public.users WHERE id = $1 AND deleted = false AND self_deleted = false FOR SHARE",
    )
    .bind(user_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(active.is_some())
}

/// 按 `public_id` 锁定用户行 `FOR SHARE` 校验有效状态。
///
/// - 当 `require_exists = true`（真实 HTTP 登录会话）时，缺失或已删除均返回 `Ok(false)`；
/// - 当 `require_exists = false`（仅用于无 `users` 行的直接服务层单元测试）时，
///   若存在对应 `users` 行则同样加 `FOR SHARE` 锁并拦截已删除账号，未建用户行才放行。
pub async fn lock_active_user_by_public_id_for_write(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    public_id: &str,
    require_exists: bool,
) -> Result<bool, sqlx::Error> {
    let Ok(uuid) = Uuid::parse_str(public_id.trim()) else {
        return Ok(!require_exists);
    };
    let status: Option<(bool, bool)> = sqlx::query_as(
        "SELECT deleted, self_deleted FROM public.users WHERE public_id = $1 FOR SHARE",
    )
    .bind(uuid)
    .fetch_optional(&mut **tx)
    .await?;
    match status {
        Some((deleted, self_deleted)) => Ok(!deleted && !self_deleted),
        None => Ok(!require_exists),
    }
}

/// 账号自主注销事务提交后的清理线索。
#[derive(Debug, Clone)]
pub struct SelfDeleteOutcome {
    pub markers_mutated: bool,
    pub queued_media_deletions: usize,
}

/// 原子执行账号自主永久注销：
/// - 首先锁 `users` 行 `FOR UPDATE`（与全部用户写事务的 `FOR SHARE` 串行），清除全部个人资料、
///   邮箱、用户名、密码、头像并设置 `deleted=true, self_deleted=true`，推进 `session_version` /
///   `row_version`（同时立即释放原用户名与邮箱）；
/// - 严格遵循与审核一致的加锁顺序：先 `marker_edit_proposals` / `marker_image_proposals`
///   （按 `id ASC`），再锁该用户全部关联 `map_markers`（按 `id ASC`），在锁内统一分类：
///   删除私有/待审核/已驳回/已停用点位，保留已公开审核通过且未停用的社区点位并匿名化署名；
/// - 清除旧式 `last_edited_by` 署名及曾任管理员的历史 `reviewed_by` / `moderation_events` 归属；
/// - 在同一事务内把历史/当前头像前缀及待删点位图片 URL 写入 `pending_media_deletions`，
///   确保提交后磁盘原图与缩略图清理可异步执行且跨崩溃可恢复。
///
/// 若 `row_version`/`session_version`/旧密码/非管理员条件未命中则返回 `Ok(None)`（409 冲突）。
#[allow(clippy::too_many_arguments)]
pub async fn self_delete_account(
    pool: &sqlx::PgPool,
    user_id: i32,
    public_id: Uuid,
    expected_password: &str,
    expected_row_version: i64,
    expected_session_version: i64,
) -> Result<Option<SelfDeleteOutcome>, sqlx::Error> {
    let mut tx = pool.begin().await?;

    // 1. 先锁定用户行，读取旧用户名与当前头像并原子校验全部前提条件。
    let locked_user: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        r#"
        SELECT username, avatar_url
        FROM public.users
        WHERE id = $1
          AND deleted = false
          AND self_deleted = false
          AND upper(role COLLATE "C") <> 'ADMIN'
          AND password = $2
          AND row_version = $3
          AND session_version = $4
        FOR UPDATE
        "#,
    )
    .bind(user_id)
    .bind(expected_password)
    .bind(expected_row_version)
    .bind(expected_session_version)
    .fetch_optional(&mut *tx)
    .await?;

    let Some((old_username_raw, locked_avatar_url)) = locked_user else {
        return Ok(None);
    };

    let old_username: Option<String> = old_username_raw
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty() && value != DELETED_ACCOUNT_LABEL);

    sqlx::query(
        r#"
        UPDATE public.users
        SET deleted = true,
            self_deleted = true,
            deleted_at = now(),
            username = NULL,
            nickname = NULL,
            email = NULL,
            password = NULL,
            avatar_url = NULL,
            pronouns = NULL,
            signature = NULL,
            email_verified_at = NULL,
            session_version = session_version + 1,
            row_version = row_version + 1
        WHERE id = $1
        "#,
    )
    .bind(user_id)
    .execute(&mut *tx)
    .await?;

    let public_id_str = public_id.to_string();
    let mut candidate_urls: HashSet<String> = HashSet::new();
    let mut markers_mutated = false;

    // 2. 与审核保持一致的加锁顺序：先按 id 升序锁相关编辑/图片提案，再按 id 升序锁全部相关点位，
    //    避免与后台并发审批交叉死锁，并保证分类判定与署名抹除全程处于行锁保护下。
    let _locked_edit_proposals: Vec<i64> = sqlx::query_scalar(
        r#"
        SELECT id
        FROM public.marker_edit_proposals
        WHERE proposer_public_id = $1
           OR marker_id IN (SELECT id FROM public.map_markers WHERE user_public_id = $1)
           OR ($2::text IS NOT NULL AND (reviewed_by = $2 OR (proposer_public_id IS NULL AND proposer_username = $2)))
        ORDER BY id ASC
        FOR UPDATE
        "#,
    )
    .bind(&public_id_str)
    .bind(old_username.as_deref())
    .fetch_all(&mut *tx)
    .await?;

    let _locked_image_proposals: Vec<i64> = sqlx::query_scalar(
        r#"
        SELECT id
        FROM public.marker_image_proposals
        WHERE proposer_public_id = $1
           OR marker_id IN (SELECT id FROM public.map_markers WHERE user_public_id = $1)
           OR ($2::text IS NOT NULL AND (reviewed_by = $2 OR (proposer_public_id IS NULL AND proposer_username = $2)))
        ORDER BY id ASC
        FOR UPDATE
        "#,
    )
    .bind(&public_id_str)
    .bind(old_username.as_deref())
    .fetch_all(&mut *tx)
    .await?;

    let _locked_reports: Vec<i64> = sqlx::query_scalar(
        r#"
        SELECT id
        FROM public.marker_reports
        WHERE reporter_public_id = $1
           OR marker_id IN (SELECT id FROM public.map_markers WHERE user_public_id = $1)
           OR ($2::text IS NOT NULL AND (reviewed_by = $2 OR (reporter_public_id IS NULL AND reporter_username = $2)))
        ORDER BY id ASC
        FOR UPDATE
        "#,
    )
    .bind(&public_id_str)
    .bind(old_username.as_deref())
    .fetch_all(&mut *tx)
    .await?;

    // 锁定该用户拥有的全部点位以及记录了其最近编辑归属的点位，再在锁内分类。
    #[derive(sqlx::FromRow)]
    struct LockedMarkerRow {
        id: i64,
        user_public_id: Option<String>,
        is_public: bool,
        review_status: String,
        deactivated: bool,
        mark_image: Option<String>,
    }
    let locked_markers: Vec<LockedMarkerRow> = sqlx::query_as(
        r#"
        SELECT id, user_public_id, is_public, review_status, deactivated, mark_image
        FROM public.map_markers
        WHERE user_public_id = $1
           OR last_edited_by_public_id = $1
           OR ($2::text IS NOT NULL AND last_edited_by_public_id IS NULL AND last_edited_by = $2)
        ORDER BY id ASC
        FOR UPDATE
        "#,
    )
    .bind(&public_id_str)
    .bind(old_username.as_deref())
    .fetch_all(&mut *tx)
    .await?;

    let mut removable_ids: Vec<i64> = Vec::new();
    let mut preserved_owned_ids: Vec<i64> = Vec::new();
    let mut other_edited_ids: Vec<i64> = Vec::new();

    for row in locked_markers {
        if row.user_public_id.as_deref() == Some(public_id_str.as_str()) {
            let keep_public = row.is_public
                && row.review_status.eq_ignore_ascii_case("APPROVED")
                && !row.deactivated;
            if keep_public {
                preserved_owned_ids.push(row.id);
            } else {
                removable_ids.push(row.id);
                if let Some(url) = row.mark_image.as_deref()
                    && !url.trim().is_empty()
                {
                    candidate_urls.insert(url.to_string());
                }
            }
        } else {
            other_edited_ids.push(row.id);
        }
    }

    // 3. 删除个人收藏与未完成的断点续传会话（分片表通过外键级联删除）。
    sqlx::query("DELETE FROM public.marker_favorites WHERE user_public_id = $1")
        .bind(&public_id_str)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM public.marker_image_uploads WHERE owner_public_id = $1")
        .bind(public_id)
        .execute(&mut *tx)
        .await?;

    // 4. 删除已锁定分类为可移除的个人点位（私有/待审核/已驳回/已停用）及其关联记录。
    if !removable_ids.is_empty() {
        let photo_urls: Vec<String> = sqlx::query_scalar(
            "SELECT image_url FROM public.marker_photos WHERE marker_id = ANY($1)",
        )
        .bind(&removable_ids)
        .fetch_all(&mut *tx)
        .await?;
        for url in photo_urls {
            if !url.trim().is_empty() {
                candidate_urls.insert(url);
            }
        }
        let proposal_urls: Vec<String> = sqlx::query_scalar(
            "SELECT image_url FROM public.marker_image_proposals WHERE marker_id = ANY($1)",
        )
        .bind(&removable_ids)
        .fetch_all(&mut *tx)
        .await?;
        for url in proposal_urls {
            if !url.trim().is_empty() {
                candidate_urls.insert(url);
            }
        }

        sqlx::query("DELETE FROM public.marker_favorites WHERE marker_id = ANY($1)")
            .bind(&removable_ids)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM public.marker_edit_proposals WHERE marker_id = ANY($1)")
            .bind(&removable_ids)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM public.marker_image_proposals WHERE marker_id = ANY($1)")
            .bind(&removable_ids)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM public.marker_image_uploads WHERE marker_id = ANY($1)")
            .bind(&removable_ids)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM public.marker_reports WHERE marker_id = ANY($1)")
            .bind(&removable_ids)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM public.map_markers WHERE id = ANY($1)")
            .bind(&removable_ids)
            .execute(&mut *tx)
            .await?;
        markers_mutated = true;
    }

    // 5. 保留已公开审核通过且未停用的社区点位，彻底匿名化作者与最近编辑者署名（含历史无 public_id 记录）。
    if !preserved_owned_ids.is_empty() {
        let anonymized_owned = sqlx::query(
            r#"
            UPDATE public.map_markers
            SET user_public_id = NULL,
                creation_fingerprint = NULL,
                username = $2,
                last_edited_by = CASE
                    WHEN last_edited_by_public_id = $1
                      OR (last_edited_by_public_id IS NULL AND (last_edited_by_owner = true OR ($3::text IS NOT NULL AND last_edited_by = $3)))
                    THEN NULL
                    ELSE last_edited_by
                END,
                last_edited_by_public_id = CASE
                    WHEN last_edited_by_public_id = $1
                    THEN NULL
                    ELSE last_edited_by_public_id
                END,
                last_edited_by_owner = CASE
                    WHEN last_edited_by_public_id = $1
                      OR (last_edited_by_public_id IS NULL AND (last_edited_by_owner = true OR ($3::text IS NOT NULL AND last_edited_by = $3)))
                    THEN false
                    ELSE last_edited_by_owner
                END
            WHERE id = ANY($4)
            "#,
        )
        .bind(&public_id_str)
        .bind(DELETED_ACCOUNT_LABEL)
        .bind(old_username.as_deref())
        .bind(&preserved_owned_ids)
        .execute(&mut *tx)
        .await?;
        if anonymized_owned.rows_affected() > 0 {
            markers_mutated = true;
        }
    }

    if !other_edited_ids.is_empty() {
        let anonymized_edited = sqlx::query(
            r#"
            UPDATE public.map_markers
            SET last_edited_by = NULL,
                last_edited_by_public_id = NULL,
                last_edited_by_owner = false
            WHERE id = ANY($1)
            "#,
        )
        .bind(&other_edited_ids)
        .execute(&mut *tx)
        .await?;
        if anonymized_edited.rows_affected() > 0 {
            markers_mutated = true;
        }
    }

    // 6. 删除本人尚未审核的编辑/图片提案；历史已审核提案匿名化（含旧式无 proposer_public_id 行），
    //    并抹除曾任管理员时留下的 reviewed_by 与 moderation_events 归属。
    sqlx::query(
        "DELETE FROM public.marker_edit_proposals WHERE proposer_public_id = $1 AND status = 'PENDING'",
    )
    .bind(&public_id_str)
    .execute(&mut *tx)
    .await?;

    let deleted_pending_images: Vec<String> = sqlx::query_scalar(
        r#"
        DELETE FROM public.marker_image_proposals
        WHERE proposer_public_id = $1 AND status = 'PENDING'
        RETURNING image_url
        "#,
    )
    .bind(&public_id_str)
    .fetch_all(&mut *tx)
    .await?;
    for url in deleted_pending_images {
        if !url.trim().is_empty() {
            candidate_urls.insert(url);
        }
    }

    sqlx::query(
        r#"
        UPDATE public.marker_edit_proposals
        SET proposer_public_id = NULL,
            proposer_username = $2,
            proposer_is_owner = false
        WHERE proposer_public_id = $1
           OR ($3::text IS NOT NULL AND proposer_public_id IS NULL AND proposer_username = $3)
        "#,
    )
    .bind(&public_id_str)
    .bind(DELETED_ACCOUNT_LABEL)
    .bind(old_username.as_deref())
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        r#"
        UPDATE public.marker_image_proposals
        SET proposer_public_id = NULL,
            proposer_username = $2
        WHERE proposer_public_id = $1
           OR ($3::text IS NOT NULL AND proposer_public_id IS NULL AND proposer_username = $3)
        "#,
    )
    .bind(&public_id_str)
    .bind(DELETED_ACCOUNT_LABEL)
    .bind(old_username.as_deref())
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "DELETE FROM public.marker_reports WHERE reporter_public_id = $1 AND status = 'PENDING'",
    )
    .bind(&public_id_str)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        r#"
        UPDATE public.marker_reports
        SET reporter_public_id = NULL,
            reporter_username = $2
        WHERE reporter_public_id = $1
           OR ($3::text IS NOT NULL AND reporter_public_id IS NULL AND reporter_username = $3)
        "#,
    )
    .bind(&public_id_str)
    .bind(DELETED_ACCOUNT_LABEL)
    .bind(old_username.as_deref())
    .execute(&mut *tx)
    .await?;

    if let Some(username) = old_username.as_deref() {
        sqlx::query(
            "UPDATE public.marker_edit_proposals SET reviewed_by = $2 WHERE reviewed_by = $1",
        )
        .bind(username)
        .bind(DELETED_ACCOUNT_LABEL)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE public.marker_image_proposals SET reviewed_by = $2 WHERE reviewed_by = $1",
        )
        .bind(username)
        .bind(DELETED_ACCOUNT_LABEL)
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE public.marker_reports SET reviewed_by = $2 WHERE reviewed_by = $1")
            .bind(username)
            .bind(DELETED_ACCOUNT_LABEL)
            .execute(&mut *tx)
            .await?;
    }

    sqlx::query(
        r#"
        UPDATE public.moderation_events
        SET actor_public_id = $2,
            actor_username = $2
        WHERE actor_public_id = $1
        "#,
    )
    .bind(&public_id_str)
    .bind(DELETED_ACCOUNT_LABEL)
    .execute(&mut *tx)
    .await?;

    // 7. 同事务内登记可恢复的媒体删除任务：
    //    - 按 `avatar-{public_id}-` 前缀清除全部历史与当前头像；
    //    - 若当前头像 URL 不符合该前缀（兼容旧数据），额外按 URL 登记；
    //    - 登记全部待清理的点位图片 URL。
    let mut queued_media_deletions = 0usize;
    let avatar_prefix = format!("avatar-{public_id}-");
    sqlx::query(
        "INSERT INTO public.pending_media_deletions (kind, target) VALUES ('avatar_prefix', $1)",
    )
    .bind(&avatar_prefix)
    .execute(&mut *tx)
    .await?;
    queued_media_deletions += 1;

    if let Some(avatar_url) = locked_avatar_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
        && !avatar_url.starts_with(&format!("/uploads/avatars/{avatar_prefix}"))
    {
        sqlx::query("INSERT INTO public.pending_media_deletions (kind, target) VALUES ('url', $1)")
            .bind(avatar_url)
            .execute(&mut *tx)
            .await?;
        queued_media_deletions += 1;
    }

    let mut sorted_urls: Vec<String> = candidate_urls.into_iter().collect();
    sorted_urls.sort();
    for url in sorted_urls {
        sqlx::query("INSERT INTO public.pending_media_deletions (kind, target) VALUES ('url', $1)")
            .bind(&url)
            .execute(&mut *tx)
            .await?;
        queued_media_deletions += 1;
    }

    tx.commit().await?;

    Ok(Some(SelfDeleteOutcome {
        markers_mutated,
        queued_media_deletions,
    }))
}

/// 排空当前到期的 `pending_media_deletions` 队列（每次认领最多 64 条并立即释放数据库锁）。
///
/// 返回本轮已确认完成并出队的记录数；单条遇磁盘/数据库故障时保留在队列中等待下次退避重试。
pub async fn drain_pending_media_deletions(pool: &sqlx::PgPool, images: &ImageStore) -> usize {
    let mut completed = 0usize;
    loop {
        let claimed: Vec<(i64, String, String)> = match sqlx::query_as(
            r#"
            UPDATE public.pending_media_deletions
            SET attempts = attempts + 1,
                next_attempt_at = now() + interval '5 minutes'
            WHERE id IN (
                SELECT id
                FROM public.pending_media_deletions
                WHERE next_attempt_at <= now()
                ORDER BY id ASC
                LIMIT 64
                FOR UPDATE SKIP LOCKED
            )
            RETURNING id, kind, target
            "#,
        )
        .fetch_all(pool)
        .await
        {
            Ok(rows) => rows,
            Err(error) => {
                tracing::warn!(
                    target: "lycoris_backend::media",
                    code = ?error.as_database_error().and_then(|e| e.code()),
                    "认领待清理媒体队列失败"
                );
                break;
            }
        };

        if claimed.is_empty() {
            break;
        }
        let batch_len = claimed.len();

        for (id, kind, target) in claimed {
            let outcome: Result<(), String> = match kind.as_str() {
                "url" => process_url_deletion(pool, images, &target).await,
                "avatar_prefix" => process_avatar_prefix_deletion(pool, images, &target).await,
                _ => Ok(()),
            };
            match outcome {
                Ok(()) => {
                    if sqlx::query("DELETE FROM public.pending_media_deletions WHERE id = $1")
                        .bind(id)
                        .execute(pool)
                        .await
                        .is_ok()
                    {
                        completed += 1;
                    }
                }
                Err(reason) => {
                    tracing::warn!(
                        target: "lycoris_backend::media",
                        task_id = id,
                        kind = %kind,
                        "异步媒体清理失败，保留队列项待重试: {reason}"
                    );
                    let _ = sqlx::query(
                        "UPDATE public.pending_media_deletions SET last_error = $2 WHERE id = $1",
                    )
                    .bind(id)
                    .bind(&reason)
                    .execute(pool)
                    .await;
                }
            }
        }

        if batch_len < 64 {
            break;
        }
    }
    completed
}

async fn process_url_deletion(
    pool: &sqlx::PgPool,
    images: &ImageStore,
    url: &str,
) -> Result<(), String> {
    let Some((directory, filename)) = parse_media_url(url) else {
        return Ok(());
    };
    let referenced = match directory {
        MediaDirectory::Avatars => is_avatar_url_referenced(pool, url)
            .await
            .map_err(|_| "db_check_avatar_failed".to_string())?,
        MediaDirectory::Markers => is_marker_image_referenced(pool, url)
            .await
            .map_err(|_| "db_check_marker_image_failed".to_string())?,
    };
    if referenced {
        return Ok(());
    }
    images
        .remove_file(directory, filename)
        .await
        .map_err(|error| format!("remove_file_failed:{error}"))
}

async fn process_avatar_prefix_deletion(
    pool: &sqlx::PgPool,
    images: &ImageStore,
    prefix: &str,
) -> Result<(), String> {
    let files = images
        .list_files_with_prefix(MediaDirectory::Avatars, prefix)
        .await
        .map_err(|error| format!("list_avatar_prefix_failed:{error}"))?;
    let mut first_error: Option<String> = None;
    for filename in files {
        let url = format!("/uploads/avatars/{filename}");
        match is_avatar_url_referenced(pool, &url).await {
            Ok(true) => continue,
            Ok(false) => {
                if let Err(error) = images.remove_file(MediaDirectory::Avatars, &filename).await
                    && first_error.is_none()
                {
                    first_error = Some(format!("remove_avatar_failed:{error}"));
                }
            }
            Err(_) => {
                if first_error.is_none() {
                    first_error = Some("db_check_avatar_failed".to_string());
                }
            }
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

/// 启动后台媒体清理巡检任务：启动后立即巡检一次，之后每 60 秒扫描到期队列，停机时优雅退出。
pub fn spawn_media_deletion_sweeper(
    pool: sqlx::PgPool,
    images: ImageStore,
    mut shutdown_rx: watch::Receiver<bool>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let _ = drain_pending_media_deletions(&pool, &images).await;
        let mut interval = tokio::time::interval(MEDIA_DELETION_SWEEP_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        interval.tick().await;
        loop {
            tokio::select! {
                _ = interval.tick() => {
                    let _ = drain_pending_media_deletions(&pool, &images).await;
                }
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        break;
                    }
                }
            }
        }
    })
}

/// 在事务内锁定用户行并读取是否已自主注销（防止管理员恢复已永久注销账号）。
pub async fn is_self_deleted_for_update(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    id: i32,
) -> Result<Option<bool>, sqlx::Error> {
    sqlx::query_scalar("SELECT self_deleted FROM public.users WHERE id = $1 FOR UPDATE")
        .bind(id)
        .fetch_optional(&mut **tx)
        .await
}

/// 检查头像 URL 是否仍被任意用户引用。
pub async fn is_avatar_url_referenced(pool: &sqlx::PgPool, url: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM public.users WHERE avatar_url = $1)")
        .bind(url)
        .fetch_one(pool)
        .await
}

/// 检查点位图片 URL 是否仍被任意公开/现存点位、相册或图片提案引用。
pub async fn is_marker_image_referenced(
    pool: &sqlx::PgPool,
    url: &str,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        r#"
        SELECT EXISTS(SELECT 1 FROM public.map_markers WHERE mark_image = $1)
            OR EXISTS(SELECT 1 FROM public.marker_photos WHERE image_url = $1)
            OR EXISTS(SELECT 1 FROM public.marker_image_proposals WHERE image_url = $1)
        "#,
    )
    .bind(url)
    .fetch_one(pool)
    .await
}
