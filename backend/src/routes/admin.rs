//! AdminAuthController / AdminUserController 对应接口。
//!
//! Access requires the current database role ADMIN; mutations retain optimistic locking.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::Response;
use serde::Deserialize;
use serde_json::json;

use crate::analytics;
use crate::app::AppState;
use crate::auth::AdminUser;
use crate::dto::admin_user_item_with_self_deleted;
use crate::modules::markers::moderation::record_event;
use crate::users;
use crate::web;

/// Compatibility endpoint for cached clients. No passcode or extra session
/// state is required; the extractor still checks the current database role.
pub async fn verify(_admin: AdminUser) -> Response {
    web::empty(StatusCode::OK)
}

#[derive(Debug, Deserialize)]
pub struct AdminStatsQuery {
    pub days: Option<i64>,
}

/// GET /api/admin/stats?days=30
pub async fn stats(
    State(state): State<AppState>,
    _admin: AdminUser,
    Query(query): Query<AdminStatsQuery>,
) -> Response {
    let days = query.days.unwrap_or(30).clamp(7, 90);
    let pending = state.traffic.snapshot();
    match analytics::query_admin_stats(&state.db, days, &pending).await {
        Ok(payload) => web::json(StatusCode::OK, web::to_json(&payload)),
        Err(_) => web::unavailable(),
    }
}

#[derive(Debug, Deserialize)]
pub struct AdminUsersQuery {
    pub page: Option<i64>,
    pub size: Option<i64>,
    pub q: Option<String>,
}

/// GET /api/admin/users
pub async fn list_users(
    State(state): State<AppState>,
    _admin: AdminUser,
    Query(query): Query<AdminUsersQuery>,
) -> Response {
    let page = query.page.unwrap_or(0).max(0);
    let size = query.size.unwrap_or(10).clamp(1, 100);
    let q = query.q.unwrap_or_default().trim().to_string();

    match users::search_for_admin_snapshot(&state.db, &q, page, size).await {
        Ok((total, rows)) => {
            let total_pages = if total == 0 {
                0
            } else {
                (total + size - 1) / size
            };
            let items: Vec<serde_json::Value> = rows
                .iter()
                .map(|(row, self_deleted)| admin_user_item_with_self_deleted(row, *self_deleted))
                .collect();
            web::json(
                StatusCode::OK,
                json!({
                    "page": page,
                    "size": size,
                    "totalPages": total_pages,
                    "totalElements": total,
                    "items": items,
                }),
            )
        }
        Err(_) => web::unavailable(),
    }
}

/// POST /api/admin/users/{id}/reset-password
pub async fn reset_password(
    State(state): State<AppState>,
    admin: AdminUser,
    Path(id): Path<i32>,
) -> Response {
    // An unset deployment value must not silently reset accounts to a password
    // that is published in this repository.
    let Some(reset_password) = state.config.admin_default_user_password.clone() else {
        return web::text(StatusCode::SERVICE_UNAVAILABLE, "未配置重置密码，无法重置");
    };

    let user = match users::find_any_by_id(&state.db, id).await {
        Ok(Some(user)) => user,
        Ok(None) => return web::text(StatusCode::NOT_FOUND, "用户不存在"),
        Err(_) => return web::unavailable(),
    };
    if user.deleted {
        return web::text(StatusCode::BAD_REQUEST, "已删除用户不能重置密码");
    }

    let hash = match state.passwords.hash(reset_password).await {
        Ok(hash) => hash,
        Err(_) => return web::unavailable(),
    };

    let mut tx = match state.db.begin().await {
        Ok(tx) => tx,
        Err(_) => return web::unavailable(),
    };
    match users::reset_password(&mut *tx, id, user.row_version, &hash).await {
        Ok(Some(_)) => {
            let actor = &admin.0.user;
            if record_event(
                &mut tx,
                &actor.public_id.to_string(),
                actor.username_or_empty(),
                "user_reset_password",
                "user",
                i64::from(id),
                None,
                None,
            )
            .await
            .is_err()
                || tx.commit().await.is_err()
            {
                return web::unavailable();
            }
            web::json(
                StatusCode::OK,
                json!({ "message": "密码已重置为默认密码", "username": user.username }),
            )
        }
        Ok(None) => optimistic_conflict(),
        Err(_) => web::unavailable(),
    }
}

/// DELETE /api/admin/users/{id}
pub async fn delete_user(
    State(state): State<AppState>,
    admin: AdminUser,
    Path(id): Path<i32>,
) -> Response {
    if admin.0.user.id == id {
        return web::text(StatusCode::BAD_REQUEST, "不能删除当前登录管理员账号");
    }
    let user = match users::find_any_by_id(&state.db, id).await {
        Ok(Some(user)) => user,
        Ok(None) => return web::text(StatusCode::NOT_FOUND, "用户不存在"),
        Err(_) => return web::unavailable(),
    };
    if user.deleted {
        return web::text(StatusCode::NOT_FOUND, "用户不存在");
    }

    let mut tx = match state.db.begin().await {
        Ok(tx) => tx,
        Err(_) => return web::unavailable(),
    };
    match users::soft_delete(&mut *tx, id, user.row_version).await {
        Ok(true) => {
            let actor = &admin.0.user;
            if record_event(
                &mut tx,
                &actor.public_id.to_string(),
                actor.username_or_empty(),
                "user_disable",
                "user",
                i64::from(id),
                None,
                None,
            )
            .await
            .is_err()
                || tx.commit().await.is_err()
            {
                return web::unavailable();
            }
            web::json(StatusCode::OK, json!({ "message": "用户已删除" }))
        }
        Ok(false) => optimistic_conflict(),
        Err(_) => web::unavailable(),
    }
}

/// POST /api/admin/users/{id}/restore
pub async fn restore_user(
    State(state): State<AppState>,
    admin: AdminUser,
    Path(id): Path<i32>,
) -> Response {
    let user = match users::find_any_by_id(&state.db, id).await {
        Ok(Some(user)) => user,
        Ok(None) => return web::text(StatusCode::NOT_FOUND, "用户不存在"),
        Err(_) => return web::unavailable(),
    };
    if !user.deleted {
        return web::text(StatusCode::BAD_REQUEST, "该用户未被删除");
    }

    let mut tx = match state.db.begin().await {
        Ok(tx) => tx,
        Err(_) => return web::unavailable(),
    };
    match users::is_self_deleted_for_update(&mut tx, id).await {
        Ok(Some(true)) => {
            return web::text(StatusCode::BAD_REQUEST, "用户已自主注销账号，无法恢复");
        }
        Ok(Some(false)) => {}
        Ok(None) => return web::text(StatusCode::NOT_FOUND, "用户不存在"),
        Err(_) => return web::unavailable(),
    }
    match users::restore(&mut *tx, id, user.row_version).await {
        Ok(true) => {
            let actor = &admin.0.user;
            if record_event(
                &mut tx,
                &actor.public_id.to_string(),
                actor.username_or_empty(),
                "user_restore",
                "user",
                i64::from(id),
                None,
                None,
            )
            .await
            .is_err()
                || tx.commit().await.is_err()
            {
                return web::unavailable();
            }
            web::json(StatusCode::OK, json!({ "message": "用户已恢复" }))
        }
        Ok(false) => optimistic_conflict(),
        Err(_) => web::unavailable(),
    }
}

fn optimistic_conflict() -> Response {
    web::api_error(StatusCode::CONFLICT, 409, "数据已更新，请刷新后重试")
}
