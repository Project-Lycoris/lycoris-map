//! 后端业务逻辑与 PostgreSQL 专项加固集成测试（0014 迁移、PostGIS 视口/查重、搜索转义、
//! 审核状态机、坐标修正、分片续传与 UGC 限流）。

mod common;

use std::net::SocketAddr;

use axum::body::{Body, to_bytes};
use axum::extract::ConnectInfo;
use axum::http::{Method, Request, StatusCode, header};
use common::{TempDatabase, connect_redis, test_redis_url, unique_cache_namespace};
use image::{ExtendedColorType, ImageEncoder};
use lycoris_backend::app::{AppState, build_router};
use lycoris_backend::config::Config;
use lycoris_backend::modules::markers::cache::MarkerCache;
use lycoris_backend::modules::markers::write::MarkerWriteService;
use lycoris_backend::modules::markers::write_model::{Actor, MarkerUpdateRequest, WriteError};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use tempfile::TempDir;
use tower::ServiceExt;
use uuid::Uuid;

const ALLOWED_ORIGIN: &str = "https://app.lycoris.test";

struct TestEnv {
    _temp: TempDatabase,
    pool: PgPool,
    router: axum::Router,
    _upload: TempDir,
    cookie_name: String,
}

impl TestEnv {
    async fn new_with(mutate_config: impl FnOnce(&mut Config)) -> Self {
        let (temp, pool) = TempDatabase::create_migrated().await;
        let redis = connect_redis().await;
        let upload = TempDir::new().expect("创建临时上传目录失败");
        let suffix = Uuid::new_v4().simple().to_string();
        let mut config = Config::new(temp.url(), test_redis_url());
        config.upload_dir = upload.path().to_path_buf();
        config.marker_cache_namespace = unique_cache_namespace();
        config.session_namespace = format!("lycoris:test:session:{suffix}");
        config.rate_limit_namespace = format!("lycoris:test:rl:{suffix}");
        config.session_cookie_name = format!("LYC_H_{}", &suffix[..8]);
        config.cors_allowed_origins = vec![ALLOWED_ORIGIN.parse().unwrap()];
        config.write_allowed_origins = vec![ALLOWED_ORIGIN.parse().unwrap()];
        config.bcrypt_cost = 4;
        mutate_config(&mut config);
        let cookie_name = config.session_cookie_name.clone();
        let router = build_router(AppState::new(pool.clone(), redis, config).unwrap());
        Self {
            _temp: temp,
            pool,
            router,
            _upload: upload,
            cookie_name,
        }
    }

    async fn new() -> Self {
        Self::new_with(|_| {}).await
    }

    async fn create_logged_in_user(&self, username: &str, role: &str) -> (String, String) {
        let public_id = Uuid::new_v4();
        let password_hash = bcrypt::hash("SecretPass123!", 4).unwrap();
        sqlx::query(
            "INSERT INTO users (public_id, username, nickname, email, password, role, deleted, session_version, row_version)
             VALUES ($1, $2, $2, $3, $4, $5, false, 0, 0)",
        )
        .bind(public_id)
        .bind(username)
        .bind(format!("{username}@example.com"))
        .bind(password_hash)
        .bind(role)
        .execute(&self.pool)
        .await
        .unwrap();

        let (status, headers, _) = self
            .send_json(
                Method::POST,
                "/api/login",
                json!({ "username": username, "password": "SecretPass123!" }),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::OK, "登录失败: {username}");
        let prefix = format!("{}=", self.cookie_name);
        let token = headers
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .find_map(|raw| {
                raw.split(';')
                    .next()
                    .and_then(|pair| pair.strip_prefix(&prefix))
                    .map(str::to_string)
            })
            .expect("缺少会话 Cookie");
        (token, public_id.to_string())
    }

