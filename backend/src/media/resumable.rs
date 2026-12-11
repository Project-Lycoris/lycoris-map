//! Small-photo resume protocol. PostgreSQL commits each offset with its bytes;
//! completion commits exactly one proposal together with its durable receipt.
use crate::{
    app::AppState,
    auth::CurrentUser,
    media::{MAX_UPLOAD_BYTES, MediaDirectory, MediaError, MediaRepository},
    modules::markers::model::{Viewer, can_view},
    ratelimit::RateLimitOutcome,
};
use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Path, Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, Postgres, Transaction};
use uuid::Uuid;

const CHUNK: usize = 256 * 1024;
// Bound work that must finish even if the HTTP waiter is cancelled.
static COMPLETIONS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

#[derive(Debug)]
struct UploadError {
    status: StatusCode,
    message: &'static str,
    retry_after: Option<i64>,
}
impl UploadError {
    fn new(status: StatusCode, message: &'static str) -> Self {
        Self {
            status,
            message,
            retry_after: None,
        }
    }
    fn rate_limited(retry_after: i64) -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            message: "Too many photo upload requests; retry later",
            retry_after: Some(retry_after),
        }
    }
}
impl IntoResponse for UploadError {
    fn into_response(self) -> Response {
        let mut response = (self.status, self.message).into_response();
        if let Some(seconds) = self.retry_after
            && let Ok(value) = axum::http::HeaderValue::from_str(&seconds.to_string())
        {
            response.headers_mut().insert(header::RETRY_AFTER, value);
        }
        response
    }
}
impl From<sqlx::Error> for UploadError {
    fn from(error: sqlx::Error) -> Self {
        tracing::warn!(code = ?error.as_database_error().and_then(|e| e.code()), "photo resume database operation failed");
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "Upload service temporarily unavailable",
        )
    }
}
impl From<MediaError> for UploadError {
    fn from(error: MediaError) -> Self {
        match error {
            MediaError::Busy => Self::new(StatusCode::SERVICE_UNAVAILABLE, "Image processing busy"),
            MediaError::Empty
            | MediaError::Dimensions
            | MediaError::UnsupportedFormat
            | MediaError::Decode => Self::new(
                StatusCode::BAD_REQUEST,
                "Invalid image: use JPEG, PNG, GIF or WebP within the image limits",
            ),
            MediaError::TooLarge => Self::new(StatusCode::PAYLOAD_TOO_LARGE, "Image exceeds 5 MiB"),
            _ => Self::new(StatusCode::INTERNAL_SERVER_ERROR, "Could not save image"),
        }
    }
}
type Result<T> = std::result::Result<T, UploadError>;

