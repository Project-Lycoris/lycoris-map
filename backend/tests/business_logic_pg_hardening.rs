//! 后端业务逻辑与 PostgreSQL 专项加固集成测试（0014/0015 迁移、PostGIS 视口/查重计划、
//! 检索转义与过期译文翻页、审核状态机与 reviewedAt、坐标修正、分片续传与滚动升级、并发幂等限流）。

mod common;

use std::net::SocketAddr;

use axum::body::{Body, to_bytes};
use axum::extract::ConnectInfo;
use axum::http::{Method, Request, StatusCode, header};
use common::{TempDatabase, connect_redis, test_redis_url, unique_cache_namespace};
use image::{ExtendedColorType, ImageEncoder};
use lycoris_backend::app::{AppState, build_router};
use lycoris_backend::config::Config;
use lycoris_backend::migrate::{self, MIGRATOR};
use lycoris_backend::modules::markers::cache::MarkerCache;
use lycoris_backend::modules::markers::localization::source_hash_components;
use lycoris_backend::modules::markers::write::MarkerWriteService;
use lycoris_backend::modules::markers::write_model::{Actor, MarkerUpdateRequest, WriteError};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use sqlx::migrate::Migrator;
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
        Self::from_existing(temp, pool, mutate_config).await
    }

    async fn from_existing(
        temp: TempDatabase,
        pool: PgPool,
        mutate_config: impl FnOnce(&mut Config),
    ) -> Self {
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
        let mut built = req.body(Body::from(body)).unwrap();
        built
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 40000))));
        let response = self.router.clone().oneshot(built).await.unwrap();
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
async fn migration_0014_0015_validated_constraints_and_real_analyzed_query_plans() {
    let (_temp, pool) = TempDatabase::create_migrated().await;

    // 1. 与 deploy/shanghai/verify-copy.py 保持一致：零无效索引、零未验证约束。
    let invalid_indexes: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND NOT i.indisvalid",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(invalid_indexes, 0, "不得存在 invalid index");

    let unvalidated_constraints: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_constraint c
         JOIN pg_namespace n ON n.oid = c.connamespace
         WHERE n.nspname = 'public' AND NOT c.convalidated",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        unvalidated_constraints, 0,
        "全部 CHECK 约束必须已验证（兼容 verify-copy.py）"
    );

    for index in [
        "idx_map_markers_active_location_geom_gist",
        "idx_map_markers_active_location_geog_gist",
        "idx_map_markers_active_search_trgm",
        "idx_map_marker_translations_search_trgm",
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

    // 2. 注入有统计代表性的 1500 条公开分布点位 + 1 条待审点位，运行 ANALYZE 后在不关闭顺序扫描的情况下
    //    直接对真实生产 SQL（viewport / search_source / nearby_duplicates）做 EXPLAIN。
    sqlx::query(
        "INSERT INTO map_markers (lat, lng, category, categories, title, description, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         SELECT
            20.0 + (g % 50) * 0.5,
            100.0 + (g / 50) * 0.8,
            'accessible_toilet',
            ARRAY['accessible_toilet'],
            CASE WHEN g = 1 THEN '特殊地标静安无障碍枢纽' ELSE '普通点位编号-' || g::text END,
            '测试描述-' || g::text,
            true, true, 'APPROVED', 'seed', 'seed-u', true, 0, now(), now()
         FROM generate_series(1, 1500) AS g",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (20.8, 100.0, 'accessible_toilet', ARRAY['accessible_toilet'], '本人待审点',
            true, true, 'PENDING', 'owner', 'plan-owner', true, 0, now(), now())",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("VACUUM ANALYZE public.map_markers")
        .execute(&pool)
        .await
        .unwrap();

    // 真实 find_viewport.sql 计划（小窗口高选择性，无需关闭 enable_seqscan）。
    const EXPLAIN_VIEWPORT: &str = concat!(
        "EXPLAIN ",
        include_str!("../src/modules/markers/sql/find_viewport.sql")
    );
    let vp_plan: Vec<(String,)> = sqlx::query_as(EXPLAIN_VIEWPORT)
        .bind(20.7_f64)
        .bind(20.9_f64)
        .bind(99.9_f64)
        .bind(100.1_f64)
        .fetch_all(&pool)
        .await
        .unwrap();
    let vp_text = vp_plan
        .into_iter()
        .map(|(l,)| l)
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        vp_text.contains("idx_map_markers_active_location_geom_gist"),
        "真实 find_viewport.sql 应自然命中 PostGIS 2D 几何 GiST 索引:\n{vp_text}"
    );

    // 真实 search_source.sql 对选择性词和无命中词均命中单一复合 GIN 三元组索引。
    const EXPLAIN_SEARCH: &str = concat!(
        "EXPLAIN ",
        include_str!("../src/modules/markers/sql/search_source.sql")
    );
    for pattern in ["%静安无障碍枢纽%", "%绝对不存在的检索词xyz%"] {
        let rows: Vec<(String,)> = sqlx::query_as(EXPLAIN_SEARCH)
            .bind(pattern)
            .fetch_all(&pool)
            .await
            .unwrap();
        let text = rows
            .into_iter()
            .map(|(l,)| l)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            text.contains("idx_map_markers_active_search_trgm"),
            "search_source.sql ({pattern}) 应命中复合 GIN 三元组索引:\n{text}"
        );
    }

    // 真实 search_translations.sql 在有统计代表性的译文表上自然命中译文 GIN 三元组索引。
    sqlx::query(
        "INSERT INTO map_marker_translations (marker_id, language, title, description, source_hash, origin, updated_at)
         SELECT
            id,
            'en',
            CASE WHEN title = '特殊地标静安无障碍枢纽' THEN 'jingan accessible transit hub' ELSE 'translated place #' || id::text END,
            'translated description #' || id::text,
            'hash-' || id::text,
            'MANUAL',
            now()
         FROM map_markers
         WHERE review_status = 'APPROVED'",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("VACUUM ANALYZE public.map_marker_translations")
        .execute(&pool)
        .await
        .unwrap();

    const EXPLAIN_SEARCH_TR: &str = concat!(
        "EXPLAIN ",
        include_str!("../src/modules/markers/sql/search_translations.sql")
    );
    for pattern in ["%jingan%", "%xyzneedle%"] {
        let rows: Vec<(String,)> = sqlx::query_as(EXPLAIN_SEARCH_TR)
            .bind(pattern)
            .bind(0_i64)
            .fetch_all(&pool)
            .await
            .unwrap();
        let text = rows
            .into_iter()
            .map(|(l,)| l)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            text.contains("idx_map_marker_translations_search_trgm"),
            "search_translations.sql ({pattern}) 应命中译文 GIN 三元组索引:\n{text}"
        );
    }

    // 真实 find_nearby_duplicates.sql（含 owner PENDING 分支）验证公开分支走地理 GiST，个人待审分支走 user_public_id 索引。
    const EXPLAIN_DUP: &str = concat!(
        "EXPLAIN ",
        include_str!("../src/modules/markers/sql/find_nearby_duplicates.sql")
    );
    let dup_rows: Vec<(String,)> = sqlx::query_as(EXPLAIN_DUP)
        .bind(20.8_f64)
        .bind(100.0_f64)
        .bind(50.0_f64)
        .bind(None::<Vec<String>>)
        .bind(Some("plan-owner"))
        .fetch_all(&pool)
        .await
        .unwrap();
    let dup_text = dup_rows
        .into_iter()
        .map(|(l,)| l)
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        dup_text.contains("idx_map_markers_active_location_geog_gist")
            && dup_text.contains("idx_map_markers_user_public_id"),
        "find_nearby_duplicates.sql 应分别命中地理 GiST 与用户索引:\n{dup_text}"
    );

    // 3. 已验证 CHECK 约束拦截非法新写入。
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
async fn upgrade_from_populated_0013_preserves_in_flight_upload_and_backfills_reviewed_at() {
    let temp = TempDatabase::create().await;
    let pool = temp.connect_pool().await;
    let up_to_13 = Migrator::with_migrations(
        MIGRATOR
            .iter()
            .filter(|m| m.version <= 13)
            .cloned()
            .collect(),
    );
    up_to_13.run(&pool).await.unwrap();

    let owner_uuid = Uuid::new_v4();
    let owner_str = owner_uuid.to_string();
    let password_hash = bcrypt::hash("SecretPass123!", 4).unwrap();
    sqlx::query(
        "INSERT INTO users (public_id, username, nickname, email, password, role, deleted, session_version, row_version)
         VALUES ($1, 'legacy-u', 'legacy-u', 'legacy-u@example.com', $2, 'USER', false, 0, 0)",
    )
    .bind(owner_uuid)
    .bind(password_hash)
    .execute(&pool)
    .await
    .unwrap();

    // 插入 0013 存量点位：
    // 1) 普通 5 分类越界数组（测试 0015 裁剪 + 0014 在途上传兼容）；
    // 2) venue_type 非空且 'accessible_toilet' 位于第 5 位的合法 0013 点位与编辑提案（测试 venue-safe 裁剪）；
    // 3) 先被 reject、再经 0013 管理员直编（action='edit'）恢复 APPROVED、随后又被再次 edit 的点位（测试 reviewed_at 精确回填）。
    let marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.23, 121.47, 'accessible_toilet',
            ARRAY['accessible_toilet','baby_room','friendly_clinic','self_definition','extra_legacy'],
            '0013存量点位', true, true, 'APPROVED', 'legacy-u', $1, true, 1, now() - interval '2 days', now() - interval '1 day')
         RETURNING id",
    )
    .bind(&owner_str)
    .fetch_one(&pool)
    .await
    .unwrap();

    let venue_marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, venue_type, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.231, 121.471, 'baby_room',
            ARRAY['baby_room','friendly_clinic','self_definition','extra_legacy','accessible_toilet'],
            'mall', '0013商场第5位无障碍', true, true, 'APPROVED', 'legacy-u', $1, true, 1, now() - interval '2 days', now() - interval '1 day')
         RETURNING id",
    )
    .bind(&owner_str)
    .fetch_one(&pool)
    .await
    .unwrap();

    let venue_proposal_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, venue_type, title,
            is_public, is_active, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.231, 121.471, '0013商场第5位无障碍', 'baby_room',
            ARRAY['baby_room','friendly_clinic','self_definition','extra_legacy','accessible_toilet'],
            'mall', '0013提案第5位无障碍', true, true, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(venue_marker_id)
    .bind(&owner_str)
    .fetch_one(&pool)
    .await
    .unwrap();

    let reject_at = chrono::DateTime::parse_from_rfc3339("2026-06-01T10:00:00Z")
        .unwrap()
        .with_timezone(&chrono::Utc);
    let legacy_approve_edit_at = chrono::DateTime::parse_from_rfc3339("2026-06-02T12:00:00Z")
        .unwrap()
        .with_timezone(&chrono::Utc);
    let later_edit_at = chrono::DateTime::parse_from_rfc3339("2026-06-03T15:00:00Z")
        .unwrap()
        .with_timezone(&chrono::Utc);
    let reject_then_edit_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.232, 121.472, 'accessible_toilet', ARRAY['accessible_toilet'],
            '先拒后直编恢复点', true, true, 'APPROVED', 'legacy-u', $1, false, 3, $2, $3)
         RETURNING id",
    )
    .bind(&owner_str)
    .bind(reject_at - chrono::Duration::hours(2))
    .bind(later_edit_at)
    .fetch_one(&pool)
    .await
    .unwrap();
    for (action, ts) in [
        ("reject", reject_at),
        ("edit", legacy_approve_edit_at),
        ("edit", later_edit_at),
    ] {
        sqlx::query(
            "INSERT INTO moderation_events (created_at, actor_public_id, actor_username, action, target_kind, target_id, marker_id)
             VALUES ($1, 'adm-1', 'admin', $2, 'marker', $3, $3)",
        )
        .bind(ts)
        .bind(action)
        .bind(reject_then_edit_id)
        .execute(&pool)
        .await
        .unwrap();
    }

    // 插入 0013 在途断点续传（已写第 1 分片到 staged_bytes）。
    let png = make_large_png();
    let upload_id = Uuid::new_v4();
    let req_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO marker_image_uploads
            (upload_id, owner_public_id, marker_id, client_request_id, total_bytes, sha256, received_bytes, staged_bytes, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'UPLOADING')",
    )
    .bind(upload_id)
    .bind(owner_uuid)
    .bind(marker_id)
    .bind(req_id)
    .bind(png.len() as i32)
    .bind(sha256_hex(&png))
    .bind(262_144_i32)
    .bind(&png[..262_144])
    .execute(&pool)
    .await
    .unwrap();

    // 先推进到 0016，再模拟一次被中断的 CREATE INDEX CONCURRENTLY 遗留 INVALID 索引：
    // 1) 裸 MIGRATOR.run 不得静默通过并标记 0017 成功；
    // 2) migrate::run 应安全清理该 INVALID 索引后重建为有效索引并通过 verify_applied。
    let up_to_16 = Migrator::with_migrations(
        MIGRATOR
            .iter()
            .filter(|m| m.version <= 16)
            .cloned()
            .collect(),
    );
    up_to_16.run(&pool).await.unwrap();

    let invalid_err = sqlx::query(
        "CREATE UNIQUE INDEX CONCURRENTLY idx_map_markers_active_location_geom_gist
         ON public.map_markers (user_public_id)",
    )
    .execute(&pool)
    .await;
    assert!(
        invalid_err.is_err(),
        "重复 user_public_id 应使 UNIQUE CONCURRENTLY 失败并留下 INVALID 索引"
    );
    let is_valid_before: bool = sqlx::query_scalar(
        "SELECT i.indisvalid FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'idx_map_markers_active_location_geom_gist'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(!is_valid_before, "预期前置遗留 INVALID 索引");

    assert!(
        MIGRATOR.run(&pool).await.is_err(),
        "裸 MIGRATOR.run 遇到遗留 INVALID 索引时必须失败，不得静默标记成功"
    );
    let v17_recorded: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM _sqlx_migrations WHERE version = 17)")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(!v17_recorded, "失败的 0017 不得写入 _sqlx_migrations");

    migrate::run(&pool).await.unwrap();
    migrate::verify_applied(&pool).await.unwrap();
    pool.close().await;

    let pool = temp.connect_pool().await;
    let is_valid_after: bool = sqlx::query_scalar(
        "SELECT i.indisvalid FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'idx_map_markers_active_location_geom_gist'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(is_valid_after, "migrate::run 恢复后索引必须处于 VALID 状态");

    let (cats, reviewed_at): (Vec<String>, Option<chrono::DateTime<chrono::Utc>>) =
        sqlx::query_as("SELECT categories, reviewed_at FROM map_markers WHERE id = $1")
            .bind(marker_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(cats.len(), 4, "超限存量 categories 应被安全裁剪到 4");
    assert!(
        reviewed_at.is_some(),
        "非 PENDING 存量点位应回填 reviewed_at"
    );

    let venue_marker_cats: Vec<String> =
        sqlx::query_scalar("SELECT categories FROM map_markers WHERE id = $1")
            .bind(venue_marker_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(venue_marker_cats.len(), 4);
    assert_eq!(venue_marker_cats[0], "baby_room");
    assert!(venue_marker_cats.iter().any(|c| c == "accessible_toilet"));

    let venue_prop_cats: Vec<String> =
        sqlx::query_scalar("SELECT categories FROM marker_edit_proposals WHERE id = $1")
            .bind(venue_proposal_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(venue_prop_cats.len(), 4);
    assert_eq!(venue_prop_cats[0], "baby_room");
    assert!(venue_prop_cats.iter().any(|c| c == "accessible_toilet"));

    let exact_reviewed_at: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT reviewed_at FROM map_markers WHERE id = $1")
            .bind(reject_then_edit_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        exact_reviewed_at,
        Some(legacy_approve_edit_at),
        "reject 后经旧版 edit 恢复 APPROVED 时应精确回填该 edit 时间，而非更早的 reject 或更晚的 edit"
    );

    // 验证 0014 触发器在混合版本（旧 0013 实例未写 reviewed_at）下自动记录审核时间。
    let legacy_pending_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.233, 121.473, 'accessible_toilet', ARRAY['accessible_toilet'],
            '旧实例待审点', true, true, 'PENDING', 'legacy-u', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner_str)
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE map_markers SET review_status = 'REJECTED', updated_at = now() WHERE id = $1",
    )
    .bind(legacy_pending_id)
    .execute(&pool)
    .await
    .unwrap();
    let trigger_reviewed_at: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT reviewed_at FROM map_markers WHERE id = $1")
            .bind(legacy_pending_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(
        trigger_reviewed_at.is_some(),
        "旧实例只更新 review_status 时触发器必须兜底写入 reviewed_at"
    );

    let legacy_auto_approved_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.234, 121.474, 'accessible_toilet', ARRAY['accessible_toilet'],
            '旧实例直通点', false, true, 'APPROVED', 'legacy-u', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner_str)
    .fetch_one(&pool)
    .await
    .unwrap();
    let insert_reviewed_at: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT reviewed_at FROM map_markers WHERE id = $1")
            .bind(legacy_auto_approved_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(
        insert_reviewed_at.is_some(),
        "INSERT 自动 APPROVED 点位时触发器必须初始化 reviewed_at"
    );

    // 0013 在途上传升级到 0014 后，可重放第 0 片、续传剩余分片并成功完成。
    let env = TestEnv::from_existing(temp, pool, |_| {}).await;
    let (status, headers, _) = env
        .send_json(
            Method::POST,
            "/api/login",
            json!({ "username": "legacy-u", "password": "SecretPass123!" }),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let prefix = format!("{}=", env.cookie_name);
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
        .unwrap();

    // 重放已确认的第 0 片。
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

    // 续传剩余分片并完成。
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
}

#[tokio::test]
async fn search_handles_secondary_categories_hours_note_and_pages_past_200_stale_translations() {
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

    // 次类别与营业时间备注匹配；单边坐标数字不得误命中；完整坐标对可命中。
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
    assert!(
        parse_json(&body)
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["id"] == id)
    );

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
    assert!(parse_json(&body).as_array().unwrap().is_empty());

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

    // 超过 200 条过期译文命中的情况下，keyset 分页仍必须找到第 206 条有效译文。
    sqlx::query(
        "WITH stale_markers AS (
            INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
                review_status, username, last_edited_by_owner, version, created_at, updated_at)
            SELECT 31.1, 121.1, 'accessible_toilet', ARRAY['accessible_toilet'], '过期源-' || g::text,
                true, true, 'APPROVED', 'tester', true, 1, now(), now()
            FROM generate_series(1, 205) AS g
            RETURNING id
        )
        INSERT INTO map_marker_translations (marker_id, language, title, source_hash, origin, updated_at)
        SELECT id, 'en', 'paginated-needle-token', 'outdated-hash', 'MANUAL', now()
        FROM stale_markers",
    )
    .execute(&env.pool)
    .await
    .unwrap();

    let fresh_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2, 121.2, 'accessible_toilet', ARRAY['accessible_toilet'], '有效译文点',
            true, true, 'APPROVED', 'tester', true, 0, now(), now())
         RETURNING id",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    let valid_hash = source_hash_components("zh", Some("有效译文点"), None);
    sqlx::query(
        "INSERT INTO map_marker_translations (marker_id, language, title, source_hash, origin, updated_at)
         VALUES ($1, 'en', 'paginated-needle-token', $2, 'MANUAL', now())",
    )
    .bind(fresh_id)
    .bind(valid_hash)
    .execute(&env.pool)
    .await
    .unwrap();

    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/search?q=paginated-needle-token&lang=en",
            None,
            vec![],
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let hits = parse_json(&body);
    assert_eq!(hits.as_array().unwrap().len(), 1);
    assert_eq!(hits[0]["id"], json!(fresh_id));
}