    async fn send_json(
        &self,
        method: Method,
        uri: &str,
        body: Value,
        cookie: Option<&str>,
    ) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
        let mut req = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ORIGIN, ALLOWED_ORIGIN);
        if let Some(token) = cookie {
            req = req.header(header::COOKIE, format!("{}={token}", self.cookie_name));
        }
        let mut built = req.body(Body::from(body.to_string())).unwrap();
        built
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 40000))));
        let response = self.router.clone().oneshot(built).await.unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, headers, bytes.to_vec())
    }

    async fn send_raw(
        &self,
        method: Method,
        uri: &str,
        content_type: Option<&str>,
        body: Vec<u8>,
        cookie: Option<&str>,
    ) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
        let mut req = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::ORIGIN, ALLOWED_ORIGIN);
        if let Some(ct) = content_type {
            req = req.header(header::CONTENT_TYPE, ct);
        }
        if let Some(token) = cookie {
            req = req.header(header::COOKIE, format!("{}={token}", self.cookie_name));
        }
        let response = self
            .router
            .clone()
            .oneshot(req.body(Body::from(body)).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, headers, bytes.to_vec())
    }
}

fn parse_json(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes).expect("响应不是合法 JSON")
}

fn make_large_png() -> Vec<u8> {
    let mut state = 42u32;
    let pixels: Vec<u8> = (0..400 * 400 * 4)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state as u8
        })
        .collect();
    let mut out = Vec::new();
    image::codecs::png::PngEncoder::new(&mut out)
        .write_image(&pixels, 400, 400, ExtendedColorType::Rgba8)
        .unwrap();
    assert!(out.len() > 262_144, "测试 PNG 需大于单分片 256 KiB");
    out
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[tokio::test]
async fn migration_0014_indexes_constraints_and_postgis_viewport_plan() {
    let (_temp, pool) = TempDatabase::create_migrated().await;

    // 确认核心索引与分片表已创建。
    for index in [
        "idx_map_markers_active_location_geom_gist",
        "idx_map_markers_active_location_geog_gist",
        "idx_map_markers_active_title_trgm",
        "idx_map_markers_pending_public",
        "idx_map_markers_user_public_id",
        "idx_map_markers_mark_image",
        "idx_marker_edit_proposals_pending",
        "idx_marker_image_proposals_pending",
        "idx_marker_image_proposals_image_url",
        "idx_marker_favorites_user_id",
        "idx_marker_favorites_marker_id",
        "idx_users_username",
        "idx_users_lower_username",
        "idx_users_lower_email",
    ] {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1)",
        )
        .bind(index)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(exists, "缺少预期索引 {index}");
    }

    // 插入公开点位并验证视口查询在禁用顺序扫描时命中 PostGIS 2D 几何 GiST 索引。
    sqlx::query(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2304, 121.4737, 'accessible_toilet', ARRAY['accessible_toilet'], '人民广场无障碍卫生间',
            true, true, 'APPROVED', 'tester', true, 0, now(), now())",
    )
    .execute(&pool)
    .await
    .unwrap();

    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL enable_seqscan = off")
        .execute(&mut *tx)
        .await
        .unwrap();
    let plan_rows: Vec<(String,)> = sqlx::query_as(
        "EXPLAIN SELECT id FROM map_markers m
         WHERE m.is_public = true
           AND m.review_status = 'APPROVED'
           AND m.deactivated = false
           AND m.location IS NOT NULL
           AND m.location::geometry && ST_MakeEnvelope(121.40, 31.20, 121.55, 31.30, 4326)
           AND m.lat BETWEEN 31.20 AND 31.30
           AND m.lng BETWEEN 121.40 AND 121.55",
    )
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    let plan = plan_rows
        .into_iter()
        .map(|(line,)| line)
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        plan.contains("idx_map_markers_active_location_geom_gist"),
        "视口查询应命中 PostGIS 几何 GiST 索引，实际计划:\n{plan}"
    );

    // 验证 NOT VALID CHECK 约束对新写入生效。
    let bad_status = sqlx::query(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2, 121.4, 'accessible_toilet', ARRAY['accessible_toilet'], 'bad',
            true, true, 'BOGUS', 'tester', true, 0, now(), now())",
    )
    .execute(&pool)
    .await;
    assert!(bad_status.is_err(), "非法 review_status 必须被 CHECK 拒绝");

    let bad_event = sqlx::query(
        "INSERT INTO moderation_events (actor_public_id, actor_username, action, target_kind, target_id)
         VALUES ('u1', 'admin', 'edit', 'bogus_kind', 1)",
    )
    .execute(&pool)
    .await;
    assert!(bad_event.is_err(), "非法 target_kind 必须被 CHECK 拒绝");

    pool.close().await;
}