#[derive(sqlx::FromRow)]
struct Upload {
    upload_id: Uuid,
    marker_id: i64,
    total_bytes: i32,
    sha256: String,
    received_bytes: i32,
    status: String,
    expires_at: DateTime<Utc>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    upload_id: String,
    marker_id: i64,
    total_bytes: i32,
    received_bytes: i32,
    chunk_size: usize,
    status: String,
}
impl Upload {
    fn receipt(&self) -> Json<Receipt> {
        Json(Receipt {
            upload_id: self.upload_id.to_string(),
            marker_id: self.marker_id,
            total_bytes: self.total_bytes,
            received_bytes: self.received_bytes,
            chunk_size: CHUNK,
            status: self.status.clone(),
        })
    }
    fn active(&self) -> Result<()> {
        if self.status == "EXPIRED" || (self.status != "COMPLETED" && self.expires_at <= Utc::now())
        {
            return Err(UploadError::new(
                StatusCode::GONE,
                "Upload expired; select the photo again",
            ));
        }
        Ok(())
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Start {
    client_request_id: String,
    total_bytes: i32,
    sha256: String,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/markers/{id}/image-uploads", post(start))
        .route("/api/markers/{id}/image-uploads/{upload}", get(status))
        .route(
            "/api/markers/{id}/image-uploads/{upload}/chunks/{offset}",
            post(chunk),
        )
        .route(
            "/api/markers/{id}/image-uploads/{upload}/complete",
            post(complete),
        )
        .layer(axum::middleware::map_response(no_store))
}
async fn no_store(mut response: Response) -> Response {
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    response
}
fn parse_upload_id(value: &str) -> Result<Uuid> {
    Uuid::parse_str(value)
        .map_err(|_| UploadError::new(StatusCode::BAD_REQUEST, "Invalid upload ID"))
}
fn identity(user: &CurrentUser) -> Uuid {
    user.0.user.public_id
}
fn viewer<'a>(user: &'a CurrentUser, public_id: &'a str) -> Viewer<'a> {
    Viewer {
        public_id: Some(public_id),
        role: user.0.user.role.as_str(),
        deleted: user.0.user.deleted,
    }
}
async fn visible(state: &AppState, user: &CurrentUser, id: i64) -> Result<()> {
    let repo = MediaRepository::new(state.db.clone());
    let marker = repo
        .marker_by_id(id)
        .await?
        .ok_or_else(|| UploadError::new(StatusCode::NOT_FOUND, "Place not found"))?;
    if !can_view(&marker, Some(&viewer(user, &identity(user).to_string()))) {
        return Err(UploadError::new(StatusCode::NOT_FOUND, "Place not found"));
    }
    Ok(())
}
async fn read_upload(
    state: &AppState,
    user: &CurrentUser,
    id: i64,
    upload: Uuid,
) -> Result<Upload> {
    let row = sqlx::query_as::<_, Upload>("SELECT upload_id, marker_id, total_bytes, sha256, received_bytes, status, expires_at FROM marker_image_uploads WHERE upload_id=$1 AND owner_public_id=$2 AND marker_id=$3")
        .bind(upload)
        .bind(identity(user))
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| UploadError::new(StatusCode::NOT_FOUND, "Upload not found"))?;
    row.active()?;
    Ok(row)
}
async fn locked(
    conn: &mut PgConnection,
    user: &CurrentUser,
    id: i64,
    upload: Uuid,
) -> Result<Upload> {
    // Literal SQL with bound request values; chunk bytes are stored in marker_image_upload_chunks.
    let row = sqlx::query_as::<_, Upload>("SELECT upload_id, marker_id, total_bytes, sha256, received_bytes, status, expires_at FROM marker_image_uploads WHERE upload_id=$1 AND owner_public_id=$2 AND marker_id=$3 FOR UPDATE")
        .bind(upload).bind(identity(user)).bind(id).fetch_optional(conn).await?
        .ok_or_else(|| UploadError::new(StatusCode::NOT_FOUND, "Upload not found"))?;
    row.active()?;
    Ok(row)
}
async fn start(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<i64>,
    Json(input): Json<Start>,
) -> Result<Json<Receipt>> {
    visible(&state, &user, id).await?;
    let request_id = Uuid::parse_str(&input.client_request_id)
        .map_err(|_| UploadError::new(StatusCode::BAD_REQUEST, "Invalid upload request ID"))?;
    if input.total_bytes < 1
        || input.total_bytes as usize > MAX_UPLOAD_BYTES
        || input.sha256.len() != 64
        || !input
            .sha256
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(UploadError::new(
            StatusCode::BAD_REQUEST,
            "Invalid image size or SHA256",
        ));
    }
    if user.0.user.username_or_empty().chars().count() > crate::users::USERNAME_MAX {
        return Err(UploadError::new(
            StatusCode::BAD_REQUEST,
            "Username too long for image contributions",
        ));
    }
    // Check rate limit BEFORE opening a PG transaction or running any expiry cleanup,
    // and use atomic (owner, clientRequestId) dedup so concurrent retries consume at most 1 slot.
    // If an unlocked replay probe sees an expired receipt that concurrent pruning deletes before
    // SELECT ... FOR UPDATE, release the transaction and re-admit through the Redis limiter so no
    // new upload can ever bypass quota.
    let owner_uuid = identity(&user);
    let already_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM marker_image_uploads WHERE owner_public_id=$1 AND client_request_id=$2)",
    )
    .bind(owner_uuid)
    .bind(request_id)
    .fetch_one(&state.db)
    .await?;
    let mut quota_checked = user.0.is_admin();
    if !already_exists && !quota_checked {
        acquire_upload_start_quota(&state, owner_uuid, request_id).await?;
        quota_checked = true;
    }

    let row = loop {
        let mut tx = state.db.begin().await?;
        if !crate::users::lock_active_user_for_write(&mut tx, user.0.user.id).await? {
            return Err(UploadError::new(
                StatusCode::UNAUTHORIZED,
                "Account session is no longer active",
            ));
        }
        // Serialize per-account quota admission, including concurrent new UUIDs.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 5345))")
            .bind(owner_uuid.to_string())
            .execute(&mut *tx)
            .await?;
        let old = sqlx::query_as::<_, Upload>("SELECT upload_id, marker_id, total_bytes, sha256, received_bytes, status, expires_at FROM marker_image_uploads WHERE owner_public_id=$1 AND client_request_id=$2 FOR UPDATE")
            .bind(owner_uuid).bind(request_id).fetch_optional(&mut *tx).await?;
        if let Some(mut old) = old {
            if old.marker_id != id
                || old.total_bytes != input.total_bytes
                || old.sha256 != input.sha256
            {
                return Err(UploadError::new(
                    StatusCode::CONFLICT,
                    "Upload ID belongs to different content",
                ));
            }
            // Replaying a single expired upload reclaims its staged chunks/bytes immediately.
            if old.status == "UPLOADING" && old.expires_at <= Utc::now() {
                sqlx::query("DELETE FROM marker_image_upload_chunks WHERE upload_id=$1")
                    .bind(old.upload_id)
                    .execute(&mut *tx)
                    .await?;
                sqlx::query("UPDATE marker_image_uploads SET status='EXPIRED', staged_bytes=''::bytea WHERE upload_id=$1")
                    .bind(old.upload_id)
                    .execute(&mut *tx)
                    .await?;
                old.status = "EXPIRED".to_owned();
            }
            tx.commit().await?;
            old.active()?;
            return Ok(old.receipt());
        }
        if !quota_checked {
            // The receipt seen by the unlocked probe disappeared (e.g. pruned by concurrent cleanup).
            // Release the transaction and advisory lock before calling Redis, then re-enter under lock.
            drop(tx);
            acquire_upload_start_quota(&state, owner_uuid, request_id).await?;
            quota_checked = true;
            continue;
        }
        let (count, bytes): (i64, i64) = sqlx::query_as("SELECT count(*), COALESCE(sum(total_bytes),0)::bigint FROM marker_image_uploads WHERE owner_public_id=$1 AND status='UPLOADING' AND expires_at > now()")
            .bind(owner_uuid).fetch_one(&mut *tx).await?;
        if count >= 4 || bytes + i64::from(input.total_bytes) > 20 * 1024 * 1024 {
            return Err(UploadError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many unfinished photo uploads",
            ));
        }
        let row = sqlx::query_as::<_, Upload>("INSERT INTO marker_image_uploads (upload_id, owner_public_id, marker_id, client_request_id, total_bytes, sha256) VALUES ($1,$2,$3,$4,$5,$6) RETURNING upload_id, marker_id, total_bytes, sha256, received_bytes, status, expires_at")
            .bind(Uuid::new_v4()).bind(owner_uuid).bind(id).bind(request_id).bind(input.total_bytes).bind(input.sha256)
            .fetch_one(&mut *tx).await?;
        tx.commit().await?;
        break row;
    };

    // Run bounded opportunistic expiry & stale-receipt cleanup ONLY after a new upload actually commits,
    // so rejected requests (429/409) and replays never execute global cleanup writes.
    // Expire parents and delete their chunks in two separate statements within one transaction so the
    // DELETE takes a fresh Read Committed snapshot while still holding the parent row locks, catching
    // any chunk committed right before parent lock acquisition.
    let expire_result: std::result::Result<(), sqlx::Error> = async {
        let mut cleanup_tx = state.db.begin().await?;
        let expired_ids: Vec<Uuid> = sqlx::query_scalar(
            "WITH candidates AS MATERIALIZED (
                 SELECT upload_id
                 FROM marker_image_uploads
                 WHERE status='UPLOADING' AND expires_at <= now()
                 ORDER BY expires_at
                 LIMIT 32
                 FOR UPDATE SKIP LOCKED
             )
             UPDATE marker_image_uploads u
             SET status='EXPIRED', staged_bytes=''::bytea
             FROM candidates c
             WHERE u.upload_id = c.upload_id
               AND u.status = 'UPLOADING'
             RETURNING u.upload_id",
        )
        .fetch_all(&mut *cleanup_tx)
        .await?;
        if !expired_ids.is_empty() {
            sqlx::query("DELETE FROM marker_image_upload_chunks WHERE upload_id = ANY($1)")
                .bind(&expired_ids)
                .execute(&mut *cleanup_tx)
                .await?;
        }
        cleanup_tx.commit().await
    }
    .await;
    if let Err(error) = expire_result {
        tracing::warn!(code = ?error.as_database_error().and_then(|e| e.code()), "opportunistic upload expiry failed");
    }
    if let Err(error) = sqlx::query(
        "WITH candidates AS MATERIALIZED (
            SELECT upload_id
            FROM marker_image_uploads
            WHERE status='EXPIRED' AND expires_at <= now() - interval '30 days'
            ORDER BY expires_at
            LIMIT 32
            FOR UPDATE SKIP LOCKED
         )
         DELETE FROM marker_image_uploads u
         USING candidates c
         WHERE u.upload_id = c.upload_id
           AND u.status = 'EXPIRED'",
    )
    .execute(&state.db)
    .await
    {
        tracing::warn!(code = ?error.as_database_error().and_then(|e| e.code()), "opportunistic expired upload prune failed");
    }

    Ok(row.receipt())
}

