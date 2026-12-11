//! 点位举报与管理后台举报审核 HTTP 接口。
//!
//! - `POST /api/markers/{id}/reports`：登录用户提交点位举报（按账号限流 + 防重）；
//! - `GET /api/admin/reports`：管理员分页查询举报队列；
//! - `POST /api/admin/reports/{id}/dismiss`：管理员驳回举报；
//! - `POST /api/admin/reports/{id}/resolve`：管理员结案举报（可选同时下架关联点位）。

use axum::extract::{FromRequest, Path, Query, Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::Response;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::json;

use crate::app::AppState;
use crate::auth::{AdminUser, CurrentUser};
use crate::ratelimit::RateLimitOutcome;
use crate::reports::{self, PrecheckStatus, ReportError};
use crate::web::{self, JsonBody};

/// 允许空体或 JSON 请求体（与 `write_http::OptionalJson` 一致）。
pub struct OptionalJson<T>(pub Option<T>);

impl<S, T> FromRequest<S> for OptionalJson<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = Response;

    async fn from_request(req: Request, _state: &S) -> Result<Self, Self::Rejection> {
        let bytes = match axum::body::to_bytes(req.into_body(), 64 * 1024).await {
            Ok(bytes) => bytes,
            Err(error) if web::is_length_limit_error(&error) => {
                return Err(crate::multipart::payload_too_large_response());
            }
            Err(_) => return Err(web::text(StatusCode::BAD_REQUEST, "请求体读取失败")),
        };
        if bytes.iter().all(u8::is_ascii_whitespace) {
            return Ok(Self(None));
        }
        serde_json::from_slice(&bytes)
            .map(|value| Self(Some(value)))
            .map_err(|_| web::text(StatusCode::BAD_REQUEST, "请求参数不合法"))
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateReportRequest {
    pub reason: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminReportsQuery {
    pub status: Option<String>,
    pub page: Option<i64>,
    pub size: Option<i64>,
    pub q: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DismissReportRequest {
    pub note: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveReportRequest {
    pub note: Option<String>,
    #[serde(default)]
    pub deactivate_marker: bool,
}

/// POST /api/markers/{id}/reports
pub async fn create_report(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(marker_id): Path<i64>,
    JsonBody(request): JsonBody<CreateReportRequest>,
) -> Response {
    let (reason, detail) = match reports::validate_report_input(
        request.reason.as_deref(),
        request.detail.as_deref(),
    ) {
        Ok(parsed) => parsed,
        Err(message) => return web::api_error(StatusCode::BAD_REQUEST, 400, message),
    };

    let current = &user.0.user;
    let public_id = current.public_id.to_string();

    // 预检可见性与重复举报，避免无效或重复点击白白消耗限流配额。
    match reports::precheck_reportable(&state.db, marker_id, &public_id).await {
        Ok(PrecheckStatus::Allowed) => {}
        Ok(PrecheckStatus::NotFound) => {
            return web::api_error(StatusCode::NOT_FOUND, 404, "点位不存在");
        }
        Ok(PrecheckStatus::DuplicateOpen) => {
            return web::api_error(
                StatusCode::CONFLICT,
                4091,
                "您已举报过该点位，管理员正在处理中",
            );
        }
        Err(_) => return web::unavailable(),
    }

    match state
        .marker_report_rate_limiter
        .try_acquire_subject(&public_id)
        .await
    {
        RateLimitOutcome::Allowed => {}
        RateLimitOutcome::Limited {
            retry_after_seconds,
        } => {
            return too_many_reports(retry_after_seconds);
        }
        RateLimitOutcome::Unavailable => return web::unavailable(),
    }

    match reports::create_report(
        &state.db,
        current.id,
        &public_id,
        current.username_or_empty(),
        marker_id,
        reason,
        detail.as_deref(),
    )
    .await
    {
        Ok(created) => web::api_ok(web::to_json(&created)),
        Err(ReportError::Unauthorized) => {
            state
                .marker_report_rate_limiter
                .release_subject(&public_id)
                .await;
            web::api_error(StatusCode::UNAUTHORIZED, 401, "请先登录")
        }
        Err(ReportError::Forbidden) => {
            state
                .marker_report_rate_limiter
                .release_subject(&public_id)
                .await;
            web::api_error(StatusCode::FORBIDDEN, 403, "无权执行此操作")
        }
        Err(ReportError::BadRequest(message)) => {
            state
                .marker_report_rate_limiter
                .release_subject(&public_id)
                .await;
            web::api_error(StatusCode::BAD_REQUEST, 400, message)
        }
        Err(ReportError::NotFound(message)) => {
            state
                .marker_report_rate_limiter
                .release_subject(&public_id)
                .await;
            web::api_error(StatusCode::NOT_FOUND, 404, message)
        }
        Err(ReportError::DuplicateOpen) => {
            state
                .marker_report_rate_limiter
                .release_subject(&public_id)
                .await;
            web::api_error(
                StatusCode::CONFLICT,
                4091,
                "您已举报过该点位，管理员正在处理中",
            )
        }
        Err(ReportError::AlreadyHandled) => {
            state
                .marker_report_rate_limiter
                .release_subject(&public_id)
                .await;
            web::api_error(StatusCode::CONFLICT, 409, "该举报已处理")
        }
        Err(ReportError::Database(_)) => web::unavailable(),
    }
}

/// GET /api/admin/reports
pub async fn list_reports(
    State(state): State<AppState>,
    _admin: AdminUser,
    Query(query): Query<AdminReportsQuery>,
) -> Response {
    let page = query.page.unwrap_or(0).max(0);
    let size = query.size.unwrap_or(20).clamp(1, 100);
    let q = query.q.unwrap_or_default();

    match reports::list_reports_for_admin(&state.db, query.status.as_deref(), &q, page, size).await
    {
        Ok(result) => web::json(StatusCode::OK, web::to_json(&result)),
        Err(ReportError::BadRequest(message)) => web::text(StatusCode::BAD_REQUEST, message),
        Err(_) => web::unavailable(),
    }
}

/// POST /api/admin/reports/{id}/dismiss
pub async fn dismiss_report(
    State(state): State<AppState>,
    admin: AdminUser,
    Path(id): Path<i64>,
    OptionalJson(body): OptionalJson<DismissReportRequest>,
) -> Response {
    if id <= 0 {
        return web::text(StatusCode::NOT_FOUND, "举报记录不存在");
    }
    let note = body.and_then(|req| req.note);
    let actor = &admin.0.user;
    match reports::dismiss_report(
        &state.db,
        id,
        actor.id,
        &actor.public_id.to_string(),
        actor.username_or_empty(),
        note.as_deref(),
    )
    .await
    {
        Ok(item) => web::json(StatusCode::OK, web::to_json(&item)),
        Err(ReportError::Unauthorized) => web::text(StatusCode::UNAUTHORIZED, "请先登录"),
        Err(ReportError::Forbidden) => web::text(StatusCode::FORBIDDEN, "需要管理员权限"),
        Err(ReportError::BadRequest(message)) => web::text(StatusCode::BAD_REQUEST, message),
        Err(ReportError::NotFound(message)) => web::text(StatusCode::NOT_FOUND, message),
        Err(ReportError::AlreadyHandled) => web::text(StatusCode::CONFLICT, "该举报已处理"),
        Err(_) => web::unavailable(),
    }
}

/// POST /api/admin/reports/{id}/resolve
pub async fn resolve_report(
    State(state): State<AppState>,
    admin: AdminUser,
    Path(id): Path<i64>,
    OptionalJson(body): OptionalJson<ResolveReportRequest>,
) -> Response {
    if id <= 0 {
        return web::text(StatusCode::NOT_FOUND, "举报记录不存在");
    }
    let req = body.unwrap_or_default();
    let actor = &admin.0.user;
    match reports::resolve_report(
        &state.db,
        id,
        actor.id,
        &actor.public_id.to_string(),
        actor.username_or_empty(),
        req.note.as_deref(),
        req.deactivate_marker,
    )
    .await
    {
        Ok(outcome) => {
            if outcome.marker_deactivated {
                state.markers_write.invalidate_cache().await;
            }
            web::json(StatusCode::OK, web::to_json(&outcome))
        }
        Err(ReportError::Unauthorized) => web::text(StatusCode::UNAUTHORIZED, "请先登录"),
        Err(ReportError::Forbidden) => web::text(StatusCode::FORBIDDEN, "需要管理员权限"),
        Err(ReportError::BadRequest(message)) => web::text(StatusCode::BAD_REQUEST, message),
        Err(ReportError::NotFound(message)) => web::text(StatusCode::NOT_FOUND, message),
        Err(ReportError::AlreadyHandled) => web::text(StatusCode::CONFLICT, "该举报已处理"),
        Err(_) => web::unavailable(),
    }
}

fn too_many_reports(retry_after_seconds: i64) -> Response {
    let seconds = retry_after_seconds.max(1);
    let mut response = web::json(
        StatusCode::TOO_MANY_REQUESTS,
        json!({
            "code": 42936,
            "message": "Too many reports submitted. Try again later.",
            "data": { "retryAfterSeconds": seconds },
        }),
    );
    if let Ok(value) = HeaderValue::from_str(&seconds.to_string()) {
        response.headers_mut().insert(header::RETRY_AFTER, value);
    }
    response
}