#[tokio::test]
async fn search_matches_secondary_categories_and_hours_note_without_lat_substring_noise() {
    let env = TestEnv::new().await;
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, opening_hours_note,
            is_public, is_active, review_status, username, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2304, 121.4737, 'accessible_toilet', ARRAY['accessible_toilet', 'baby_room'],
            '静安寺便民服务点', '节假日需提前致电物业预约',
            true, true, 'APPROVED', 'tester', true, 0, now(), now())
         RETURNING id",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();

    // 次类别匹配
    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/search?q=baby_room",
            None,
            vec![],
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let hits = parse_json(&body);
    assert!(hits.as_array().unwrap().iter().any(|m| m["id"] == id));

    // 营业时间备注匹配
    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/search?q=%E7%89%A9%E4%B8%9A%E9%A2%84%E7%BA%A6",
            None,
            vec![],
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        parse_json(&body)
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["id"] == id)
    );

    // 单纯数字子串不得误匹配 lat::text / lng::text
    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/search?q=121.47",
            None,
            vec![],
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        parse_json(&body).as_array().unwrap().is_empty(),
        "单边坐标数字不得作为文本子串误命中"
    );

    // 完整坐标对仍通过 parse_lat_lng 精确容差命中
    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/search?q=31.2304%2C121.4737",
            None,
            vec![],
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        parse_json(&body)
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["id"] == id)
    );
}

#[tokio::test]
async fn nearby_duplicates_respects_visibility_categories_and_caller_pending() {
    let env = TestEnv::new().await;
    let (owner_cookie, owner_public_id) = env.create_logged_in_user("dup-owner", "USER").await;
    let (other_cookie, _) = env.create_logged_in_user("dup-other", "USER").await;

    let approved_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2304, 121.4737, 'accessible_toilet', ARRAY['accessible_toilet'], '公开已审点',
            true, true, 'APPROVED', 'dup-owner', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner_public_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();

    let own_pending_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2305, 121.4737, 'accessible_toilet', ARRAY['accessible_toilet'], '本人待审点',
            true, true, 'PENDING', 'dup-owner', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner_public_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();

    let _deactivated_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, deactivated, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2304, 121.4737, 'accessible_toilet', ARRAY['accessible_toilet'], '已停用点',
            true, true, 'APPROVED', true, 'dup-owner', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner_public_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();

    // 匿名与其他登录用户只能看到公开已审点，不得泄露他人 PENDING 或已停用点。
    for cookie in [None, Some(other_cookie.as_str())] {
        let (status, _, body) = env
            .send_raw(
                Method::GET,
                "/api/markers/nearby-duplicates?lat=31.2304&lng=121.4737&radius=50",
                None,
                vec![],
                cookie,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let ids: Vec<i64> = parse_json(&body)
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_i64().unwrap())
            .collect();
        assert_eq!(ids, vec![approved_id]);
    }

    // 提交人本人可同时看到公开已审与自己的 PENDING 点（按距离排序）。
    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/nearby-duplicates?lat=31.2304&lng=121.4737&radius=50&categories=accessible_toilet",
            None,
            vec![],
            Some(&owner_cookie),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let ids: Vec<i64> = parse_json(&body)
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_i64().unwrap())
        .collect();
    assert_eq!(ids, vec![approved_id, own_pending_id]);

    // 类别不重叠时不误报重复。
    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/nearby-duplicates?lat=31.2304&lng=121.4737&radius=50&categories=baby_room",
            None,
            vec![],
            Some(&owner_cookie),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(parse_json(&body).as_array().unwrap().is_empty());
}

