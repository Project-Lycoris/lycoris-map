//! AuthController 对应接口：登录、注册、me、资料、改密、退出。

use std::net::SocketAddr;

use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::Value;

use crate::app::AppState;
use crate::auth::CurrentUser;
use crate::dto::{
    ChangePasswordRequest, DeleteAccountRequest, LoginRequest, RegisterRequest,
    UpdateProfileRequest,
};
use crate::email_verification::{CodeError, Purpose, normalize_email};
use crate::error::ApiResponse;
use crate::password::{self, HashError};
use crate::ratelimit::RateLimitOutcome;
use crate::session::{NewSession, TransitionState};
use crate::users::{self, UserRow};
use crate::web::{self, JsonBody};
use uuid::Uuid;

/// 改密转换的 pending 有界期限（60 秒）；超时后按无 pending 处理。
const PASSWORD_CHANGE_PENDING_MS: i64 = 60_000;

/// 登录失败统一使用的通用凭据错误（不区分账号不存在/密码错误/重复账号）。
fn invalid_credentials() -> Response {
    web::api_error(
        StatusCode::UNAUTHORIZED,
        4001,
        "Invalid username or password",
    )
}

fn invalid_registration_password() -> Response {
    web::api_error(
        StatusCode::BAD_REQUEST,
        4007,
        format!(
            "Use at least {} characters and no more than {} UTF-8 bytes for your password.",
            password::MIN_REGISTRATION_PASSWORD_UTF16_UNITS,
            password::MAX_BCRYPT_BYTES
        ),
    )
}

/// 429 响应：`ApiResponse { code, message, data: {retryAfterSeconds} }` 并带 `Retry-After` 头。
///
/// 与 `routes/email.rs` 的验证码限流形状一致；注册沿用既有中文文案与 code 429，
/// 登录使用独立的 code 42933，避免影响既有客户端。
fn too_many_requests(code: i32, message: &str, retry_after_seconds: i64) -> Response {
    let retry_after_seconds = retry_after_seconds.max(1);
    let mut response = (
        StatusCode::TOO_MANY_REQUESTS,
        ApiResponse {
            code,
            message: message.to_string(),
            data: serde_json::json!({ "retryAfterSeconds": retry_after_seconds }),
        },
    )
        .into_response();
    if let Ok(value) = HeaderValue::from_str(&retry_after_seconds.to_string()) {
        response.headers_mut().insert(header::RETRY_AFTER, value);
    }
    response
}

/// POST /api/login
pub async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: ConnectInfo<SocketAddr>,
    JsonBody(request): JsonBody<LoginRequest>,
) -> Response {
    let (Some(identity), Some(password)) = (request.username, request.password) else {
        return invalid_credentials();
    };
    let identity = identity.trim().to_string();
    if identity.is_empty() {
        return invalid_credentials();
    }

    // 校验密码前原子预占一个名额（“IP+账号”与“IP”两个计数器）；任一已达上限直接 429，
    // 不再进入数据库查询与 bcrypt 比对。预占在同一个 Lua 内完成，并发突发无法越过上限。
    // Redis 故障 fail closed。
    let ip = super::client_ip(&state, Some(connect), &headers);
    match state.login_rate_limiter.acquire(ip, &identity).await {
        RateLimitOutcome::Allowed => {}
        RateLimitOutcome::Limited {
            retry_after_seconds,
        } => {
            return too_many_requests(
                42933,
                "Too many sign-in attempts. Try again later.",
                retry_after_seconds,
            );
        }
        RateLimitOutcome::Unavailable => return web::unavailable(),
    }

    let candidates = users::find_active_by_identity(&state.db, &identity).await;
    // 历史库可能重复；匹配到多个账号时按通用凭据失败处理，绝不选择首个账号。
    let user = match candidates {
        Ok(list) if list.len() == 1 => list.into_iter().next().expect("已确认长度为一"),
        Ok(_) => {
            // 不存在与“存在但密码错误”耗时一致，不暴露账号是否注册。
            state.passwords.equalize(&password).await;
            return invalid_credentials();
        }
        Err(_) => return web::unavailable(),
    };

    let stored = user.password.clone().unwrap_or_default();
    if !state.passwords.matches(&password, &stored).await {
        return invalid_credentials();
    }

    // 历史明文仅在存储值无编码前缀时才可能命中；成功后条件升级，避免覆盖并发重置。
    if !password::is_encoded(&stored) {
        let new_hash = match state.passwords.hash(password.clone()).await {
            Ok(hash) => hash,
            Err(HashError::TooLong) => return invalid_credentials(),
            Err(_) => return web::unavailable(),
        };
        match users::upgrade_legacy_password(
            &state.db,
            user.id,
            &stored,
            user.row_version,
            &new_hash,
        )
        .await
        {
            Ok(true) => {}
            // 并发重置/改密赢了：不基于旧明文授权。
            Ok(false) => return invalid_credentials(),
            Err(_) => return web::unavailable(),
        }
    }

    // 凭据正确：成功登录不消耗额度，归还本次预占（删除“IP+账号”计数并把 IP 计数减一）；
    // 归还失败只记录，不影响已通过的登录。
    state.login_rate_limiter.release(ip, &identity).await;

    let old_token = web::session_token(&headers, &state.config.session_cookie_name);
    let session = NewSession {
        user_id: user.id,
        session_version: user.session_version,
        role: user.role.clone(),
    };
    match state.session.create(&session, old_token.as_deref()).await {
        Ok(token) => {
            let response = web::api_ok(user_response_or_null(&user));
            web::set_cookie(response, &state.config, &token)
        }
        Err(_) => web::unavailable(),
    }
}