#[tokio::test]
async fn nearby_duplicates_sets_no_store_and_handles_legacy_categories_and_wrapped_coords() {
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

    // 历史 safe_place 类别（映射到 self_definition）、带首尾空格的类别，以及有限越界坐标 (0, 360) 与 (100, 10)。
    let legacy_cat_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2304, 121.4737, 'SAFE_PLACE', ARRAY['SAFE_PLACE'], '历史自定义点',
            true, true, 'APPROVED', 'dup-owner', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner_public_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();

    let padded_cat_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2304, 121.4737, ' baby_room ', ARRAY[' baby_room '], '空格母婴点',
            true, true, 'APPROVED', 'dup-owner', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner_public_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();

    let legacy_wrap_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (0.0, 360.0, 'accessible_toilet', ARRAY['accessible_toilet'], '历史折回点',
            true, true, 'APPROVED', 'dup-owner', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner_public_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();

    let legacy_polar_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (100.0, 10.0, 'accessible_toilet', ARRAY['accessible_toilet'], '历史越极点',
            true, true, 'APPROVED', 'dup-owner', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner_public_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();

    // 匿名与他人不得看到 PENDING，且必须带 Cache-Control: private, no-store。
    for cookie in [None, Some(other_cookie.as_str())] {
        let (status, headers, body) = env
            .send_raw(
                Method::GET,
                "/api/markers/nearby-duplicates?lat=31.2304&lng=121.4737&radius=50&categories=accessible_toilet",
                None,
                vec![],
                cookie,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            headers
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("private, no-store"),
            "nearby-duplicates 必须禁止共享缓存复用"
        );
        let ids: Vec<i64> = parse_json(&body)
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_i64().unwrap())
            .collect();
        assert_eq!(ids, vec![approved_id]);
    }

    // 提交人本人能看到自己的 PENDING 点。
    let (status, headers, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/nearby-duplicates?lat=31.2304&lng=121.4737&radius=50&categories=accessible_toilet",
            None,
            vec![],
            Some(&owner_cookie),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("private, no-store")
    );
    let ids: Vec<i64> = parse_json(&body)
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_i64().unwrap())
        .collect();
    assert_eq!(ids, vec![approved_id, own_pending_id]);

    // 过滤 self_definition 能命中历史 SAFE_PLACE 点位，且不误命中带首尾空格的 " baby_room "。
    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/nearby-duplicates?lat=31.2304&lng=121.4737&radius=50&categories=self_definition",
            None,
            vec![],
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let self_def_hits = parse_json(&body);
    let self_def_arr = self_def_hits.as_array().unwrap();
    assert!(self_def_arr.iter().any(|m| m["id"] == legacy_cat_id));
    assert!(!self_def_arr.iter().any(|m| m["id"] == padded_cat_id));

    // 过滤 baby_room 能命中带首尾空格的 " baby_room "（与 DTO 归一化一致）。
    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/nearby-duplicates?lat=31.2304&lng=121.4737&radius=50&categories=baby_room",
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
            .any(|m| m["id"] == padded_cat_id)
    );

    // 有限历史越界坐标 (0, 360) 在 (0, 0) 查重命中，且返回坐标落在合法 WGS84 范围内 (0, 0)。
    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/nearby-duplicates?lat=0.0&lng=0.0&radius=50",
            None,
            vec![],
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let wrap_hits = parse_json(&body);
    let wrap_item = wrap_hits
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == legacy_wrap_id)
        .expect("应命中 (0, 360) 折回点位");
    let wrap_lat = wrap_item["lat"].as_f64().unwrap();
    let wrap_lng = wrap_item["lng"].as_f64().unwrap();
    assert!((-90.0..=90.0).contains(&wrap_lat));
    assert!((-180.0..=180.0).contains(&wrap_lng));
    assert!(wrap_lat.abs() < 1e-6 && wrap_lng.abs() < 1e-6);

    // 越过北极的历史坐标 (100, 10) 在 (80, -170) 命中且折叠为合法显示坐标 (80, -170)。
    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/nearby-duplicates?lat=80.0&lng=-170.0&radius=50",
            None,
            vec![],
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let polar_hits = parse_json(&body);
    let polar_item = polar_hits
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == legacy_polar_id)
        .expect("应命中 (100, 10) 越极点位");
    let polar_lat = polar_item["lat"].as_f64().unwrap();
    let polar_lng = polar_item["lng"].as_f64().unwrap();
    assert!((-90.0..=90.0).contains(&polar_lat));
    assert!((-180.0..=180.0).contains(&polar_lng));
    assert!((polar_lat - 80.0).abs() < 1e-6 && (polar_lng + 170.0).abs() < 1e-6);
}