#[tokio::test]
async fn state_machine_guards_private_queue_deactivated_and_coordinates() {
    let (_temp, pool) = TempDatabase::create_migrated().await;
    let redis = connect_redis().await;
    let write = MarkerWriteService::new(
        pool.clone(),
        MarkerCache::new(redis, true, unique_cache_namespace()),
    );
    let admin = Actor::new("admin-pub-1", "admin-user", true);
    let owner = Actor::new("owner-pub-1", "owner-user", false);

    // 1. 私有 PENDING 点位不得进入公开待审队列。
    let private_pending: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2, 121.4, 'accessible_toilet', ARRAY['accessible_toilet'], '私有待审',
            false, true, 'PENDING', 'owner-user', 'owner-pub-1', true, 0, now(), now())
         RETURNING id",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let public_pending: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2, 121.4, 'accessible_toilet', ARRAY['accessible_toilet'], '公开待审',
            true, true, 'PENDING', 'owner-user', 'owner-pub-1', true, 0, now(), now())
         RETURNING id",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let queue = write.pending_markers(&admin).await.unwrap();
    assert_eq!(queue.len(), 1);
    assert_eq!(queue[0].id, public_pending);
    assert_ne!(queue[0].id, private_pending);

    // 2. 管理员直接编辑 PENDING 点位不得静默自动发布，并应记录编辑人且支持坐标修正。
    let edited = write
        .admin_update_marker(
            &admin,
            "zh",
            public_pending,
            MarkerUpdateRequest {
                title: Some("修正错别字".to_string()),
                lat: Some(31.235),
                lng: Some(121.485),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        edited.review_status, "PENDING",
        "直编不得静默改状态为 APPROVED"
    );
    assert_eq!(edited.last_edited_by.as_deref(), Some("admin-user"));
    assert!((edited.lat - 31.235).abs() < 1e-9);
    assert!((edited.lng - 121.485).abs() < 1e-9);
    // 验证 PostGIS location 生成列已自动同步到新坐标。
    let wkt: String =
        sqlx::query_scalar("SELECT ST_AsText(location)::text FROM map_markers WHERE id = $1")
            .bind(public_pending)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(wkt, "POINT(121.485 31.235)");

    // 只传单边坐标 400；普通用户编辑提案传坐标 400。
    assert!(matches!(
        write
            .admin_update_marker(
                &admin,
                "zh",
                public_pending,
                MarkerUpdateRequest {
                    lat: Some(31.2),
                    lng: None,
                    ..Default::default()
                },
            )
            .await,
        Err(WriteError::BadRequest(_))
    ));
    assert!(matches!(
        write
            .create_edit_proposal(
                &owner,
                "zh",
                public_pending,
                MarkerUpdateRequest {
                    lat: Some(31.2),
                    lng: Some(121.4),
                    ..Default::default()
                },
            )
            .await,
        Err(WriteError::BadRequest(_))
    ));

    // 3. 审核通过后再重复直接通过返回 409 Conflict，不重复推进版本。
    let approved = write.approve_marker(&admin, public_pending).await.unwrap();
    assert_eq!(approved.review_status, "APPROVED");
    let v_after_approve = approved.version;
    assert!(matches!(
        write.approve_marker(&admin, public_pending).await,
        Err(WriteError::Conflict(_))
    ));
    let v_check: i64 = sqlx::query_scalar("SELECT version FROM map_markers WHERE id = $1")
        .bind(public_pending)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(v_check, v_after_approve);

    // 4. 停用后禁止审核与直编；重复停用幂等且不再推进版本。
    write
        .admin_delete_marker(&admin, public_pending)
        .await
        .unwrap();
    let v_deleted: i64 = sqlx::query_scalar("SELECT version FROM map_markers WHERE id = $1")
        .bind(public_pending)
        .fetch_one(&pool)
        .await
        .unwrap();
    write
        .admin_delete_marker(&admin, public_pending)
        .await
        .unwrap();
    let v_deleted_again: i64 = sqlx::query_scalar("SELECT version FROM map_markers WHERE id = $1")
        .bind(public_pending)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(v_deleted_again, v_deleted, "重复停用不得重复推进版本");

    assert!(matches!(
        write.approve_marker(&admin, public_pending).await,
        Err(WriteError::Conflict(_))
    ));
    assert!(matches!(
        write.reject_marker(&admin, public_pending).await,
        Err(WriteError::Conflict(_))
    ));
    assert!(matches!(
        write
            .admin_update_marker(
                &admin,
                "zh",
                public_pending,
                MarkerUpdateRequest {
                    title: Some("停用编辑".to_string()),
                    ..Default::default()
                },
            )
            .await,
        Err(WriteError::Conflict(_))
    ));

    pool.close().await;
}