/// POST /api/register
pub async fn register(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: ConnectInfo<SocketAddr>,
    JsonBody(request): JsonBody<RegisterRequest>,
) -> Response {
    // 蜜罐字段非空即拒绝（在限流之前，与 Java 顺序一致）。
    if request
        .website
        .as_deref()
        .is_some_and(|website| !website.trim().is_empty())
    {
        return web::api_error(StatusCode::BAD_REQUEST, 4004, "注册请求无效");
    }

    let ip = super::client_ip(&state, Some(connect), &headers);
    match state.rate_limiter.try_acquire(ip).await {
        RateLimitOutcome::Allowed => {}
        RateLimitOutcome::Limited {
            retry_after_seconds,
        } => {
            // 保持原有 code 429 与中文文案；补上 Retry-After 与剩余秒数。
            return too_many_requests(429, "请求过于频繁，请稍后再试", retry_after_seconds);
        }
        RateLimitOutcome::Unavailable => return web::unavailable(),
    }

    // 自动分配的公开用户名不含邮箱、用户 ID 或其他个人信息。
    let username = match request.username.as_deref().map(str::trim) {
        Some(name) if !name.is_empty() => name.to_owned(),
        _ => format!("Lycoris_{}", &Uuid::new_v4().simple().to_string()[..12]),
    };
    let email = match normalize_email(&request.email.unwrap_or_default()) {
        Ok(email) => email,
        Err(error) => return super::email::code_error(error),
    };
    let password = request.password.unwrap_or_default();
    let nickname = match request.nickname {
        Some(raw) if !raw.trim().is_empty() => raw.trim().to_string(),
        _ => username.clone(),
    };

    // Sign-in accepts a username or an email. A new username shaped like an email
    // could shadow someone's address and make their email sign-in ambiguous forever.
    // Existing usernames containing `@` keep working.
    if username.contains('@') {
        return web::api_error(StatusCode::BAD_REQUEST, 4005, "Username cannot contain @.");
    }
    if username.contains('\0')
        || nickname.contains('\0')
        || !fits(&username, users::USERNAME_MAX)
        || !fits(&nickname, 255)
    {
        return web::api_error(
            StatusCode::BAD_REQUEST,
            400,
            "Invalid username or nickname.",
        );
    }
    if password::utf16_len(&password) < password::MIN_REGISTRATION_PASSWORD_UTF16_UNITS
        || !password::within_bcrypt_limit(&password)
    {
        return invalid_registration_password();
    }

    // 错码仍计入原有失败次数。先验证归属，再允许查询占用状态或执行哈希。
    let code = request.verification_code.as_deref().unwrap_or_default();
    if let Err(error) = state.email_codes.verify_registration(&email, code).await {
        return super::email::code_error(error);
    }

    // 哈希在持锁前完成，缩短 advisory lock 临界区。
    let password_hash = match state.passwords.hash(password).await {
        Ok(hash) => hash,
        Err(HashError::TooLong) => return invalid_registration_password(),
        Err(_) => return web::unavailable(),
    };

    let inserted =
        insert_registered_user(&state, &username, &nickname, &email, &password_hash, code).await;
    let user = match inserted {
        Ok(user) => user,
        Err(RegistrationError::UsernameTaken) => {
            return web::api_error(StatusCode::BAD_REQUEST, 4008, "Username is unavailable.");
        }
        Err(RegistrationError::EmailTaken) => {
            return web::api_error(StatusCode::BAD_REQUEST, 4002, "Email is unavailable.");
        }
        Err(RegistrationError::Verification(error)) => return super::email::code_error(error),
        Err(RegistrationError::Database) => return web::unavailable(),
    };

    // PG 已提交后再创建会话；会话创建失败不能谎称回滚，返回明确的“账号已创建”。
    let session = NewSession {
        user_id: user.id,
        session_version: user.session_version,
        role: user.role.clone(),
    };
    // 注册等同登录：携带请求中的旧标识，原子替换，避免注册前的旧会话继续存活。
    let old_token = web::session_token(&headers, &state.config.session_cookie_name);
    match state.session.create(&session, old_token.as_deref()).await {
        Ok(token) => {
            let response = web::api_ok(user_response_or_null(&user));
            web::set_cookie(response, &state.config, &token)
        }
        Err(_) => web::api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            50323,
            "账号已创建，请稍后登录",
        ),
    }
}