#[tokio::test]
async fn state_machine_guards_attribution_reviewed_at_and_idempotent_restore_reject() {
    let (_temp, pool) = TempDatabase::create_migrated().await;
    let redis = connect_redis().await;
    let write = MarkerWriteService::new(
        pool.clone(),
        MarkerCache::new(redis, true, unique_cache_namespace()),
    );
    let admin = Actor::new("admin-pub-1", "admin-user", true);
    let owner = Actor::new("owner-pub-1", "owner-user", false);

    // 1. 私有 PENDING 点位不进入公开待审队列。
    let _private_pending: i64 = sqlx::query_scalar(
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

    // 2. 驳回后重复驳回无副作用（不推进版本、不清空理由、不写重复事件）。
    let rejected = write
        .reject_marker_with_reason(&admin, public_pending, Some("坐标偏差"))
        .await
        .unwrap();
    assert_eq!(rejected.review_status, "REJECTED");
    let v_rejected = rejected.version;
    let events_after_first_reject: i64 =
        sqlx::query_scalar("SELECT count(*) FROM moderation_events WHERE target_id = $1")
            .bind(public_pending)
            .fetch_one(&pool)
            .await
            .unwrap();
    let retry_reject = write
        .reject_marker_with_reason(&admin, public_pending, None)
        .await
        .unwrap();
    assert_eq!(retry_reject.version, v_rejected);
    let note_after_retry: Option<String> =
        sqlx::query_scalar("SELECT review_note FROM map_markers WHERE id = $1")
            .bind(public_pending)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(note_after_retry.as_deref(), Some("坐标偏差"));
    let events_after_retry: i64 =
        sqlx::query_scalar("SELECT count(*) FROM moderation_events WHERE target_id = $1")
            .bind(public_pending)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(events_after_retry, events_after_first_reject);

    // 3. 对已处于激活状态的已驳回点位重复 restore 无副作用（不得清空拒绝理由或写恢复事件）。
    write
        .admin_restore_marker(&admin, public_pending)
        .await
        .unwrap();
    let note_after_noop_restore: Option<String> =
        sqlx::query_scalar("SELECT review_note FROM map_markers WHERE id = $1")
            .bind(public_pending)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(note_after_noop_restore.as_deref(), Some("坐标偏差"));

    // 4. 管理员直编 REJECTED 点位保留 REJECTED、review_note 与 my_submissions.reviewedAt，同时更新坐标与 lastEditedBy。
    let before_subs = write.my_submissions(&owner).await.unwrap();
    let rejected_sub = before_subs
        .iter()
        .find(|s| s.kind == "marker" && s.id == public_pending)
        .unwrap();
    let original_reviewed_at = rejected_sub.reviewed_at.expect("驳回后应有 reviewedAt");

    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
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
    assert_eq!(edited.review_status, "REJECTED");
    assert_eq!(edited.last_edited_by.as_deref(), Some("admin-user"));
    let wkt: String =
        sqlx::query_scalar("SELECT ST_AsText(location)::text FROM map_markers WHERE id = $1")
            .bind(public_pending)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(wkt, "POINT(121.485 31.235)");
    let after_subs = write.my_submissions(&owner).await.unwrap();
    let after_sub = after_subs
        .iter()
        .find(|s| s.kind == "marker" && s.id == public_pending)
        .unwrap();
    assert_eq!(
        after_sub.reviewed_at,
        Some(original_reviewed_at),
        "管理员直编不得篡改原审核决策时间 reviewedAt"
    );

    // 5. expected_version 不匹配返回 409；approve_with_changes 通过已驳回点位时记录审核人归属；
    //    随后对已 APPROVED 点位再次 approve（无论是否带 changes）均返回 409 Conflict。
    assert!(matches!(
        write
            .approve_marker_with_options(
                &admin,
                public_pending,
                None,
                "zh",
                Some(edited.version - 1)
            )
            .await,
        Err(WriteError::Conflict(_))
    ));
    let approved = write
        .approve_marker_with_options(
            &admin,
            public_pending,
            Some(MarkerUpdateRequest {
                title: Some("审核微调后通过".to_string()),
                ..Default::default()
            }),
            "zh",
            Some(edited.version),
        )
        .await
        .unwrap();
    assert_eq!(approved.review_status, "APPROVED");
    assert_eq!(
        approved.last_edited_by.as_deref(),
        Some("admin-user"),
        "approve_with_changes 应归属修改审核人"
    );
    assert!(matches!(
        write.approve_marker(&admin, public_pending).await,
        Err(WriteError::Conflict(_))
    ));
    assert!(matches!(
        write
            .approve_marker_with(
                &admin,
                public_pending,
                Some(MarkerUpdateRequest {
                    title: Some("迟到的旧修改".to_string()),
                    ..Default::default()
                }),
                "zh",
            )
            .await,
        Err(WriteError::Conflict(_))
    ));

    // 6. 普通用户 PATCH 不允许改坐标；单边坐标返回 400；停用后拒绝审核与编辑。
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
    assert_eq!(v_deleted_again, v_deleted);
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
async fn resumable_upload_uses_chunk_table_supports_legacy_flag_and_cleans_on_complete_and_expire()
{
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
    assert_eq!(staged_len, 0);

    let chunk_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM marker_image_upload_chunks WHERE upload_id = $1")
            .bind(upload_uuid)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(chunk_rows, 1);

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
    assert_eq!(remaining_chunks, 0);

    // 滚动升级阶段 1 开关（resumable_upload_chunks_enabled = false）应写入 staged_bytes 并正常完成。
    let legacy_env = TestEnv::new_with(|cfg| {
        cfg.resumable_upload_chunks_enabled = false;
    })
    .await;
    let (ltoken, lowner) = legacy_env
        .create_logged_in_user("legacy-flag-owner", "USER")
        .await;
    let lmarker: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.23, 121.47, 'accessible_toilet', ARRAY['accessible_toilet'], '滚动兼容点',
            true, true, 'APPROVED', 'legacy-flag-owner', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&lowner)
    .fetch_one(&legacy_env.pool)
    .await
    .unwrap();
    let (status, _, body) = legacy_env
        .send_json(
            Method::POST,
            &format!("/api/markers/{lmarker}/image-uploads"),
            json!({
                "clientRequestId": Uuid::new_v4().to_string(),
                "totalBytes": png.len(),
                "sha256": sha256_hex(&png),
            }),
            Some(&ltoken),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let lupload = Uuid::parse_str(parse_json(&body)["uploadId"].as_str().unwrap()).unwrap();
    let (status, _, _) = legacy_env
        .send_raw(
            Method::POST,
            &format!("/api/markers/{lmarker}/image-uploads/{lupload}/chunks/0"),
            Some("application/octet-stream"),
            png[..262_144].to_vec(),
            Some(&ltoken),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let legacy_staged_len: i32 = sqlx::query_scalar(
        "SELECT octet_length(staged_bytes) FROM marker_image_uploads WHERE upload_id = $1",
    )
    .bind(lupload)
    .fetch_one(&legacy_env.pool)
    .await
    .unwrap();
    assert_eq!(legacy_staged_len, 262_144);

    // 继续传完剩余分片并完成（验证 flag=false 的完整闭环）。
    for offset in (262_144..png.len()).step_by(262_144) {
        let end = (offset + 262_144).min(png.len());
        let (status, _, _) = legacy_env
            .send_raw(
                Method::POST,
                &format!("/api/markers/{lmarker}/image-uploads/{lupload}/chunks/{offset}"),
                Some("application/octet-stream"),
                png[offset..end].to_vec(),
                Some(&ltoken),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
    }
    let (status, _, body) = legacy_env
        .send_raw(
            Method::POST,
            &format!("/api/markers/{lmarker}/image-uploads/{lupload}/complete"),
            None,
            vec![],
            Some(&ltoken),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["status"], "COMPLETED");
    let final_legacy_staged_len: i32 = sqlx::query_scalar(
        "SELECT octet_length(staged_bytes) FROM marker_image_uploads WHERE upload_id = $1",
    )
    .bind(lupload)
    .fetch_one(&legacy_env.pool)
    .await
    .unwrap();
    assert_eq!(final_legacy_staged_len, 0);

    // 4 个未完成上传占满后，被 429 拒绝的新建上传不得执行全局过期清理。
    let (qtoken, qowner) = env.create_logged_in_user("quota-owner", "USER").await;
    let qowner_uuid = Uuid::parse_str(&qowner).unwrap();
    for _ in 0..4 {
        let (status, _, _) = env
            .send_json(
                Method::POST,
                &format!("/api/markers/{marker_id}/image-uploads"),
                json!({
                    "clientRequestId": Uuid::new_v4().to_string(),
                    "totalBytes": png.len(),
                    "sha256": sha256_hex(&png),
                }),
                Some(&qtoken),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
    }
    let stale_upload_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO marker_image_uploads
            (upload_id, owner_public_id, marker_id, client_request_id, total_bytes, sha256, received_bytes, staged_bytes, status, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, 0, ''::bytea, 'UPLOADING', now() - interval '1 hour')",
    )
    .bind(stale_upload_id)
    .bind(qowner_uuid)
    .bind(marker_id)
    .bind(Uuid::new_v4())
    .bind(png.len() as i32)
    .bind(sha256_hex(&png))
    .execute(&env.pool)
    .await
    .unwrap();
    let (status, _, body) = env
        .send_json(
            Method::POST,
            &format!("/api/markers/{marker_id}/image-uploads"),
            json!({
                "clientRequestId": Uuid::new_v4().to_string(),
                "totalBytes": png.len(),
                "sha256": sha256_hex(&png),
            }),
            Some(&qtoken),
        )
        .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert!(
        String::from_utf8_lossy(&body).contains("Too many unfinished photo uploads"),
        "应命中 4 个未完成上传限额而非 Redis 限流，实际响应: {}",
        String::from_utf8_lossy(&body)
    );
    let stale_status: String =
        sqlx::query_scalar("SELECT status FROM marker_image_uploads WHERE upload_id = $1")
            .bind(stale_upload_id)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(
        stale_status, "UPLOADING",
        "被拒绝的 start 请求不得触发全局过期清理"
    );
}

#[tokio::test]
async fn ugc_rate_limits_handle_concurrent_idempotent_retries_expose_retry_after_and_exempt_admins()
{
    let env = TestEnv::new_with(|cfg| {
        cfg.ugc_marker_create_rate_limit_max = 1;
        cfg.ugc_marker_edit_rate_limit_max = 1;
        cfg.ugc_marker_image_rate_limit_max = 1;
    })
    .await;
    let (user_cookie, _) = env.create_logged_in_user("rl-user", "USER").await;
    let (admin_cookie, _) = env.create_logged_in_user("rl-admin", "ADMIN").await;

    // 1. 配额仅剩 1 时，同一 clientRequestId 的两个并发创建请求只消耗 1 个名额且都返回 200 同一 ID。
    let concurrent_key = Uuid::new_v4().to_string();
    let payload = json!({
        "lat": 31.23,
        "lng": 121.47,
        "category": "accessible_toilet",
        "title": "并发幂等点位",
        "clientRequestId": concurrent_key,
    });
    let (a, b) = tokio::join!(
        env.send_json(
            Method::POST,
            "/api/markers",
            payload.clone(),
            Some(&user_cookie),
        ),
        env.send_json(Method::POST, "/api/markers", payload, Some(&user_cookie)),
    );
    assert_eq!(a.0, StatusCode::OK);
    assert_eq!(b.0, StatusCode::OK);
    let created_id = parse_json(&a.2)["id"].as_i64().unwrap();
    assert_eq!(parse_json(&b.2)["id"].as_i64().unwrap(), created_id);

    // 新请求命中 429，且 CORS 暴露 Retry-After。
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
    let expose = headers
        .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    assert!(
        expose.contains("retry-after"),
        "CORS 应暴露 Retry-After，实际: {expose}"
    );

    // 2. 续传建单：配额为 1 时，同一 clientRequestId 的两个并发 start 只占 1 个名额且都返回 200 同一 uploadId。
    let png = make_large_png();
    let upload_req_id = Uuid::new_v4().to_string();
    let start_body = json!({
        "clientRequestId": upload_req_id,
        "totalBytes": png.len(),
        "sha256": sha256_hex(&png),
    });
    let upload_uri = format!("/api/markers/{created_id}/image-uploads");
    let (u1, u2) = tokio::join!(
        env.send_json(
            Method::POST,
            &upload_uri,
            start_body.clone(),
            Some(&user_cookie),
        ),
        env.send_json(Method::POST, &upload_uri, start_body, Some(&user_cookie)),
    );
    assert_eq!(u1.0, StatusCode::OK);
    assert_eq!(u2.0, StatusCode::OK);
    assert_eq!(parse_json(&u1.2)["uploadId"], parse_json(&u2.2)["uploadId"]);

    // 新的 clientRequestId 命中 429。
    let (status, headers, _) = env
        .send_json(
            Method::POST,
            &format!("/api/markers/{created_id}/image-uploads"),
            json!({
                "clientRequestId": Uuid::new_v4().to_string(),
                "totalBytes": png.len(),
                "sha256": sha256_hex(&png),
            }),
            Some(&user_cookie),
        )
        .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert!(headers.get(header::RETRY_AFTER).is_some());

    // 3. clientRequestId 区分大小写（与 PG 唯一约束一致）：不同大小写必须消耗独立额度。
    let (case_cookie, _) = env.create_logged_in_user("rl-case-user", "USER").await;
    let (status, _, _) = env
        .send_json(
            Method::POST,
            "/api/markers",
            json!({
                "lat": 31.24,
                "lng": 121.47,
                "category": "accessible_toilet",
                "title": "大小写键-1",
                "clientRequestId": "Case-Key-Alpha",
            }),
            Some(&case_cookie),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = env
        .send_json(
            Method::POST,
            "/api/markers",
            json!({
                "lat": 31.241,
                "lng": 121.47,
                "category": "accessible_toilet",
                "title": "大小写键-2",
                "clientRequestId": "case-key-alpha",
            }),
            Some(&case_cookie),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::TOO_MANY_REQUESTS,
        "不同大小写的 clientRequestId 不得共享同一个 Redis 配额"
    );

    // 4. 管理员豁免 UGC 限流，且批量审核接口严格校验 marker expectedVersion。
    let mut created_ids = Vec::new();
    for idx in 0..3 {
        let (status, _, body) = env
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
        created_ids.push(parse_json(&body)["id"].as_i64().unwrap());
    }

    // 把两条点位设为 PENDING，测试 /api/admin/moderation/batch 的乐观锁 expectedVersion 校验。
    let stale_id = created_ids[0];
    let fresh_id = created_ids[1];
    sqlx::query("UPDATE map_markers SET review_status = 'PENDING', version = 5 WHERE id = ANY($1)")
        .bind([stale_id, fresh_id])
        .execute(&env.pool)
        .await
        .unwrap();
    let (status, _, body) = env
        .send_json(
            Method::POST,
            "/api/admin/moderation/batch",
            json!({
                "items": [
                    { "kind": "marker", "id": stale_id, "decision": "reject", "expectedVersion": 4 },
                    { "kind": "marker", "id": fresh_id, "decision": "approve", "expectedVersion": 5 },
                ]
            }),
            Some(&admin_cookie),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let results = parse_json(&body)["results"].as_array().unwrap().clone();
    assert_eq!(results.len(), 2);
    assert_eq!(results[0]["ok"], json!(false));
    assert_eq!(results[0]["status"], json!(409));
    assert_eq!(results[1]["ok"], json!(true));
}
