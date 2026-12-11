//! 点位举报业务与数据访问。
//!
//! 规则：
//! - 仅登录用户可举报已公开、审核通过且未停用的点位；非公开/未审核/已停用点位统一按不存在处理（404），
//!   避免泄露私有点位存在性；
//! - 同一用户对同一活跃点位仅允许一条 `PENDING` 举报（局部唯一索引 `uq_marker_reports_open_reporter`
//!   兜底，并发冲突映射为 `409 / code 4091`）；
//! - 写事务首步锁定 `users` 行 `FOR SHARE` 与账号自主注销严格串行；
//! - 管理员处理举报时保持与其余审核路径一致的锁序（先 `marker_reports` `ORDER BY id FOR UPDATE`，
//!   再 `map_markers FOR UPDATE`），避免交叉死锁。

use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::{PgPool, Row};

use crate::modules::markers::moderation::{
    REVIEW_NOTE_MAX_CHARS, escape_like, normalize_review_note, record_event,
};
use crate::users;

/// 举报详情最大字符数（与 `VARCHAR(500)` 一致）。
pub const REPORT_DETAIL_MAX_CHARS: usize = 500;

/// 允许的举报原因白名单（与迁移 `0047_marker_reports.sql` CHECK 约束完全一致）。
pub const REPORT_REASONS: [&str; 6] = [
    "permanently_closed",
    "wrong_location",
    "inaccurate_info",
    "duplicate",
    "inappropriate",
    "other",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedReportDto {
    pub id: i64,
    pub marker_id: i64,
    pub reason: String,
    pub detail: Option<String>,
    pub status: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminReportItem {
    pub id: i64,
    pub marker_id: i64,
    pub marker_title: String,
    pub marker_category: String,
    pub marker_lat: f64,
    pub marker_lng: f64,
    pub marker_is_public: bool,
    pub marker_review_status: String,
    pub marker_deactivated: bool,
    pub reporter_public_id: Option<String>,
    pub reporter_username: String,
    pub reason: String,
    pub detail: Option<String>,
    pub status: String,
    pub review_note: Option<String>,
    pub reviewed_by: Option<String>,
    pub created_at: DateTime<Utc>,
    pub reviewed_at: Option<DateTime<Utc>>,
    pub open_report_count_for_marker: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminReportsPage {
    pub page: i64,
    pub size: i64,
    pub total_pages: i64,
    pub total_elements: i64,
    pub pending_count: i64,
    pub items: Vec<AdminReportItem>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveReportOutcome {
    pub report: AdminReportItem,
    pub resolved_count: i64,
    pub marker_deactivated: bool,
}

#[derive(Debug)]
pub enum ReportError {
    Unauthorized,
    Forbidden,
    BadRequest(&'static str),
    NotFound(&'static str),
    DuplicateOpen,
    AlreadyHandled,
    Database(sqlx::Error),
}

impl From<sqlx::Error> for ReportError {
    fn from(error: sqlx::Error) -> Self {
        Self::Database(error)
    }
}

/// 校验并归一举报原因与补充说明；`reason == "other"` 要求提供非空说明。
pub fn validate_report_input(
    raw_reason: Option<&str>,
    raw_detail: Option<&str>,
) -> Result<(&'static str, Option<String>), &'static str> {
    let trimmed_reason = raw_reason
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or("请选择举报原因")?;
    let reason = REPORT_REASONS
        .iter()
        .copied()
        .find(|allowed| *allowed == trimmed_reason)
        .ok_or("不支持的举报原因")?;

    let detail = match raw_detail {
        Some(raw) => {
            if raw.contains('\0') {
                return Err("补充说明包含非法字符");
            }
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                if trimmed.chars().count() > REPORT_DETAIL_MAX_CHARS {
                    return Err("补充说明不能超过 500 个字符");
                }
                Some(trimmed.to_string())
            }
        }
        None => None,
    };

    if reason == "other" && detail.is_none() {
        return Err("选择“其他问题”时请填写具体说明");
    }

    Ok((reason, detail))
}

/// 预检点位是否可被举报及该用户是否已有待处理举报（避免在限流前浪费配额或泄露私有数据）。
pub async fn precheck_reportable(
    pool: &PgPool,
    marker_id: i64,
    reporter_public_id: &str,
) -> Result<PrecheckStatus, sqlx::Error> {
    let public_active: Option<bool> = sqlx::query_scalar(
        "SELECT (is_public AND review_status = 'APPROVED' AND NOT deactivated) FROM public.map_markers WHERE id = $1",
    )
    .bind(marker_id)
    .fetch_optional(pool)
    .await?;
    if public_active != Some(true) {
        return Ok(PrecheckStatus::NotFound);
    }
    let already_open: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM public.marker_reports WHERE marker_id = $1 AND reporter_public_id = $2 AND status = 'PENDING')",
    )
    .bind(marker_id)
    .bind(reporter_public_id)
    .fetch_one(pool)
    .await?;
    if already_open {
        return Ok(PrecheckStatus::DuplicateOpen);
    }
    Ok(PrecheckStatus::Allowed)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrecheckStatus {
    Allowed,
    NotFound,
    DuplicateOpen,
}

/// 原子创建一条点位举报：
/// 1. 锁定 `users` 行 `FOR SHARE`（与账号自主注销严格串行，注销后立即返回 `Unauthorized`）；
/// 2. 锁定目标点位 `FOR SHARE` 并复核其仍为已公开审核通过且未停用；
/// 3. 插入 `marker_reports`，局部唯一索引冲突映射为 `DuplicateOpen`（409 / 4091）。
pub async fn create_report(
    pool: &PgPool,
    user_id: i32,
    reporter_public_id: &str,
    reporter_username: &str,
    marker_id: i64,
    reason: &str,
    detail: Option<&str>,
) -> Result<CreatedReportDto, ReportError> {
    let mut tx = pool.begin().await?;

    if !users::lock_active_user_for_write(&mut tx, user_id).await? {
        return Err(ReportError::Unauthorized);
    }

    let marker: Option<(String, bool, String, bool)> = sqlx::query_as(
        r#"
        SELECT title, is_public, review_status, deactivated
        FROM public.map_markers
        WHERE id = $1
        FOR SHARE
        "#,
    )
    .bind(marker_id)
    .fetch_optional(&mut *tx)
    .await?;

    let Some((marker_title, is_public, review_status, deactivated)) = marker else {
        return Err(ReportError::NotFound("点位不存在"));
    };
    if !is_public || !review_status.eq_ignore_ascii_case("APPROVED") || deactivated {
        return Err(ReportError::NotFound("点位不存在"));
    }

    let inserted = sqlx::query(
        r#"
        INSERT INTO public.marker_reports
            (marker_id, marker_title, reporter_public_id, reporter_username, reason, detail, status)
        VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')
        RETURNING id, marker_id, reason, detail, status, created_at
        "#,
    )
    .bind(marker_id)
    .bind(&marker_title)
    .bind(reporter_public_id)
    .bind(reporter_username)
    .bind(reason)
    .bind(detail)
    .fetch_one(&mut *tx)
    .await;

    let row = match inserted {
        Ok(row) => row,
        Err(error) => {
            if is_duplicate_open_report(&error) {
                return Err(ReportError::DuplicateOpen);
            }
            return Err(ReportError::Database(error));
        }
    };

    tx.commit().await?;

    Ok(CreatedReportDto {
        id: row.try_get("id")?,
        marker_id: row.try_get("marker_id")?,
        reason: row.try_get("reason")?,
        detail: row.try_get("detail")?,
        status: row.try_get("status")?,
        created_at: row.try_get("created_at")?,
    })
}

/// 管理员分页查询举报队列（在单个 `REPEATABLE READ READ ONLY` 快照内同时读取总数、待处理数与列表）。
pub async fn list_reports_for_admin(
    pool: &PgPool,
    status_filter: Option<&str>,
    q: &str,
    page: i64,
    size: i64,
) -> Result<AdminReportsPage, ReportError> {
    let status = match status_filter.map(|s| s.trim().to_ascii_uppercase()) {
        None => Some("PENDING".to_string()),
        Some(value) if value.is_empty() || value == "PENDING" => Some("PENDING".to_string()),
        Some(value) if value == "RESOLVED" => Some("RESOLVED".to_string()),
        Some(value) if value == "DISMISSED" => Some("DISMISSED".to_string()),
        Some(value) if value == "ALL" => None,
        Some(_) => return Err(ReportError::BadRequest("status 参数不合法")),
    };

    let trimmed = q.trim();
    let pattern = if trimmed.is_empty() {
        None
    } else {
        Some(format!("%{}%", escape_like(trimmed)))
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

    let pending_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM public.marker_reports WHERE status = 'PENDING'",
    )
    .fetch_one(&mut *tx)
    .await?;

    let total_elements: i64 = sqlx::query_scalar(
        r#"
        SELECT COUNT(*)::bigint
        FROM public.marker_reports r
        JOIN public.map_markers m ON m.id = r.marker_id
        WHERE ($1::text IS NULL OR r.status = $1)
          AND ($2::text IS NULL OR (
              m.title ILIKE $2 ESCAPE '\'
              OR r.marker_title ILIKE $2 ESCAPE '\'
              OR r.reporter_username ILIKE $2 ESCAPE '\'
              OR COALESCE(r.detail, '') ILIKE $2 ESCAPE '\'
              OR ($3::bigint IS NOT NULL AND (r.id = $3 OR r.marker_id = $3))
          ))
        "#,
    )
    .bind(status.as_deref())
    .bind(pattern.as_deref())
    .bind(numeric_id)
    .fetch_one(&mut *tx)
    .await?;

    let offset = page.saturating_mul(size);
    let rows = sqlx::query(
        r#"
        SELECT
            r.id,
            r.marker_id,
            COALESCE(NULLIF(btrim(m.title), ''), r.marker_title) AS marker_title,
            m.category AS marker_category,
            m.lat AS marker_lat,
            m.lng AS marker_lng,
            m.is_public AS marker_is_public,
            m.review_status AS marker_review_status,
            m.deactivated AS marker_deactivated,
            r.reporter_public_id,
            r.reporter_username,
            r.reason,
            r.detail,
            r.status,
            r.review_note,
            r.reviewed_by,
            r.created_at,
            r.reviewed_at,
            (
                SELECT COUNT(*)::bigint
                FROM public.marker_reports r2
                WHERE r2.marker_id = r.marker_id AND r2.status = 'PENDING'
            ) AS open_report_count_for_marker
        FROM public.marker_reports r
        JOIN public.map_markers m ON m.id = r.marker_id
        WHERE ($1::text IS NULL OR r.status = $1)
          AND ($2::text IS NULL OR (
              m.title ILIKE $2 ESCAPE '\'
              OR r.marker_title ILIKE $2 ESCAPE '\'
              OR r.reporter_username ILIKE $2 ESCAPE '\'
              OR COALESCE(r.detail, '') ILIKE $2 ESCAPE '\'
              OR ($3::bigint IS NOT NULL AND (r.id = $3 OR r.marker_id = $3))
          ))
        ORDER BY
            CASE WHEN r.status = 'PENDING' THEN 0 ELSE 1 END ASC,
            r.created_at DESC,
            r.id DESC
        LIMIT $4 OFFSET $5
        "#,
    )
    .bind(status.as_deref())
    .bind(pattern.as_deref())
    .bind(numeric_id)
    .bind(size)
    .bind(offset)
    .fetch_all(&mut *tx)
    .await?;

    tx.commit().await?;

    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        items.push(map_admin_report_row(&row)?);
    }
    let total_pages = if total_elements == 0 {
        0
    } else {
        (total_elements + size - 1) / size
    };

    Ok(AdminReportsPage {
        page,
        size,
        total_pages,
        total_elements,
        pending_count,
        items,
    })
}

/// 写事务首步锁定执行操作的管理员账号行 `FOR SHARE`，确认未注销且仍具 ADMIN 角色，
/// 防止已入站请求在账号停用/降权/脱敏之后仍写入旧管理员归属。
async fn lock_active_admin_for_write(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: i32,
) -> Result<(), ReportError> {
    let row: Option<(bool, String)> =
        sqlx::query_as("SELECT deleted, role FROM public.users WHERE id = $1 FOR SHARE")
            .bind(user_id)
            .fetch_optional(&mut **tx)
            .await?;
    let Some((deleted, role)) = row else {
        return Err(ReportError::Unauthorized);
    };
    if deleted {
        return Err(ReportError::Unauthorized);
    }
    if !role.eq_ignore_ascii_case("ADMIN") {
        return Err(ReportError::Forbidden);
    }
    Ok(())
}

/// 管理员驳回举报（维持原有点位不变），并写入 `moderation_events`。
pub async fn dismiss_report(
    pool: &PgPool,
    report_id: i64,
    actor_user_id: i32,
    actor_public_id: &str,
    actor_username: &str,
    raw_note: Option<&str>,
) -> Result<AdminReportItem, ReportError> {
    let note = normalize_review_note(raw_note).map_err(ReportError::BadRequest)?;
    if let Some(ref text) = note
        && text.contains('\0')
    {
        return Err(ReportError::BadRequest("备注包含非法字符"));
    }

    let mut tx = pool.begin().await?;
    lock_active_admin_for_write(&mut tx, actor_user_id).await?;

    let locked: Option<(i64, String)> = sqlx::query_as(
        "SELECT marker_id, status FROM public.marker_reports WHERE id = $1 FOR UPDATE",
    )
    .bind(report_id)
    .fetch_optional(&mut *tx)
    .await?;

    let Some((marker_id, status)) = locked else {
        return Err(ReportError::NotFound("举报记录不存在"));
    };
    if !status.eq_ignore_ascii_case("PENDING") {
        return Err(ReportError::AlreadyHandled);
    }

    sqlx::query(
        r#"
        UPDATE public.marker_reports
        SET status = 'DISMISSED',
            review_note = $2,
            reviewed_by = $3,
            reviewed_at = now()
        WHERE id = $1
        "#,
    )
    .bind(report_id)
    .bind(note.as_deref())
    .bind(actor_username)
    .execute(&mut *tx)
    .await?;

    record_event(
        &mut tx,
        actor_public_id,
        actor_username,
        "report_dismiss",
        "report",
        report_id,
        Some(marker_id),
        note.as_deref(),
    )
    .await?;

    let item = fetch_admin_report_in_tx(&mut tx, report_id).await?;
    tx.commit().await?;
    Ok(item)
}

/// 管理员结案举报：
/// - `deactivate_marker = false`：仅将该条举报标记为 `RESOLVED`（如管理员已编辑修复该点位）；
/// - `deactivate_marker = true`：严格按锁序先锁 `users FOR SHARE`，再锁该点位的全部待处理举报
///   （`ORDER BY id FOR UPDATE`），再锁 `map_markers FOR UPDATE`。若在两步锁之间有并发提交的
///   新举报刚刚落库，则回滚并重试（保持单调锁序且杜绝并发新举报在点位下架后残留为 `PENDING`）；
///   下架时同步推进 `last_deactivated_version = version + 1`（与 `set_deactivated.sql` 一致），
///   仅在实际执行了从启用到停用的状态切换时记录 `report_deactivate_marker` 审计事件。
pub async fn resolve_report(
    pool: &PgPool,
    report_id: i64,
    actor_user_id: i32,
    actor_public_id: &str,
    actor_username: &str,
    raw_note: Option<&str>,
    deactivate_marker: bool,
) -> Result<ResolveReportOutcome, ReportError> {
    let note = normalize_review_note(raw_note).map_err(ReportError::BadRequest)?;
    if let Some(ref text) = note {
        if text.contains('\0') {
            return Err(ReportError::BadRequest("备注包含非法字符"));
        }
        if text.chars().count() > REVIEW_NOTE_MAX_CHARS {
            return Err(ReportError::BadRequest("理由过长"));
        }
    }

    if deactivate_marker {
        const MAX_CONCURRENT_RETRY: usize = 5;
        for _ in 0..MAX_CONCURRENT_RETRY {
            let mut tx = pool.begin().await?;
            lock_active_admin_for_write(&mut tx, actor_user_id).await?;

            // 先无锁读出 marker_id，再用单条 `ORDER BY id ASC FOR UPDATE` 统一锁定本条与同点位全部 PENDING 举报，
            // 避免两位管理员同时对同一目标点位上的不同举报执行结案下架时发生交叉死锁。
            let target_marker_id: Option<i64> =
                sqlx::query_scalar("SELECT marker_id FROM public.marker_reports WHERE id = $1")
                    .bind(report_id)
                    .fetch_optional(&mut *tx)
                    .await?;
            let Some(marker_id) = target_marker_id else {
                return Err(ReportError::NotFound("举报记录不存在"));
            };

            let locked_rows: Vec<(i64, String)> = sqlx::query_as(
                r#"
                SELECT id, status
                FROM public.marker_reports
                WHERE id = $1 OR (marker_id = $2 AND status = 'PENDING')
                ORDER BY id ASC
                FOR UPDATE
                "#,
            )
            .bind(report_id)
            .bind(marker_id)
            .fetch_all(&mut *tx)
            .await?;

            let Some((_, status)) = locked_rows.iter().find(|(id, _)| *id == report_id) else {
                return Err(ReportError::NotFound("举报记录不存在"));
            };
            if !status.eq_ignore_ascii_case("PENDING") {
                return Err(ReportError::AlreadyHandled);
            }

            let sibling_ids: Vec<i64> = locked_rows
                .iter()
                .filter(|(_, status)| status.eq_ignore_ascii_case("PENDING"))
                .map(|(id, _)| *id)
                .collect();

            // 获取 map_markers 排他锁后，所有在途 create_report（持 FOR SHARE）必已提交或回滚，
            // 且后续 create_report 均需等待我们提交后重检 deactivated 状态。
            let marker_row: Option<bool> = sqlx::query_scalar(
                "SELECT deactivated FROM public.map_markers WHERE id = $1 FOR UPDATE",
            )
            .bind(marker_id)
            .fetch_optional(&mut *tx)
            .await?;
            let Some(already_deactivated) = marker_row else {
                return Err(ReportError::NotFound("关联点位不存在"));
            };

            // 若两步加锁之间恰好有新的 PENDING 举报提交入库，则回滚并按严格锁序重试，
            // 既不破坏 `marker_reports -> map_markers` 锁序，又保证不会有并发举报残留。
            let has_new_sibling: bool = sqlx::query_scalar(
                r#"
                SELECT EXISTS(
                    SELECT 1
                    FROM public.marker_reports
                    WHERE marker_id = $1
                      AND status = 'PENDING'
                      AND NOT (id = ANY($2))
                )
                "#,
            )
            .bind(marker_id)
            .bind(&sibling_ids)
            .fetch_one(&mut *tx)
            .await?;
            if has_new_sibling {
                tx.rollback().await?;
                continue;
            }

            let mut changed_marker = false;
            if !already_deactivated {
                let marker_update = sqlx::query(
                    r#"
                    UPDATE public.map_markers
                    SET last_deactivated_version = version + 1,
                        deactivated = true,
                        version = version + 1,
                        updated_at = now()
                    WHERE id = $1 AND deactivated = false
                    "#,
                )
                .bind(marker_id)
                .execute(&mut *tx)
                .await?;
                changed_marker = marker_update.rows_affected() > 0;
            }

            let updated = sqlx::query(
                r#"
                UPDATE public.marker_reports
                SET status = 'RESOLVED',
                    review_note = $2,
                    reviewed_by = $3,
                    reviewed_at = now()
                WHERE id = ANY($1) AND status = 'PENDING'
                "#,
            )
            .bind(&sibling_ids)
            .bind(note.as_deref())
            .bind(actor_username)
            .execute(&mut *tx)
            .await?;

            // 仅当本次操作真正把点位从未停用改为停用时记录 `report_deactivate_marker`，
            // 若点位此前已停用，则如实记为 `report_resolve`。
            let event_action = if changed_marker {
                "report_deactivate_marker"
            } else {
                "report_resolve"
            };
            record_event(
                &mut tx,
                actor_public_id,
                actor_username,
                event_action,
                "report",
                report_id,
                Some(marker_id),
                note.as_deref(),
            )
            .await?;

            let item = fetch_admin_report_in_tx(&mut tx, report_id).await?;
            tx.commit().await?;

            return Ok(ResolveReportOutcome {
                report: item,
                resolved_count: updated.rows_affected() as i64,
                marker_deactivated: changed_marker,
            });
        }
        return Err(ReportError::Database(sqlx::Error::WorkerCrashed));
    }

    let mut tx = pool.begin().await?;
    lock_active_admin_for_write(&mut tx, actor_user_id).await?;

    let target: Option<(i64, String)> = sqlx::query_as(
        "SELECT marker_id, status FROM public.marker_reports WHERE id = $1 FOR UPDATE",
    )
    .bind(report_id)
    .fetch_optional(&mut *tx)
    .await?;

    let Some((marker_id, status)) = target else {
        return Err(ReportError::NotFound("举报记录不存在"));
    };
    if !status.eq_ignore_ascii_case("PENDING") {
        return Err(ReportError::AlreadyHandled);
    }

    sqlx::query(
        r#"
        UPDATE public.marker_reports
        SET status = 'RESOLVED',
            review_note = $2,
            reviewed_by = $3,
            reviewed_at = now()
        WHERE id = $1
        "#,
    )
    .bind(report_id)
    .bind(note.as_deref())
    .bind(actor_username)
    .execute(&mut *tx)
    .await?;

    record_event(
        &mut tx,
        actor_public_id,
        actor_username,
        "report_resolve",
        "report",
        report_id,
        Some(marker_id),
        note.as_deref(),
    )
    .await?;

    let item = fetch_admin_report_in_tx(&mut tx, report_id).await?;
    tx.commit().await?;

    Ok(ResolveReportOutcome {
        report: item,
        resolved_count: 1,
        marker_deactivated: false,
    })
}

async fn fetch_admin_report_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    report_id: i64,
) -> Result<AdminReportItem, ReportError> {
    let row = sqlx::query(
        r#"
        SELECT
            r.id,
            r.marker_id,
            COALESCE(NULLIF(btrim(m.title), ''), r.marker_title) AS marker_title,
            m.category AS marker_category,
            m.lat AS marker_lat,
            m.lng AS marker_lng,
            m.is_public AS marker_is_public,
            m.review_status AS marker_review_status,
            m.deactivated AS marker_deactivated,
            r.reporter_public_id,
            r.reporter_username,
            r.reason,
            r.detail,
            r.status,
            r.review_note,
            r.reviewed_by,
            r.created_at,
            r.reviewed_at,
            (
                SELECT COUNT(*)::bigint
                FROM public.marker_reports r2
                WHERE r2.marker_id = r.marker_id AND r2.status = 'PENDING'
            ) AS open_report_count_for_marker
        FROM public.marker_reports r
        JOIN public.map_markers m ON m.id = r.marker_id
        WHERE r.id = $1
        "#,
    )
    .bind(report_id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(map_admin_report_row(&row)?)
}

fn map_admin_report_row(row: &sqlx::postgres::PgRow) -> Result<AdminReportItem, sqlx::Error> {
    Ok(AdminReportItem {
        id: row.try_get("id")?,
        marker_id: row.try_get("marker_id")?,
        marker_title: row.try_get("marker_title")?,
        marker_category: row.try_get("marker_category")?,
        marker_lat: row.try_get("marker_lat")?,
        marker_lng: row.try_get("marker_lng")?,
        marker_is_public: row.try_get("marker_is_public")?,
        marker_review_status: row.try_get("marker_review_status")?,
        marker_deactivated: row.try_get("marker_deactivated")?,
        reporter_public_id: row.try_get("reporter_public_id")?,
        reporter_username: row.try_get("reporter_username")?,
        reason: row.try_get("reason")?,
        detail: row.try_get("detail")?,
        status: row.try_get("status")?,
        review_note: row.try_get("review_note")?,
        reviewed_by: row.try_get("reviewed_by")?,
        created_at: row.try_get("created_at")?,
        reviewed_at: row.try_get("reviewed_at")?,
        open_report_count_for_marker: row.try_get("open_report_count_for_marker")?,
    })
}

fn is_duplicate_open_report(error: &sqlx::Error) -> bool {
    let Some(db) = error.as_database_error() else {
        return false;
    };
    db.code().as_deref() == Some("23505")
        && db.constraint() == Some("uq_marker_reports_open_reporter")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_allowed_reasons_and_requires_detail_for_other() {
        assert_eq!(
            validate_report_input(Some("permanently_closed"), None),
            Ok(("permanently_closed", None))
        );
        assert_eq!(
            validate_report_input(Some("wrong_location"), Some("  50m east  ")),
            Ok(("wrong_location", Some("50m east".to_string())))
        );
        assert!(validate_report_input(None, None).is_err());
        assert!(validate_report_input(Some("bogus"), None).is_err());
        assert!(validate_report_input(Some("other"), Some("   ")).is_err());
        assert_eq!(
            validate_report_input(Some("other"), Some("Door locked")),
            Ok(("other", Some("Door locked".to_string())))
        );
        let too_long = "a".repeat(REPORT_DETAIL_MAX_CHARS + 1);
        assert!(validate_report_input(Some("inaccurate_info"), Some(&too_long)).is_err());
        assert!(validate_report_input(Some("inaccurate_info"), Some("bad\0text")).is_err());
    }
}