enum RegistrationError {
    UsernameTaken,
    EmailTaken,
    Verification(CodeError),
    Database,
}

impl From<sqlx::Error> for RegistrationError {
    fn from(_: sqlx::Error) -> Self {
        Self::Database
    }
}

/// 保持原有 advisory lock，避免两个注册请求同时占用同一个名字。
///
/// 登录标识在用户名和邮箱两个命名空间里匹配，所以两边交叉查重：新用户名不能等于
/// 已有邮箱，新邮箱也不能等于已有（历史上允许含 `@` 的）用户名。
async fn insert_registered_user(
    state: &AppState,
    username: &str,
    nickname: &str,
    email: &str,
    password_hash: &str,
    code: &str,
) -> Result<UserRow, RegistrationError> {
    let mut tx = state.db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(users::REGISTER_ADVISORY_LOCK_KEY)
        .execute(&mut *tx)
        .await?;

    let email_taken = users::email_exists_any(&mut *tx, email).await?
        || users::email_matches_any_username(&mut *tx, email).await?;
    if !email_taken
        && (users::username_exists_any(&mut *tx, username).await?
            || users::username_matches_any_email(&mut *tx, username).await?)
    {
        // 等待锁期间原码可能已被消费。只在当前仍持有有效码时披露重名。
        state
            .email_codes
            .verify_registration(email, code)
            .await
            .map_err(RegistrationError::Verification)?;
        return Err(RegistrationError::UsernameTaken);
    }

    // 从预检到取得事务锁期间，验证码可能已过期、被替换或被并发请求使用。
    // 必须重新原子核验并消费，才能插入或返回邮箱占用结果。
    state
        .email_codes
        .consume(email, Purpose::Register, "register", code)
        .await
        .map_err(RegistrationError::Verification)?;
    if email_taken {
        return Err(RegistrationError::EmailTaken);
    }

    let user = users::insert_user(&mut *tx, username, nickname, email, password_hash).await?;
    sqlx::query("UPDATE users SET email_verified_at = now() WHERE id = $1")
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(user)
}

/// GET /api/me
pub async fn me(user: CurrentUser) -> Response {
    web::api_ok(user_response_or_null(&user.0.user))
}

/// PATCH /api/me
pub async fn update_me(
    State(state): State<AppState>,
    user: CurrentUser,
    JsonBody(request): JsonBody<UpdateProfileRequest>,
) -> Response {
    let current = &user.0.user;
    let nickname = match request.nickname {
        Some(raw) => {
            let trimmed = raw.trim();
            Some(if trimmed.is_empty() {
                current.username_or_empty().to_string()
            } else {
                trimmed.to_string()
            })
        }
        None => current.nickname.clone(),
    };
    let pronouns = normalize_optional(request.pronouns, current.pronouns.clone());
    let signature = normalize_optional(request.signature, current.signature.clone());

    if nickname
        .as_deref()
        .is_some_and(|value| value.contains('\0'))
        || pronouns
            .as_deref()
            .is_some_and(|value| value.contains('\0'))
        || signature
            .as_deref()
            .is_some_and(|value| value.contains('\0'))
    {
        return web::api_error(StatusCode::BAD_REQUEST, 400, "资料字段包含非法字符");
    }
    if nickname.as_deref().is_some_and(|value| !fits(value, 255))
        || pronouns.as_deref().is_some_and(|value| !fits(value, 64))
        || signature.as_deref().is_some_and(|value| !fits(value, 200))
    {
        return web::api_error(StatusCode::BAD_REQUEST, 400, "资料字段过长");
    }

    match users::update_profile(
        &state.db,
        current.id,
        current.row_version,
        nickname.as_deref(),
        pronouns.as_deref(),
        signature.as_deref(),
    )
    .await
    {
        Ok(Some(updated)) => web::api_ok(user_response_or_null(&updated)),
        Ok(None) => optimistic_conflict(),
        Err(_) => web::unavailable(),
    }
}