async fn acquire_upload_start_quota(
    state: &AppState,
    owner_uuid: Uuid,
    request_id: Uuid,
) -> Result<()> {
    match state
        .marker_image_rate_limiter
        .try_acquire_subject_idempotent(&owner_uuid.to_string(), &request_id.to_string())
        .await
    {
        RateLimitOutcome::Allowed => Ok(()),
        RateLimitOutcome::Limited {
            retry_after_seconds,
        } => Err(UploadError::rate_limited(retry_after_seconds)),
        RateLimitOutcome::Unavailable => Err(UploadError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "Upload service temporarily unavailable",
        )),
    }
}

async fn status(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((id, upload)): Path<(i64, String)>,
) -> Result<Json<Receipt>> {
    visible(&state, &user, id).await?;
    let row = read_upload(&state, &user, id, parse_upload_id(&upload)?).await?;
    Ok(row.receipt())
}
async fn chunk(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((id, upload, offset)): Path<(i64, String, i32)>,
    req: Request,
) -> Result<Json<Receipt>> {
    visible(&state, &user, id).await?;
    if req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        != Some("application/octet-stream")
    {
        return Err(UploadError::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Use application/octet-stream",
        ));
    }
    let bytes = to_bytes(req.into_body(), CHUNK).await.map_err(|error| {
        if crate::web::is_length_limit_error(&error) {
            UploadError::new(StatusCode::PAYLOAD_TOO_LARGE, "Chunk exceeds 256 KiB")
        } else {
            UploadError::new(
                StatusCode::REQUEST_TIMEOUT,
                "Chunk transfer interrupted; resume from confirmed offset",
            )
        }
    })?;
    let mut tx = state.db.begin().await?;
    if !crate::users::lock_active_user_for_write(&mut tx, user.0.user.id).await? {
        return Err(UploadError::new(
            StatusCode::UNAUTHORIZED,
            "Account session is no longer active",
        ));
    }
    let upload = parse_upload_id(&upload)?;
    let mut row = locked(&mut tx, &user, id, upload).await?;
    if row.status == "COMPLETED" {
        return Ok(row.receipt());
    }
    if offset < 0
        || !(offset as usize).is_multiple_of(CHUNK)
        || bytes.is_empty()
        || offset > row.received_bytes
        || offset as i64 + bytes.len() as i64 > i64::from(row.total_bytes)
        || bytes.len() != CHUNK.min((row.total_bytes - offset).max(0) as usize)
    {
        return Err(UploadError::new(
            StatusCode::CONFLICT,
            "Chunk offset or length does not match upload",
        ));
    }
    let legacy_len: i32 = sqlx::query_scalar(
        "SELECT octet_length(staged_bytes) FROM marker_image_uploads WHERE upload_id=$1",
    )
    .bind(upload)
    .fetch_one(&mut *tx)
    .await?;

    if offset < row.received_bytes {
        let same: bool = if legacy_len > 0 {
            sqlx::query_scalar(
                "SELECT substring(staged_bytes FROM $2 + 1 FOR $3) = $4 FROM marker_image_uploads WHERE upload_id=$1",
            )
            .bind(upload)
            .bind(offset)
            .bind(bytes.len() as i32)
            .bind(bytes.as_ref())
            .fetch_one(&mut *tx)
            .await?
        } else {
            sqlx::query_scalar(
                "SELECT chunk_bytes = $3 FROM marker_image_upload_chunks WHERE upload_id=$1 AND chunk_offset=$2",
            )
            .bind(upload)
            .bind(offset)
            .bind(bytes.as_ref())
            .fetch_optional(&mut *tx)
            .await?
            .unwrap_or(false)
        };
        if !same {
            return Err(UploadError::new(
                StatusCode::CONFLICT,
                "Chunk content differs from confirmed bytes",
            ));
        }
    } else if legacy_len > 0
        || (!state.config.resumable_upload_chunks_enabled && row.received_bytes == 0)
    {
        // Keep pre-0014 in-flight uploads compatible, and support staged_bytes writes when
        // RESUMABLE_UPLOAD_CHUNKS_ENABLED=false during a multi-instance rolling cutover.
        sqlx::query("UPDATE marker_image_uploads SET staged_bytes=staged_bytes || $2::bytea, received_bytes=received_bytes+$3 WHERE upload_id=$1")
            .bind(upload)
            .bind(bytes.as_ref())
            .bind(bytes.len() as i32)
            .execute(&mut *tx)
            .await?;
        row.received_bytes += bytes.len() as i32;
    } else {
        sqlx::query("INSERT INTO marker_image_upload_chunks (upload_id, chunk_offset, chunk_bytes) VALUES ($1, $2, $3)")
            .bind(upload)
            .bind(offset)
            .bind(bytes.as_ref())
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "UPDATE marker_image_uploads SET received_bytes=received_bytes+$2 WHERE upload_id=$1",
        )
        .bind(upload)
        .bind(bytes.len() as i32)
        .execute(&mut *tx)
        .await?;
        row.received_bytes += bytes.len() as i32;
    }
    tx.commit().await?;
    Ok(row.receipt())
}
async fn complete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((id, upload)): Path<(i64, String)>,
) -> Result<Json<Receipt>> {
    let permit = COMPLETIONS
        .try_acquire()
        .map_err(|_| UploadError::new(StatusCode::SERVICE_UNAVAILABLE, "Image completion busy"))?;
    // Dropping the HTTP waiter must not abandon a file written by spawn_blocking.
    // This bounded worker finishes its transaction or known-failure cleanup.
    tokio::spawn(async move {
        let _permit = permit;
        complete_upload(state, user, id, upload).await
    })
    .await
    .map_err(|_| {
        UploadError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Image completion interrupted",
        )
    })?
}
async fn complete_upload(
    state: AppState,
    user: CurrentUser,
    id: i64,
    upload: String,
) -> Result<Json<Receipt>> {
    visible(&state, &user, id).await?;
    let mut tx: Transaction<'_, Postgres> = state.db.begin().await?;
    if !crate::users::lock_active_user_for_write(&mut tx, user.0.user.id).await? {
        return Err(UploadError::new(
            StatusCode::UNAUTHORIZED,
            "Account session is no longer active",
        ));
    }
    let upload = parse_upload_id(&upload)?;
    let mut row = locked(&mut tx, &user, id, upload).await?;
    if row.status == "COMPLETED" {
        return Ok(row.receipt());
    }
    if row.received_bytes != row.total_bytes {
        return Err(UploadError::new(
            StatusCode::CONFLICT,
            "Upload has missing bytes",
        ));
    }
    let legacy_bytes: Vec<u8> =
        sqlx::query_scalar("SELECT staged_bytes FROM marker_image_uploads WHERE upload_id=$1")
            .bind(upload)
            .fetch_one(&mut *tx)
            .await?;
    let bytes = if !legacy_bytes.is_empty() {
        legacy_bytes
    } else {
        let chunks: Vec<(i32, Vec<u8>)> = sqlx::query_as(
            "SELECT chunk_offset, chunk_bytes FROM marker_image_upload_chunks WHERE upload_id=$1 ORDER BY chunk_offset ASC",
        )
        .bind(upload)
        .fetch_all(&mut *tx)
        .await?;
        let mut assembled = Vec::with_capacity(row.total_bytes as usize);
        let mut expected_offset: i32 = 0;
        for (chunk_offset, chunk_bytes) in chunks {
            if chunk_offset != expected_offset {
                return Err(UploadError::new(
                    StatusCode::CONFLICT,
                    "Upload has missing bytes",
                ));
            }
            expected_offset = expected_offset.saturating_add(chunk_bytes.len() as i32);
            assembled.extend_from_slice(&chunk_bytes);
        }
        if assembled.len() != row.total_bytes as usize {
            return Err(UploadError::new(
                StatusCode::CONFLICT,
                "Upload has missing bytes",
            ));
        }
        assembled
    };
    if Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>()
        != row.sha256
    {
        return Err(UploadError::new(
            StatusCode::BAD_REQUEST,
            "Image checksum does not match",
        ));
    }
    // Keep the upload lock through decoding. ImageStore bounds concurrent decoders.
    // Never delete a stored file after an ambiguous commit; it may be referenced.
    let stored = state
        .images
        .save(
            MediaDirectory::Markers,
            &format!("proposal-marker-{id}"),
            bytes,
        )
        .await?;
    let prepared: Result<()> = async {
        let repo = MediaRepository::new(state.db.clone());
        let marker = repo
            .lock_marker_by_id(&mut tx, id)
            .await?
            .ok_or_else(|| UploadError::new(StatusCode::NOT_FOUND, "Place not found"))?;
        let owner = identity(&user).to_string();
        if !can_view(&marker, Some(&viewer(&user, &owner))) {
            return Err(UploadError::new(StatusCode::NOT_FOUND, "Place not found"));
        }
        let proposal_id = repo
            .insert_image_proposal(
                &mut tx,
                id,
                &marker.title,
                user.0.user.username_or_empty(),
                Some(&owner),
                &stored.url,
            )
            .await?;
        sqlx::query("DELETE FROM marker_image_upload_chunks WHERE upload_id=$1")
            .bind(upload)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE marker_image_uploads SET status='COMPLETED', proposal_id=$2, staged_bytes=''::bytea WHERE upload_id=$1")
            .bind(upload)
            .bind(proposal_id)
            .execute(&mut *tx)
            .await?;
        Ok(())
    }
    .await;
    if let Err(error) = prepared {
        // COMMIT has not been attempted: this new file cannot be referenced by a committed proposal.
        let _ = tx.rollback().await;
        if state.images.remove_new(&stored).await.is_err() {
            tracing::warn!("could not remove uncommitted resume image");
        }
        return Err(error);
    }
    tx.commit().await?;
    row.status = "COMPLETED".to_owned();
    Ok(row.receipt())
}