#[tokio::test]
async fn resumable_upload_uses_chunk_table_and_cleans_chunks_on_complete_and_expire() {
    let env = TestEnv::new().await;
    let (token, owner) = env.create_logged_in_user("chunk-owner", "USER").await;
    let marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.23, 121.47, 'accessible_toilet', ARRAY['accessible_toilet'], '分片测试点',
            true, true, 'APPROVED', 'chunk-owner', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner)
    .fetch_one(&env.pool)
    .await
    .unwrap();

    let png = make_large_png();
    let req_id = Uuid::new_v4().to_string();
    let (status, _, body) = env
        .send_json(
            Method::POST,
            &format!("/api/markers/{marker_id}/image-uploads"),
            json!({
                "clientRequestId": req_id,
                "totalBytes": png.len(),
                "sha256": sha256_hex(&png),
            }),
            Some(&token),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let upload_id = parse_json(&body)["uploadId"].as_str().unwrap().to_string();
    let upload_uuid = Uuid::parse_str(&upload_id).unwrap();

    // 上传第一片，检查 staged_bytes 保持 0 字节且分片落入 marker_image_upload_chunks。
    let (status, _, _) = env
        .send_raw(
            Method::POST,
            &format!("/api/markers/{marker_id}/image-uploads/{upload_id}/chunks/0"),
            Some("application/octet-stream"),
            png[..262_144].to_vec(),
            Some(&token),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let staged_len: i32 = sqlx::query_scalar(
        "SELECT octet_length(staged_bytes) FROM marker_image_uploads WHERE upload_id = $1",
    )
    .bind(upload_uuid)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(staged_len, 0, "新上传不得写入旧 staged_bytes 列");

    let chunk_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM marker_image_upload_chunks WHERE upload_id = $1")
            .bind(upload_uuid)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(chunk_rows, 1);

    // 上传剩余分片并完成，验证分片自动清理。
    for offset in (262_144..png.len()).step_by(262_144) {
        let end = (offset + 262_144).min(png.len());
        let (status, _, _) = env
            .send_raw(
                Method::POST,
                &format!("/api/markers/{marker_id}/image-uploads/{upload_id}/chunks/{offset}"),
                Some("application/octet-stream"),
                png[offset..end].to_vec(),
                Some(&token),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
    }

    let (status, _, body) = env
        .send_raw(
            Method::POST,
            &format!("/api/markers/{marker_id}/image-uploads/{upload_id}/complete"),
            None,
            vec![],
            Some(&token),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["status"], "COMPLETED");

    let remaining_chunks: i64 =
        sqlx::query_scalar("SELECT count(*) FROM marker_image_upload_chunks WHERE upload_id = $1")
            .bind(upload_uuid)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(remaining_chunks, 0, "完成后应清空全部分片");

    // 验证过期上传触发分片清理。
    let req_exp = Uuid::new_v4().to_string();
    let (status, _, body) = env
        .send_json(
            Method::POST,
            &format!("/api/markers/{marker_id}/image-uploads"),
            json!({
                "clientRequestId": req_exp,
                "totalBytes": png.len(),
                "sha256": sha256_hex(&png),
            }),
            Some(&token),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let exp_id = Uuid::parse_str(parse_json(&body)["uploadId"].as_str().unwrap()).unwrap();
    let (status, _, _) = env
        .send_raw(
            Method::POST,
            &format!("/api/markers/{marker_id}/image-uploads/{exp_id}/chunks/0"),
            Some("application/octet-stream"),
            png[..262_144].to_vec(),
            Some(&token),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    sqlx::query(
        "UPDATE marker_image_uploads SET expires_at = now() - interval '1 minute' WHERE upload_id = $1",
    )
    .bind(exp_id)
    .execute(&env.pool)
    .await
    .unwrap();
    // 发起新上传触发受限机会清理。
    let (status, _, _) = env
        .send_json(
            Method::POST,
            &format!("/api/markers/{marker_id}/image-uploads"),
            json!({
                "clientRequestId": Uuid::new_v4().to_string(),
                "totalBytes": png.len(),
                "sha256": sha256_hex(&png),
            }),
            Some(&token),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let exp_chunks: i64 =
        sqlx::query_scalar("SELECT count(*) FROM marker_image_upload_chunks WHERE upload_id = $1")
            .bind(exp_id)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(exp_chunks, 0, "过期上传分片必须随状态切换一并清理");
}

#[tokio::test]
async fn ugc_rate_limits_throttle_users_allow_idempotent_replays_and_exempt_admins() {
    let env = TestEnv::new_with(|cfg| {
        cfg.ugc_marker_create_rate_limit_max = 2;
        cfg.ugc_marker_edit_rate_limit_max = 2;
        cfg.ugc_marker_image_rate_limit_max = 2;
    })
    .await;
    let (user_cookie, _) = env.create_logged_in_user("rl-user", "USER").await;
    let (admin_cookie, _) = env.create_logged_in_user("rl-admin", "ADMIN").await;

    // 1. 创建点位：前 2 次成功，第 3 次返回 429 + Retry-After；已有 clientRequestId 重放仍返回 200。
    let replay_key = Uuid::new_v4().to_string();
    let mut created_id = 0_i64;
    for idx in 0..2 {
        let mut payload = json!({
            "lat": 31.23 + idx as f64 * 0.001,
            "lng": 121.47,
            "category": "accessible_toilet",
            "title": format!("限流点位-{idx}"),
        });
        if idx == 0 {
            payload["clientRequestId"] = json!(replay_key);
        }
        let (status, _, body) = env
            .send_json(Method::POST, "/api/markers", payload, Some(&user_cookie))
            .await;
        assert_eq!(status, StatusCode::OK);
        if idx == 0 {
            created_id = parse_json(&body)["id"].as_i64().unwrap();
        }
    }
    let (status, headers, _) = env
        .send_json(
            Method::POST,
            "/api/markers",
            json!({
                "lat": 31.239,
                "lng": 121.47,
                "category": "accessible_toilet",
                "title": "超出限流",
            }),
            Some(&user_cookie),
        )
        .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert!(headers.get(header::RETRY_AFTER).is_some());

    // 重放第 1 次的幂等键不被 429 误拦。
    let (status, _, body) = env
        .send_json(
            Method::POST,
            "/api/markers",
            json!({
                "lat": 31.23,
                "lng": 121.47,
                "category": "accessible_toilet",
                "title": "限流点位-0",
                "clientRequestId": replay_key,
            }),
            Some(&user_cookie),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["id"], json!(created_id));

    // 2. 编辑提案限流：前 2 次 200，第 3 次 429。
    for idx in 0..2 {
        let (status, _, _) = env
            .send_json(
                Method::PATCH,
                &format!("/api/markers/{created_id}"),
                json!({ "title": format!("提案-{idx}") }),
                Some(&user_cookie),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
    }
    let (status, headers, _) = env
        .send_json(
            Method::PATCH,
            &format!("/api/markers/{created_id}"),
            json!({ "title": "超出编辑限流" }),
            Some(&user_cookie),
        )
        .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert!(headers.get(header::RETRY_AFTER).is_some());

    // 3. 管理员豁免 UGC 创建限流。
    for idx in 0..3 {
        let (status, _, _) = env
            .send_json(
                Method::POST,
                "/api/markers",
                json!({
                    "lat": 31.25 + idx as f64 * 0.001,
                    "lng": 121.47,
                    "category": "accessible_toilet",
                    "title": format!("管理员创建-{idx}"),
                }),
                Some(&admin_cookie),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
    }
}