/// POST /api/me/password
pub async fn change_password(
    State(state): State<AppState>,
    user: CurrentUser,
    JsonBody(request): JsonBody<ChangePasswordRequest>,
) -> Response {
    let (Some(old_password), Some(new_password)) = (request.old_password, request.new_password)
    else {
        return web::api_error(StatusCode::BAD_REQUEST, 400, "缺少参数");
    };
    if password::utf16_len(&new_password) < password::MIN_PASSWORD_UTF16_UNITS {
        return web::api_error(StatusCode::BAD_REQUEST, 400, "原密码错误或新密码不合法");
    }

    let current = &user.0.user;
    // Count every attempt before BCrypt: a session (or a stolen Cookie) must not be
    // able to guess the current password without limit or queue all hashing work.
    match state
        .password_change_rate_limiter
        .try_acquire_subject(&current.public_id.to_string())
        .await
    {
        RateLimitOutcome::Allowed => {}
        RateLimitOutcome::Limited {
            retry_after_seconds,
        } => {
            return too_many_requests(
                42934,
                "Too many password change attempts. Try again later.",
                retry_after_seconds,
            );
        }
        RateLimitOutcome::Unavailable => return web::unavailable(),
    }
    let stored = current.password.clone().unwrap_or_default();
    if !state.passwords.matches(&old_password, &stored).await {
        return web::api_error(StatusCode::BAD_REQUEST, 400, "原密码错误或新密码不合法");
    }
    let new_hash = match state.passwords.hash(new_password).await {
        Ok(hash) => hash,
        Err(HashError::TooLong) => {
            return web::api_error(StatusCode::BAD_REQUEST, 400, "原密码错误或新密码不合法");
        }
        Err(_) => return web::unavailable(),
    };

    // 写 PG 之前先建立短期 Redis 转换标记：Redis 不可用则不写 PG；
    // 已有进行中的转换返回 409，避免并发改密互相覆盖。
    let nonce = Uuid::new_v4().simple().to_string();
    let now = chrono::Utc::now().timestamp_millis();
    let pending_until = now.saturating_add(PASSWORD_CHANGE_PENDING_MS);
    match state
        .session
        .begin_password_change(&user.0.token, &user.0.session, &nonce, pending_until, now)
        .await
    {
        Ok(TransitionState::Marked) => {}
        Ok(TransitionState::AlreadyPending) => {
            return web::api_error(StatusCode::CONFLICT, 409, "密码修改正在进行，请稍后重试");
        }
        // 并发退出已删除会话：不写 PG。
        Ok(TransitionState::MissingOrMismatch) => return web::security_entry(),
        Err(_) => return web::unavailable(),
    }

    let updated = users::change_password(
        &state.db,
        current.id,
        &stored,
        current.row_version,
        current.session_version,
        &new_hash,
    )
    .await;
    match updated {
        Ok(Some(version)) => {
            // PG 已提交：以 nonce 原子推进版本、清 secondAt 与 pending。
            let new_session_version = version.session_version;
            match state
                .session
                .complete_password_change(
                    &user.0.token,
                    &user.0.session,
                    &nonce,
                    new_session_version,
                )
                .await
            {
                Ok(true) => web::api_ok(Value::Null),
                // 退出赢了或 Redis 故障：PG 已提交，不能假称回滚；清 Cookie 并提示重新登录。
                Ok(false) | Err(_) => {
                    tracing::warn!(
                        target: "lycoris_backend::auth",
                        "改密已提交但当前会话推进失败，用户需重新登录"
                    );
                    let response = web::api_ok(Value::Null);
                    web::clear_cookie(response, &state.config)
                }
            }
        }
        Ok(None) => {
            // PG 明确版本冲突：按 nonce 清除 pending，用户可稍后重试。
            let _ = state
                .session
                .cancel_password_change(&user.0.token, &user.0.session, &nonce)
                .await;
            optimistic_conflict()
        }
        // 结果不确定：保留 pending 由其自行过期，绝不复活会话。
        Err(_) => web::unavailable(),
    }
}

/// POST /api/me/delete
///
/// 用户自主永久注销账号（符合 App Store 5.1.1(v) / Google Play 数据删除规范）：
/// - 管理员账号禁止自主注销（403 / code 4031）；
/// - 需校验当前密码并受按账号限流保护（429 / code 42935）；
/// - 原子清除个人资料、凭据、收藏、未完成上传、私有/未通过点位与待审核提案，
///   保留已公开审核通过的社区点位并匿名化署名，立即释放原用户名与邮箱，
///   推进 `session_version` 使全端会话立即失效并清除当前 Cookie。
pub async fn delete_account(
    State(state): State<AppState>,
    user: CurrentUser,
    JsonBody(request): JsonBody<DeleteAccountRequest>,
) -> Response {
    let current = &user.0.user;
    if current.is_admin() {
        return web::api_error(StatusCode::FORBIDDEN, 4031, "管理员账号无法自主注销");
    }
    let Some(password) = request.password.filter(|value| !value.is_empty()) else {
        return web::api_error(StatusCode::BAD_REQUEST, 400, "请输入当前密码");
    };

    match state
        .account_delete_rate_limiter
        .try_acquire_subject(&current.public_id.to_string())
        .await
    {
        RateLimitOutcome::Allowed => {}
        RateLimitOutcome::Limited {
            retry_after_seconds,
        } => {
            return too_many_requests(
                42935,
                "Too many account deletion attempts. Try again later.",
                retry_after_seconds,
            );
        }
        RateLimitOutcome::Unavailable => return web::unavailable(),
    }

    let stored = current.password.clone().unwrap_or_default();
    if stored.is_empty() || !state.passwords.matches(&password, &stored).await {
        return web::api_error(StatusCode::BAD_REQUEST, 4006, "当前密码错误");
    }

    let outcome = match users::self_delete_account(
        &state.db,
        current.id,
        current.public_id,
        &stored,
        current.row_version,
        current.session_version,
    )
    .await
    {
        Ok(Some(outcome)) => outcome,
        Ok(None) => return optimistic_conflict(),
        Err(_) => return web::unavailable(),
    };

    // 数据库已提交：立即失效点位缓存与当前 Redis 会话，随后立刻返回响应，
    // 避免大量照片磁盘清理阻塞客户端超时（iOS 20s / Android 35s）；
    // 待删媒体已在同事务写入 `pending_media_deletions`，由异步任务与后台巡检可靠排空。
    if outcome.markers_mutated {
        state.markers_write.invalidate_cache().await;
    }
    if state.session.delete(&user.0.token).await.is_err() {
        tracing::warn!(
            target: "lycoris_backend::auth",
            "账号已永久注销但删除当前 Redis 会话失败，已由 session_version 兜底失效"
        );
    }
    if outcome.queued_media_deletions > 0 {
        let db = state.db.clone();
        let images = state.images.clone();
        tokio::spawn(async move {
            let _ = users::drain_pending_media_deletions(&db, &images).await;
        });
    }

    let response = web::api_ok(Value::Null);
    web::clear_cookie(response, &state.config)
}

/// POST /api/logout
pub async fn logout(State(state): State<AppState>, user: CurrentUser) -> Response {
    // Redis 删除失败不能声称退出成功：logout 不改 PG.sessionVersion，旧 token 仍可用。
    match state.session.delete(&user.0.token).await {
        Ok(()) => {
            let response = web::api_ok(Value::Null);
            web::clear_cookie(response, &state.config)
        }
        Err(_) => web::unavailable(),
    }
}

fn optimistic_conflict() -> Response {
    web::api_error(StatusCode::CONFLICT, 409, "数据已更新，请刷新后重试")
}

/// `nickname` 之外的可选字段：`null` 保持原值，非空 trim 后写入，空白置 `null`。
fn normalize_optional(incoming: Option<String>, existing: Option<String>) -> Option<String> {
    match incoming {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        None => existing,
    }
}

fn fits(value: &str, max_chars: usize) -> bool {
    value.chars().count() <= max_chars
}

fn user_response_or_null(user: &UserRow) -> Value {
    crate::dto::user_response(user)
}
