//! 后端业务逻辑与 PostgreSQL 专项加固集成测试（0014/0015 迁移、PostGIS 视口/查重计划、
//! 检索转义与过期译文翻页、审核状态机与 reviewedAt、坐标修正、分片续传与滚动升级、并发幂等限流）。

mod common;

use std::net::SocketAddr;
use std::str::FromStr;

use axum::body::{Body, to_bytes};
use axum::extract::ConnectInfo;
use axum::http::{Method, Request, StatusCode, header};
use common::{
    TempDatabase, assert_pg_loopback, connect_redis, test_database_url, test_redis_url,
    unique_cache_namespace,
};
use fred::prelude::KeysInterface as _;
use image::{ExtendedColorType, ImageEncoder};
use lycoris_backend::app::{AppState, build_router};
use lycoris_backend::config::Config;
use lycoris_backend::db;
use lycoris_backend::migrate::{self, MANAGED_CONCURRENT_INDEXES, MIGRATOR, MigrationError};
use lycoris_backend::modules::markers::cache::MarkerCache;
use lycoris_backend::modules::markers::localization::source_hash_components;
use lycoris_backend::modules::markers::repository::MarkerRepository;
use lycoris_backend::modules::markers::write::{MarkerSearchQuery, MarkerWriteService};
use lycoris_backend::modules::markers::write_model::{
    Actor, EditProposalDto, MarkerUpdateRequest, WriteError,
};
use lycoris_backend::ratelimit::{RateLimitOutcome, RegisterRateLimiter, request_id_key};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use sqlx::migrate::Migrator;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use tempfile::TempDir;
use tower::ServiceExt;
use uuid::Uuid;

const ALLOWED_ORIGIN: &str = "https://app.lycoris.test";

/// 集群级临时登录角色 RAII 清理守卫：声明早于依赖它的 `TempDatabase` 以确保先删库再删角色，
/// 且仅在 `CREATE ROLE` 成功后通过 [`Self::arm`] 激活所有权，避免创建失败时误删已有角色。
struct TempRole {
    admin_options: PgConnectOptions,
    name: String,
    armed: bool,
}

impl TempRole {
    fn new(name: String) -> Self {
        let admin_options =
            PgConnectOptions::from_str(&test_database_url()).expect("TEST_DATABASE_URL 格式非法");
        assert_pg_loopback(&admin_options);
        Self {
            admin_options,
            name,
            armed: false,
        }
    }

    fn arm(&mut self) {
        self.armed = true;
    }
}

impl Drop for TempRole {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let admin_options = self.admin_options.clone();
        let name = self.name.clone();
        let _ = std::thread::spawn(move || {
            let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            else {
                eprintln!("[warn] 清理临时测试角色 {name} 失败: 无法创建运行时");
                return;
            };
            runtime.block_on(async move {
                match PgPoolOptions::new()
                    .max_connections(1)
                    .connect_with(admin_options)
                    .await
                {
                    Ok(admin) => {
                        if let Err(error) = sqlx::query(sqlx::AssertSqlSafe(format!(
                            "DROP ROLE IF EXISTS \"{name}\""
                        )))
                        .execute(&admin)
                        .await
                        {
                            eprintln!("[warn] 清理临时测试角色 {name} 失败: {error}");
                        }
                        admin.close().await;
                    }
                    Err(error) => {
                        eprintln!("[warn] 清理临时测试角色 {name} 连接失败: {error}");
                    }
                }
            });
        })
        .join();
    }
}

/// 指定 ICU locale 的临时测试库（强制回环地址守卫 + RAII `DROP DATABASE ... WITH (FORCE)` 清理）。
struct TempIcuDatabase {
    admin_options: PgConnectOptions,
    name: String,
}

impl TempIcuDatabase {
    async fn create(icu_locale: &str) -> (Self, PgPool) {
        let admin_options =
            PgConnectOptions::from_str(&test_database_url()).expect("TEST_DATABASE_URL 格式非法");
        assert_pg_loopback(&admin_options);
        let name = format!("lycoris_icu_{}", Uuid::new_v4().simple());
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(admin_options.clone())
            .await
            .expect("连接测试管理库失败");
        let create_sql = format!(
            "CREATE DATABASE \"{name}\" TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE '{icu_locale}' ENCODING 'UTF8'"
        );
        sqlx::query(sqlx::AssertSqlSafe(create_sql))
            .execute(&admin)
            .await
            .expect("创建指定 ICU locale 临时库失败");
        admin.close().await;
        let db = Self {
            admin_options: admin_options.clone(),
            name: name.clone(),
        };
        let pool = PgPoolOptions::new()
            .max_connections(4)
            .connect_with(admin_options.database(&name))
            .await
            .expect("连接 ICU 临时库失败");
        (db, pool)
    }
}

impl Drop for TempIcuDatabase {
    fn drop(&mut self) {
        let admin_options = self.admin_options.clone();
        let name = self.name.clone();
        let _ = std::thread::spawn(move || {
            let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            else {
                eprintln!("[warn] 清理 ICU 临时测试库 {name} 失败: 无法创建运行时");
                return;
            };
            runtime.block_on(async move {
                match PgPoolOptions::new()
                    .max_connections(1)
                    .connect_with(admin_options)
                    .await
                {
                    Ok(admin) => {
                        if let Err(error) = sqlx::query(sqlx::AssertSqlSafe(format!(
                            "DROP DATABASE IF EXISTS \"{name}\" WITH (FORCE)"
                        )))
                        .execute(&admin)
                        .await
                        {
                            eprintln!("[warn] 清理 ICU 临时测试库 {name} 失败: {error}");
                        }
                        admin.close().await;
                    }
                    Err(error) => {
                        eprintln!("[warn] 清理 ICU 临时测试库 {name} 连接失败: {error}");
                    }
                }
            });
        })
        .join();
    }
}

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

    // 所有 22 个托管并发索引必须与 MANAGED_CONCURRENT_INDEXES 规格的 pg_get_indexdef 精确一致。
    for spec in MANAGED_CONCURRENT_INDEXES {
        let actual: Option<(String, bool, bool, String)> = sqlx::query_as(
            "SELECT tbl.relname::text, i.indisunique, i.indisvalid, pg_get_indexdef(i.indexrelid)
             FROM pg_index i
             JOIN pg_class c ON c.oid = i.indexrelid
             JOIN pg_class tbl ON tbl.oid = i.indrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relname = $1",
        )
        .bind(spec.name)
        .fetch_optional(&pool)
        .await
        .unwrap();
        let (tbl, unique, valid, def) =
            actual.unwrap_or_else(|| panic!("缺少预期索引 {}", spec.name));
        assert_eq!(tbl, spec.table);
        assert!(!unique);
        assert!(valid);
        assert_eq!(
            def, spec.expected_def,
            "pg_get_indexdef 与 MANAGED_CONCURRENT_INDEXES 不一致: {}",
            spec.name
        );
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
    const EXPLAIN_SEARCH_TR_AFTER: &str = concat!(
        "EXPLAIN ",
        include_str!("../src/modules/markers/sql/search_translations_after.sql")
    );
    for pattern in ["%jingan%", "%xyzneedle%"] {
        let rows: Vec<(String,)> = sqlx::query_as(EXPLAIN_SEARCH_TR)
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
            text.contains("idx_map_marker_translations_search_trgm"),
            "search_translations.sql ({pattern}) 应命中译文 GIN 三元组索引:\n{text}"
        );

        let after_rows: Vec<(String,)> = sqlx::query_as(EXPLAIN_SEARCH_TR_AFTER)
            .bind(pattern)
            .bind(0_i64)
            .fetch_all(&pool)
            .await
            .unwrap();
        let after_text = after_rows
            .into_iter()
            .map(|(l,)| l)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            after_text.contains("idx_map_marker_translations_search_trgm"),
            "search_translations_after.sql ({pattern}) 应命中译文 GIN 三元组索引:\n{after_text}"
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

    // 3. 已验证 CHECK 约束拦截非法新写入（精确断言 SQLSTATE 23514 与约束名，隔离旧触发器避免误报）。
    let bad_status = sqlx::query(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2, 121.4, 'accessible_toilet', ARRAY['accessible_toilet'], 'bad',
            true, true, 'BOGUS', 'tester', true, 0, now(), now())",
    )
    .execute(&pool)
    .await
    .unwrap_err();
    let bad_status_db = bad_status.as_database_error().unwrap();
    assert_eq!(bad_status_db.code().as_deref(), Some("23514"));
    assert_eq!(
        bad_status_db.constraint(),
        Some("ck_map_markers_review_status")
    );

    let bad_event = sqlx::query(
        "INSERT INTO moderation_events (actor_public_id, actor_username, action, target_kind, target_id)
         VALUES ('u1', 'admin', 'edit', 'bogus_kind', 1)",
    )
    .execute(&pool)
    .await
    .unwrap_err();
    let bad_event_db = bad_event.as_database_error().unwrap();
    assert_eq!(bad_event_db.code().as_deref(), Some("23514"));
    assert_eq!(
        bad_event_db.constraint(),
        Some("ck_moderation_events_target_kind")
    );

    let sample_marker_id: i64 = sqlx::query_scalar("SELECT id FROM map_markers LIMIT 1")
        .fetch_one(&pool)
        .await
        .unwrap();
    for (label, expr) in [
        ("空数组", "ARRAY[]::text[]"),
        (
            "超过 4 项类别数组",
            "ARRAY['baby_room', 'accessible_toilet', 'friendly_clinic', 'self_definition', 'extra_cat']::text[]",
        ),
        ("含 NULL 类别", "ARRAY['baby_room', NULL]::text[]"),
        (
            "非 1-based 下界数组",
            "'[0:1]={baby_room,friendly_clinic}'::text[]",
        ),
        ("二维数组", "ARRAY[['baby_room']]::text[]"),
    ] {
        // 仅在回滚事务内临时关闭同步主类别触发器，确保二维数组等场景不会因触发器读
        // NEW.categories[1] -> NULL 触发 23502 而掩盖真正的 23514 CHECK 约束。
        let mut marker_tx = pool.begin().await.unwrap();
        sqlx::query("ALTER TABLE public.map_markers DISABLE TRIGGER marker_primary_category")
            .execute(&mut *marker_tx)
            .await
            .unwrap();
        let marker_sql = format!(
            "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
                review_status, username, last_edited_by_owner, version, created_at, updated_at)
             VALUES (31.2, 121.4, 'baby_room', {expr}, 'bad-cat',
                true, true, 'APPROVED', 'tester', true, 0, now(), now())"
        );
        let marker_err = sqlx::query(sqlx::AssertSqlSafe(marker_sql))
            .execute(&mut *marker_tx)
            .await
            .expect_err(&format!(
                "map_markers {label} 必须被 ck_map_markers_categories_bounds 拒绝"
            ));
        let marker_db_err = marker_err.as_database_error().unwrap();
        assert_eq!(
            marker_db_err.code().as_deref(),
            Some("23514"),
            "map_markers {label} 应返回 23514 check_violation，实际: {marker_db_err}"
        );
        assert_eq!(
            marker_db_err.constraint(),
            Some("ck_map_markers_categories_bounds"),
            "map_markers {label} 应命中 ck_map_markers_categories_bounds"
        );
        marker_tx.rollback().await.unwrap();

        let mut prop_tx = pool.begin().await.unwrap();
        sqlx::query(
            "ALTER TABLE public.marker_edit_proposals DISABLE TRIGGER proposal_primary_category",
        )
        .execute(&mut *prop_tx)
        .await
        .unwrap();
        let prop_sql = format!(
            "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title,
                category, categories, title, is_public, is_active, status, proposer_username,
                proposer_is_owner, created_at)
             VALUES ({sample_marker_id}, 31.2, 121.4, 'sample', 'baby_room', {expr}, 'bad-prop-cat',
                true, true, 'PENDING', 'tester', true, now())"
        );
        let prop_err = sqlx::query(sqlx::AssertSqlSafe(prop_sql))
            .execute(&mut *prop_tx)
            .await
            .expect_err(&format!(
                "marker_edit_proposals {label} 必须被 ck_marker_edit_proposals_categories_bounds 拒绝"
            ));
        let prop_db_err = prop_err.as_database_error().unwrap();
        assert_eq!(
            prop_db_err.code().as_deref(),
            Some("23514"),
            "marker_edit_proposals {label} 应返回 23514 check_violation，实际: {prop_db_err}"
        );
        assert_eq!(
            prop_db_err.constraint(),
            Some("ck_marker_edit_proposals_categories_bounds"),
            "marker_edit_proposals {label} 应命中 ck_marker_edit_proposals_categories_bounds"
        );
        prop_tx.rollback().await.unwrap();
    }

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
    // 1) 普通 5 分类越界数组（测试 0021 裁剪 + 0016 在途上传兼容）；
    // 2) venue_type 非空且 slots 2..4 含 NULL、第 5 位为 'accessible_toilet' 的合法 0013 点位与编辑提案（测试 null-safe venue 修复）；
    // 3) 显式 id <= 0（id = 0）且 5 分类越界的历史导入点位（测试 0021 无下界首批游标）；
    // 4) 先被 reject、再经 0013 管理员直编恢复 APPROVED、随后又被再次 edit 的点位；
    // 5) 历史 PENDING 经管理员直编（action='edit'）首次通过、随后停用恢复的点位；
    // 6) 历史 PENDING 经编辑提案通过（target_kind='edit', action='approve'）首次通过、随后停用的点位。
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

    sqlx::query(
        "INSERT INTO map_markers (id, lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (0, 31.2305, 121.4705, 'accessible_toilet',
            ARRAY['accessible_toilet','baby_room','friendly_clinic','self_definition','zero_id_extra'],
            '零号历史导入点', true, true, 'APPROVED', 'legacy-u', $1, true, 1, now() - interval '2 days', now() - interval '1 day')",
    )
    .bind(&owner_str)
    .execute(&pool)
    .await
    .unwrap();

    let venue_marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, venue_type, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.231, 121.471, 'baby_room',
            ARRAY['baby_room', NULL, 'friendly_clinic', 'self_definition', 'accessible_toilet'],
            'mall', '0013商场含NULL第5位无障碍', true, true, 'APPROVED', 'legacy-u', $1, true, 1, now() - interval '2 days', now() - interval '1 day')
         RETURNING id",
    )
    .bind(&owner_str)
    .fetch_one(&pool)
    .await
    .unwrap();

    let venue_proposal_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, venue_type, title,
            is_public, is_active, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.231, 121.471, '0013商场含NULL第5位无障碍', 'baby_room',
            ARRAY['baby_room', NULL, 'friendly_clinic', 'self_definition', 'accessible_toilet'],
            'mall', '0013提案含NULL第5位无障碍', true, true, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(venue_marker_id)
    .bind(&owner_str)
    .fetch_one(&pool)
    .await
    .unwrap();

    // P1 尾部 NULL 场景：venue_type='mall' 且前 4 项无 accessible_toilet、第 5 位为 NULL（0013 旧 CHECK 评估为 UNKNOWN 放行）。
    let trailing_null_marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, venue_type, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2315, 121.4715, 'baby_room',
            ARRAY['baby_room', 'friendly_clinic', 'self_definition', 'extra_legacy', NULL],
            'mall', '0013尾部NULL场所点', true, true, 'APPROVED', 'legacy-u', $1, true, 1, now() - interval '2 days', now() - interval '1 day')
         RETURNING id",
    )
    .bind(&owner_str)
    .fetch_one(&pool)
    .await
    .unwrap();

    let trailing_null_proposal_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, venue_type, title,
            is_public, is_active, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.2315, 121.4715, '0013尾部NULL场所点', 'baby_room',
            ARRAY['baby_room', 'friendly_clinic', 'self_definition', 'extra_legacy', NULL],
            'mall', '0013尾部NULL场所提案', true, true, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(trailing_null_marker_id)
    .bind(&owner_str)
    .fetch_one(&pool)
    .await
    .unwrap();

    // 为 5 分类存量点位 marker_id 插入两条 0013 PENDING 编辑提案：
    // - matching_baseline_proposal_id：同时自身带 5 个分类且 base_content 与升级前 5 分类快照一致；
    //   验证 0021 先修提案自身分类（避免触发 0017 NOT VALID CHECK 23514）再同步 base_content，
    //   即使后续发生仅改照片的 version 递增，管理员仍可正常审批通过（不误报 409）；
    // - stale_baseline_proposal_id：升级前 base_marker_version=0 (< version=1) 且 base_content 已过期，
    //   0021 不得误洗白，升级后仍必须返回 409。
    let matching_base_content = json!({
        "category": "accessible_toilet",
        "categories": ["accessible_toilet", "baby_room", "friendly_clinic", "self_definition", "extra_legacy"],
        "opening_hours_note": Value::Null,
        "title": "0013存量点位",
        "description": Value::Null,
        "source_language": "zh",
        "lat": format!("{:016x}", 31.23_f64.to_bits()),
        "lng": format!("{:016x}", 121.47_f64.to_bits()),
        "is_public": true,
        "is_active": true,
        "open_time_start": Value::Null,
        "open_time_end": Value::Null,
        "venue_type": Value::Null,
        "deactivated": false,
        "last_deactivated_version": 0,
    });
    let matching_baseline_proposal_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, base_marker_version, base_content, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.23, 121.47, '0013存量点位', 'accessible_toilet',
            ARRAY['accessible_toilet', 'baby_room', 'friendly_clinic', 'self_definition', 'extra_prop_cat'],
            '0013升级后照片改版本仍可审批', true, true, 1, $3, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(marker_id)
    .bind(&owner_str)
    .bind(&matching_base_content)
    .fetch_one(&pool)
    .await
    .unwrap();

    let mut stale_base_content = matching_base_content.clone();
    stale_base_content["categories"] = json!(["accessible_toilet"]);
    let stale_baseline_proposal_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, base_marker_version, base_content, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.23, 121.47, '0013存量点位', 'accessible_toilet', ARRAY['accessible_toilet'],
            '升级前已过期提案', true, true, 0, $3, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(marker_id)
    .bind(&owner_str)
    .bind(&stale_base_content)
    .fetch_one(&pool)
    .await
    .unwrap();

    // P2 裁剪防洗白场景：点位 v1 为 4 分类（提案在 v1 捕获 4 分类基线），v2 追加了第 5 分类（升级前该提案已 409 过期）；
    // 0021 将点位裁剪回前 4 分类时，必须识别出该提案在升级前已过期并保持 409，绝不得因裁剪重合而误放行。
    let trunc_stale_marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2308, 121.4708, 'accessible_toilet',
            ARRAY['accessible_toilet','baby_room','friendly_clinic','self_definition','extra_v2_added'],
            '0013裁剪防洗白点', true, true, 'APPROVED', 'legacy-u', $1, true, 2, now() - interval '2 days', now() - interval '1 day')
         RETURNING id",
    )
    .bind(&owner_str)
    .fetch_one(&pool)
    .await
    .unwrap();
    let trunc_stale_v1_base = json!({
        "category": "accessible_toilet",
        "categories": ["accessible_toilet", "baby_room", "friendly_clinic", "self_definition"],
        "opening_hours_note": Value::Null,
        "title": "0013裁剪防洗白点",
        "description": Value::Null,
        "source_language": "zh",
        "lat": format!("{:016x}", 31.2308_f64.to_bits()),
        "lng": format!("{:016x}", 121.4708_f64.to_bits()),
        "is_public": true,
        "is_active": true,
        "open_time_start": Value::Null,
        "open_time_end": Value::Null,
        "venue_type": Value::Null,
        "deactivated": false,
        "last_deactivated_version": 0,
    });
    let trunc_stale_proposal_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, base_marker_version, base_content, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.2308, 121.4708, '0013裁剪防洗白点', 'accessible_toilet', ARRAY['accessible_toilet'],
            'v1已过期提案不得因裁剪变有效', true, true, 1, $3, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(trunc_stale_marker_id)
    .bind(&owner_str)
    .bind(&trunc_stale_v1_base)
    .fetch_one(&pool)
    .await
    .unwrap();

    // P2 非 1-based 下界数组：'[0:1]={baby_room,friendly_clinic}' 在 0013 合法（旧触发器取 index 1 存入 category='friendly_clinic'），
    // 0021 规范化为 1-based 时必须保留原主类别 'friendly_clinic' 并可由 SQLx Vec<String> 解码。
    let zero_based_marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2318, 121.4718, 'baby_room', '[0:1]={baby_room,friendly_clinic}'::text[],
            '0013零下界数组点', true, true, 'APPROVED', 'legacy-u', $1, true, 1, now() - interval '2 days', now() - interval '1 day')
         RETURNING id",
    )
    .bind(&owner_str)
    .fetch_one(&pool)
    .await
    .unwrap();
    let zero_based_marker_pre_cat: String =
        sqlx::query_scalar("SELECT category FROM map_markers WHERE id = $1")
            .bind(zero_based_marker_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        zero_based_marker_pre_cat, "friendly_clinic",
        "升级前 0013 旧触发器应将 [0:1] subscript 1 ('friendly_clinic') 存为点位主类别"
    );

    let zero_based_proposal_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.2318, 121.4718, '0013零下界数组点', 'baby_room', '[0:1]={baby_room,friendly_clinic}'::text[],
            '0013零下界数组提案', true, true, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(zero_based_marker_id)
    .bind(&owner_str)
    .fetch_one(&pool)
    .await
    .unwrap();
    let zero_based_prop_pre_cat: String =
        sqlx::query_scalar("SELECT category FROM marker_edit_proposals WHERE id = $1")
            .bind(zero_based_proposal_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        zero_based_prop_pre_cat, "friendly_clinic",
        "升级前 0013 旧触发器应将 [0:1] subscript 1 ('friendly_clinic') 存为提案主类别"
    );

    // P2 负下界超 4 项数组：`[-3:1]={friendly_clinic,self_definition,safe_place,accessible_toilet,baby_room}`，
    // 旧触发器取 subscript 1('baby_room') 存入 category；0021 截断前必须先保留主类别 'baby_room'，不得在裁剪时丢弃。
    let neg_bound_lit =
        "[-3:1]={friendly_clinic,self_definition,safe_place,accessible_toilet,baby_room}";
    let neg_bound_marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, venue_type, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.23182, 121.47182, 'friendly_clinic', $2::text[], 'mall',
            '0013负下界5项点', true, true, 'APPROVED', 'legacy-u', $1, true, 1, now() - interval '2 days', now() - interval '1 day')
         RETURNING id",
    )
    .bind(&owner_str)
    .bind(neg_bound_lit)
    .fetch_one(&pool)
    .await
    .unwrap();
    let neg_bound_marker_pre_cat: String =
        sqlx::query_scalar("SELECT category FROM map_markers WHERE id = $1")
            .bind(neg_bound_marker_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        neg_bound_marker_pre_cat, "baby_room",
        "升级前 0013 旧触发器应将 subscript 1 ('baby_room') 存为点位主类别"
    );

    let neg_bound_proposal_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, venue_type, title,
            is_public, is_active, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.23182, 121.47182, '0013负下界5项点', 'friendly_clinic', $3::text[], 'mall',
            '0013负下界5项提案', true, true, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(neg_bound_marker_id)
    .bind(&owner_str)
    .bind(neg_bound_lit)
    .fetch_one(&pool)
    .await
    .unwrap();
    let neg_bound_prop_pre_cat: String =
        sqlx::query_scalar("SELECT category FROM marker_edit_proposals WHERE id = $1")
            .bind(neg_bound_proposal_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        neg_bound_prop_pre_cat, "baby_room",
        "升级前 0013 旧触发器应将 subscript 1 ('baby_room') 存为提案主类别"
    );

    // P2 合法 0013 `[0:1]={<65字符>, baby_room}`：旧触发器取 index 1('baby_room') 写入 varchar(64)，
    // 0021 重排为 1-based 时不得把 65 字符元素提升到首位触发 varchar(64) 溢出，必须保留主类别 'baby_room'。
    let long_cat_65 = "x".repeat(65);
    let overflow_zero_based_lit = format!("[0:1]={{{long_cat_65},baby_room}}");
    let overflow_zero_based_marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.23185, 121.47185, 'baby_room', $2::text[],
            '0013零下界65字符点', true, true, 'APPROVED', 'legacy-u', $1, true, 1, now() - interval '2 days', now() - interval '1 day')
         RETURNING id",
    )
    .bind(&owner_str)
    .bind(&overflow_zero_based_lit)
    .fetch_one(&pool)
    .await
    .unwrap();
    let overflow_marker_pre_cat: String =
        sqlx::query_scalar("SELECT category FROM map_markers WHERE id = $1")
            .bind(overflow_zero_based_marker_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        overflow_marker_pre_cat, "baby_room",
        "升级前 0013 旧触发器应将 65 字符 [0:1] subscript 1 ('baby_room') 存为点位主类别"
    );

    let overflow_zero_based_proposal_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.23185, 121.47185, '0013零下界65字符点', 'baby_room', $3::text[],
            '0013零下界65字符提案', true, true, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(overflow_zero_based_marker_id)
    .bind(&owner_str)
    .bind(&overflow_zero_based_lit)
    .fetch_one(&pool)
    .await
    .unwrap();
    let overflow_prop_pre_cat: String =
        sqlx::query_scalar("SELECT category FROM marker_edit_proposals WHERE id = $1")
            .bind(overflow_zero_based_proposal_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        overflow_prop_pre_cat, "baby_room",
        "升级前 0013 旧触发器应将 65 字符 [0:1] subscript 1 ('baby_room') 存为提案主类别"
    );

    // P1 Read Committed 并发编辑交错夹具：0021 等待行锁期间，在线事务把旧 5 分类数组改成合法类别并提交，0021 绝不得覆盖。
    let race_repair_marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, venue_type, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2319, 121.4719, 'baby_room',
            ARRAY['baby_room','friendly_clinic','self_definition','extra_legacy','accessible_toilet'],
            'mall', '0021并发编辑竞态点', true, true, 'APPROVED', 'legacy-u', $1, true, 1, now() - interval '2 days', now() - interval '1 day')
         RETURNING id",
    )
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

    // 历史 PENDING 仅凭管理员直编（action='edit'）通过，随后被 deactivate/restore 修改了 updated_at。
    let direct_edit_first_approve_at = chrono::DateTime::parse_from_rfc3339("2026-06-04T09:00:00Z")
        .unwrap()
        .with_timezone(&chrono::Utc);
    let later_restore_at = chrono::DateTime::parse_from_rfc3339("2026-06-05T18:00:00Z")
        .unwrap()
        .with_timezone(&chrono::Utc);
    let pending_approved_by_edit_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2321, 121.4721, 'accessible_toilet', ARRAY['accessible_toilet'],
            '直编首审点', true, true, 'APPROVED', 'legacy-u', $1, false, 3, $2, $3)
         RETURNING id",
    )
    .bind(&owner_str)
    .bind(direct_edit_first_approve_at - chrono::Duration::hours(1))
    .bind(later_restore_at)
    .fetch_one(&pool)
    .await
    .unwrap();
    for (action, ts) in [
        ("edit", direct_edit_first_approve_at),
        ("deactivate", later_restore_at - chrono::Duration::hours(1)),
        ("restore", later_restore_at),
    ] {
        sqlx::query(
            "INSERT INTO moderation_events (created_at, actor_public_id, actor_username, action, target_kind, target_id, marker_id)
             VALUES ($1, 'adm-1', 'admin', $2, 'marker', $3, $3)",
        )
        .bind(ts)
        .bind(action)
        .bind(pending_approved_by_edit_id)
        .execute(&pool)
        .await
        .unwrap();
    }

    // 历史 PENDING 凭编辑提案通过（target_kind='edit', action='approve'）首次通过，随后被停用修改 updated_at。
    let proposal_approve_at = chrono::DateTime::parse_from_rfc3339("2026-06-06T08:30:00Z")
        .unwrap()
        .with_timezone(&chrono::Utc);
    let proposal_later_deact_at = chrono::DateTime::parse_from_rfc3339("2026-06-07T11:00:00Z")
        .unwrap()
        .with_timezone(&chrono::Utc);
    let pending_approved_by_prop_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2322, 121.4722, 'accessible_toilet', ARRAY['accessible_toilet'],
            '提案首审点', true, true, 'APPROVED', 'legacy-u', $1, false, 2, $2, $3)
         RETURNING id",
    )
    .bind(&owner_str)
    .bind(proposal_approve_at - chrono::Duration::hours(1))
    .bind(proposal_later_deact_at)
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO moderation_events (created_at, actor_public_id, actor_username, action, target_kind, target_id, marker_id)
         VALUES ($1, 'adm-1', 'admin', 'approve', 'edit', 9001, $2),
                ($3, 'adm-1', 'admin', 'deactivate', 'marker', $2, $2)",
    )
    .bind(proposal_approve_at)
    .bind(pending_approved_by_prop_id)
    .bind(proposal_later_deact_at)
    .execute(&pool)
    .await
    .unwrap();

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

    // 先推进到 0020（全部短锁 DDL 完成），再用双会话确定性验证 0021 的 FOR UPDATE 防覆盖竞态：
    // 会话 1 先锁住 race_repair_marker_id 并更新为合法新类别 + venue_type='park'（未提交），
    // 会话 2 执行 0021 并在 pg_blocking_pids 确认被会话 1 阻塞后再提交会话 1，确认 0021 不覆盖已提交新值。
    let up_to_20 = Migrator::with_migrations(
        MIGRATOR
            .iter()
            .filter(|m| m.version <= 20)
            .cloned()
            .collect(),
    );
    up_to_20.run(&pool).await.unwrap();

    let mut writer_tx = pool.begin().await.unwrap();
    let writer_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *writer_tx)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE public.map_markers
         SET categories = ARRAY['accessible_toilet', 'friendly_clinic'], venue_type = 'park'
         WHERE id = $1",
    )
    .bind(race_repair_marker_id)
    .execute(&mut *writer_tx)
    .await
    .unwrap();

    let pool_for_21 = pool.clone();
    let run_21_22 = tokio::spawn(async move {
        let up_to_22 = Migrator::with_migrations(
            MIGRATOR
                .iter()
                .filter(|m| m.version <= 22)
                .cloned()
                .collect(),
        );
        up_to_22.run(&pool_for_21).await
    });
    let mut blocked_on_repair_row = false;
    for _ in 0..150 {
        blocked_on_repair_row = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM pg_stat_activity a
                WHERE a.wait_event_type = 'Lock'
                  AND $1 = ANY(pg_blocking_pids(a.pid))
            )",
        )
        .bind(writer_pid)
        .fetch_one(&pool)
        .await
        .unwrap();
        if blocked_on_repair_row {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(
        blocked_on_repair_row,
        "0021 应在 FOR UPDATE 处确定性等待并发在线写入提交"
    );
    writer_tx.commit().await.unwrap();
    run_21_22.await.unwrap().unwrap();

    // 场景 A：同名但定义不符的无关索引（UNIQUE B-tree）——即使 INVALID，migrate::run 也必须硬失败且不得误删！
    let unrelated_err = sqlx::query(
        "CREATE UNIQUE INDEX CONCURRENTLY idx_map_markers_active_location_geom_gist
         ON public.map_markers (user_public_id)",
    )
    .execute(&pool)
    .await;
    assert!(unrelated_err.is_err());
    let mismatch_res = migrate::run(&pool).await;
    assert!(
        matches!(
            mismatch_res,
            Err(MigrationError::IndexDefinitionMismatch { .. })
        ),
        "定义不符的无关索引必须触发 IndexDefinitionMismatch 硬失败，实际: {mismatch_res:?}"
    );
    let unrelated_still_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'idx_map_markers_active_location_geom_gist')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        unrelated_still_exists,
        "migrate::run 绝不得自动删除定义不符的无关索引"
    );
    sqlx::query("DROP INDEX CONCURRENTLY public.idx_map_markers_active_location_geom_gist")
        .execute(&pool)
        .await
        .unwrap();

    // 场景 B：真实中断 0023 的 CREATE INDEX CONCURRENTLY（持 ROW EXCLUSIVE 锁：与 Phase 1 兼容，
    // 但在 Phase 2 等待写事务结束处确定性阻塞，断言 pg_blocking_pids 命中 blocker_pid 后 cancel）。
    let mut blocker_tx = pool.begin().await.unwrap();
    let blocker_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *blocker_tx)
        .await
        .unwrap();
    sqlx::query("LOCK TABLE public.map_markers IN ROW EXCLUSIVE MODE")
        .execute(&mut *blocker_tx)
        .await
        .unwrap();
    let mut build_conn = pool.acquire().await.unwrap().detach();
    let build_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut build_conn)
        .await
        .unwrap();
    let m23_sql = MIGRATOR
        .iter()
        .find(|m| m.version == 23)
        .unwrap()
        .sql
        .clone();
    let build_task = tokio::spawn(async move {
        let res = sqlx::raw_sql(m23_sql).execute(&mut build_conn).await;
        let _ = sqlx::Connection::close(build_conn).await;
        res
    });
    // 等待 Phase 1 写完目录项（indisvalid = false）且构建会话确实被 blocker_pid 阻塞后再取消。
    let mut ready_to_cancel = false;
    for _ in 0..100 {
        ready_to_cancel = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM pg_index i
                JOIN pg_class c ON c.oid = i.indexrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public'
                  AND c.relname = 'idx_map_markers_active_location_geom_gist'
                  AND NOT i.indisvalid
            ) AND ($2 = ANY(pg_blocking_pids($1)))",
        )
        .bind(build_pid)
        .bind(blocker_pid)
        .fetch_one(&pool)
        .await
        .unwrap();
        if ready_to_cancel {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(
        ready_to_cancel,
        "并发建索引应在 Phase 2 被 blocker_pid({blocker_pid}) 确定性阻塞后再取消"
    );
    let _: bool = sqlx::query_scalar("SELECT pg_cancel_backend($1)")
        .bind(build_pid)
        .fetch_one(&pool)
        .await
        .unwrap();
    let build_res = build_task.await.unwrap();
    assert!(build_res.is_err(), "被取消的并发建索引应返回取消错误");
    blocker_tx.rollback().await.unwrap();

    // 场景 B-1：若 _sqlx_migrations 存在脏记录（success=false），migrate::run 必须在历史校验阶段直接失败且不动该索引。
    sqlx::query("UPDATE _sqlx_migrations SET success = false WHERE version = 1")
        .execute(&pool)
        .await
        .unwrap();
    let dirty_res = migrate::run(&pool).await;
    assert!(
        matches!(
            dirty_res,
            Err(MigrationError::Execute(sqlx::migrate::MigrateError::Dirty(
                1
            )))
        ),
        "脏历史必须在索引恢复前被拒绝，实际: {dirty_res:?}"
    );
    let invalid_preserved: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'idx_map_markers_active_location_geom_gist' AND NOT i.indisvalid)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(invalid_preserved, "脏历史被拒绝时不得动用索引恢复");
    sqlx::query("UPDATE _sqlx_migrations SET success = true WHERE version = 1")
        .execute(&pool)
        .await
        .unwrap();

    // 场景 B-2：裸 MIGRATOR.run 遇到精确匹配但 INVALID 的索引必须失败且不记账（在独占物理连接上调用，避免 SQLx 失败时向池泄漏会话锁）。
    let mut raw_conn = pool.acquire().await.unwrap().detach();
    assert!(MIGRATOR.run(&mut raw_conn).await.is_err());
    let _ = sqlx::Connection::close(raw_conn).await;
    let v23_recorded: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM _sqlx_migrations WHERE version = 23)")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(!v23_recorded, "失败的 0023 不得写入 _sqlx_migrations");

    // 场景 C：Window B 中断——0024 的 CREATE INDEX CONCURRENTLY 已成功构建为 VALID，但尚未写入 _sqlx_migrations。
    let m24_sql = MIGRATOR
        .iter()
        .find(|m| m.version == 24)
        .unwrap()
        .sql
        .clone();
    sqlx::raw_sql(m24_sql).execute(&pool).await.unwrap();

    // migrate::run 应同时恢复 0023（精准删 INVALID 后重建）与 0024（校验精确定义后补记账），完成全部迁移！
    migrate::run(&pool).await.unwrap();
    migrate::verify_applied(&pool).await.unwrap();

    // 场景 D（P2-3）：删掉一个已应用的托管索引后，启动校验 verify_applied 必须拒绝启动；重建后恢复通过。
    sqlx::query("DROP INDEX CONCURRENTLY public.idx_users_lower_email")
        .execute(&pool)
        .await
        .unwrap();
    let missing_res = migrate::verify_applied(&pool).await;
    assert!(
        matches!(missing_res, Err(MigrationError::InvalidIndex(ref n)) if n == "idx_users_lower_email"),
        "缺失托管索引时 verify_applied 必须报错，实际: {missing_res:?}"
    );
    let m43_sql = MIGRATOR
        .iter()
        .find(|m| m.version == 43)
        .unwrap()
        .sql
        .clone();
    sqlx::raw_sql(m43_sql).execute(&pool).await.unwrap();
    migrate::verify_applied(&pool).await.unwrap();

    // 场景 E（P2）：在独立 0013 数据库上以 quote_all_identifiers = on 会话从 0013 完整升级到 0044 并通过 verify_applied（覆盖 0016 与 migrate.rs）。
    let quoted_temp = TempDatabase::create().await;
    let quoted_pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .after_connect(|conn, _| {
            Box::pin(async move {
                sqlx::query("SET quote_all_identifiers = on")
                    .execute(conn)
                    .await?;
                Ok(())
            })
        })
        .connect(quoted_temp.url())
        .await
        .unwrap();
    up_to_13.run(&quoted_pool).await.unwrap();
    migrate::run(&quoted_pool).await.unwrap();
    migrate::verify_applied(&quoted_pool).await.unwrap();
    quoted_pool.close().await;
    drop(quoted_temp);

    // 场景 F（P2）：当 postgis 与 pg_trgm 均预先安装在非 public 的 extensions schema 且库/角色使用默认 search_path 时，
    // 生产维护池、生产服务池的迁移、Window-B 恢复、启动校验与未缓存视口/查重/检索 HTTP 请求均必须全部通过。
    let ext_temp = TempDatabase::create().await;
    let ext_raw_pool = ext_temp.connect_pool().await;
    sqlx::query("CREATE SCHEMA extensions")
        .execute(&ext_raw_pool)
        .await
        .unwrap();
    sqlx::query("CREATE EXTENSION postgis SCHEMA extensions")
        .execute(&ext_raw_pool)
        .await
        .unwrap();
    sqlx::query("CREATE EXTENSION pg_trgm SCHEMA extensions")
        .execute(&ext_raw_pool)
        .await
        .unwrap();
    let ext_cfg = Config::new(ext_temp.url(), test_redis_url());
    let ext_maint_pool = db::connect_maintenance_pool(&ext_cfg).await.unwrap();
    let ext_serve_pool = db::connect_serve_pool(&ext_cfg).await.unwrap();
    up_to_13.run(&ext_maint_pool).await.unwrap();
    migrate::run(&ext_maint_pool).await.unwrap();
    migrate::verify_applied(&ext_serve_pool).await.unwrap();
    // 模拟 0023（使用 extensions.geometry）与 0026（使用 extensions.gin_trgm_ops）Window-B 中断，验证恢复逻辑解析 extensions schema。
    sqlx::query("DELETE FROM _sqlx_migrations WHERE version IN (23, 26)")
        .execute(&ext_maint_pool)
        .await
        .unwrap();
    migrate::run(&ext_maint_pool).await.unwrap();
    migrate::verify_applied(&ext_serve_pool).await.unwrap();
    // 裸默认 search_path 连接（未配 after_connect）执行启动校验同样必须通过。
    migrate::verify_applied(&ext_raw_pool).await.unwrap();
    let ext_marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.23, 121.47, 'accessible_toilet', ARRAY['accessible_toilet'], 'extensions-postgis-marker',
            true, true, 'APPROVED', 'ext-u', 'ext-u-id', true, 0, now(), now())
         RETURNING id",
    )
    .fetch_one(&ext_serve_pool)
    .await
    .unwrap();
    ext_maint_pool.close().await;
    ext_raw_pool.close().await;
    let ext_env = TestEnv::from_existing(ext_temp, ext_serve_pool, |cfg| {
        cfg.marker_cache_enabled = false;
    })
    .await;
    for uri in [
        "/api/markers/viewport?minLat=31.2&maxLat=31.3&minLng=121.4&maxLng=121.5",
        "/api/markers/viewport?minLat=31.2&maxLat=31.3&minLng=121.4&maxLng=121.5&categories=accessible_toilet",
        "/api/markers/nearby?lat=31.23&lng=121.47&radius=500&category=accessible_toilet",
        "/api/markers/nearby-duplicates?lat=31.23&lng=121.47&radius=50",
        "/api/markers/search?q=extensions-postgis",
    ] {
        let (status, _, body) = ext_env.send_raw(Method::GET, uri, None, vec![], None).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "非 public extensions schema 下服务请求失败 ({uri}): {}",
            String::from_utf8_lossy(&body)
        );
        assert!(
            parse_json(&body)
                .as_array()
                .unwrap()
                .iter()
                .any(|m| m["id"] == ext_marker_id),
            "非 public extensions schema 下 {uri} 应命中已插入点位"
        );
    }
    ext_env.pool.close().await;
    drop(ext_env);
    pool.close().await;

    let pool = temp.connect_pool().await;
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

    let zero_id_cats: Vec<String> =
        sqlx::query_scalar("SELECT categories FROM map_markers WHERE id = 0")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        zero_id_cats.len(),
        4,
        "显式导入的 id = 0 行也必须被 0021 修复"
    );

    // 通过真实生产查询（解码 Vec<String>）读取修复后的点位与提案，验证零 NULL 残留且全部 4 个真实类别均被保留。
    let repo = MarkerRepository::new(pool.clone());
    let repaired_venue_marker = repo
        .find_by_id(venue_marker_id)
        .await
        .unwrap()
        .expect("应能通过生产查询解码修复后的含 NULL 场所点位");
    assert_eq!(
        repaired_venue_marker.categories,
        vec![
            "baby_room".to_string(),
            "friendly_clinic".to_string(),
            "self_definition".to_string(),
            "accessible_toilet".to_string(),
        ]
    );
    assert_eq!(repaired_venue_marker.venue_type.as_deref(), Some("mall"));

    let repaired_trailing_marker = repo
        .find_by_id(trailing_null_marker_id)
        .await
        .unwrap()
        .expect("应能通过生产查询解码尾部 NULL 场所点位");
    assert_eq!(
        repaired_trailing_marker.categories,
        vec![
            "baby_room".to_string(),
            "friendly_clinic".to_string(),
            "self_definition".to_string(),
            "extra_legacy".to_string(),
        ]
    );
    assert_eq!(
        repaired_trailing_marker.venue_type, None,
        "清洗尾部 NULL 后不含 accessible_toilet 的场所标签必须被同步置空"
    );

    let write_svc = MarkerWriteService::new(
        pool.clone(),
        MarkerCache::new(connect_redis().await, false, unique_cache_namespace()),
    );
    let pending_edits = write_svc
        .pending_edit_proposals(&Actor::new("adm-check", "adm-check", true))
        .await
        .unwrap();
    let repaired_venue_prop = pending_edits
        .iter()
        .find(|p| p.id == venue_proposal_id)
        .expect("应能通过生产 pending_edit_proposals 查询解码修复后的含 NULL 提案");
    assert_eq!(
        repaired_venue_prop.categories,
        vec![
            "baby_room".to_string(),
            "friendly_clinic".to_string(),
            "self_definition".to_string(),
            "accessible_toilet".to_string(),
        ]
    );
    assert_eq!(repaired_venue_prop.venue_type.as_deref(), Some("mall"));

    let repaired_trailing_prop = pending_edits
        .iter()
        .find(|p| p.id == trailing_null_proposal_id)
        .expect("应能通过生产 pending_edit_proposals 查询解码尾部 NULL 提案");
    assert_eq!(repaired_trailing_prop.categories.len(), 4);
    assert_eq!(repaired_trailing_prop.venue_type, None);

    // 验证 0-based 数组在 0021 规范化后保留原主类别（friendly_clinic）且可被生产 Vec<String> 查询正常解码。
    let repaired_zero_based_marker = repo
        .find_by_id(zero_based_marker_id)
        .await
        .unwrap()
        .expect("应能通过生产查询解码规范化后的 0-based 点位");
    assert_eq!(repaired_zero_based_marker.category, "friendly_clinic");
    assert_eq!(
        repaired_zero_based_marker.categories,
        vec!["friendly_clinic".to_string(), "baby_room".to_string()]
    );
    let repaired_zero_based_prop = pending_edits
        .iter()
        .find(|p| p.id == zero_based_proposal_id)
        .expect("应能通过生产查询解码规范化后的 0-based 提案");
    assert_eq!(repaired_zero_based_prop.category, "friendly_clinic");
    assert_eq!(
        repaired_zero_based_prop.categories,
        vec!["friendly_clinic".to_string(), "baby_room".to_string()]
    );

    // 验证负下界 5 项数组 `[-3:1]={..., accessible_toilet, baby_room}` 截断后同时保留原主类别 'baby_room' 与场所对应的 'accessible_toilet'。
    let repaired_neg_bound_marker = repo
        .find_by_id(neg_bound_marker_id)
        .await
        .unwrap()
        .expect("应能通过生产查询解码规范化后的负下界 5 项点位");
    assert_eq!(repaired_neg_bound_marker.category, "baby_room");
    assert_eq!(
        repaired_neg_bound_marker.categories,
        vec![
            "baby_room".to_string(),
            "friendly_clinic".to_string(),
            "self_definition".to_string(),
            "accessible_toilet".to_string(),
        ]
    );
    assert_eq!(
        repaired_neg_bound_marker.venue_type.as_deref(),
        Some("mall")
    );
    let repaired_neg_bound_prop = pending_edits
        .iter()
        .find(|p| p.id == neg_bound_proposal_id)
        .expect("应能通过生产查询解码规范化后的负下界 5 项提案");
    assert_eq!(repaired_neg_bound_prop.category, "baby_room");
    assert_eq!(
        repaired_neg_bound_prop.categories,
        vec![
            "baby_room".to_string(),
            "friendly_clinic".to_string(),
            "self_definition".to_string(),
            "accessible_toilet".to_string(),
        ]
    );
    assert_eq!(repaired_neg_bound_prop.venue_type.as_deref(), Some("mall"));

    // 验证 `[0:1]={<65字符>, baby_room}` 升级不溢出且保留 'baby_room' 为主类别。
    let repaired_overflow_marker = repo
        .find_by_id(overflow_zero_based_marker_id)
        .await
        .unwrap()
        .expect("应能通过生产查询解码规范化后的 65 字符零下界点位");
    assert_eq!(repaired_overflow_marker.category, "baby_room");
    assert_eq!(
        repaired_overflow_marker.categories,
        vec!["baby_room".to_string(), long_cat_65.clone()]
    );
    let repaired_overflow_prop = pending_edits
        .iter()
        .find(|p| p.id == overflow_zero_based_proposal_id)
        .expect("应能通过生产查询解码规范化后的 65 字符零下界提案");
    assert_eq!(repaired_overflow_prop.category, "baby_room");
    assert_eq!(
        repaired_overflow_prop.categories,
        vec!["baby_room".to_string(), long_cat_65]
    );
    // 验证管理端 EditProposalDto 同样按 normalize_category_read 规范化历史 65 字符次分类，
    // 防止前端 4 值枚举解析因单条历史提案而拒绝整个待审队列。
    let overflow_prop_dto = EditProposalDto::from(repaired_overflow_prop.clone());
    assert_eq!(overflow_prop_dto.category, "baby_room");
    assert_eq!(
        overflow_prop_dto.categories,
        vec!["baby_room".to_string(), "self_definition".to_string()]
    );

    // 验证 0021 修复 marker_id 类别时已同步更新匹配旧快照的 PENDING 提案 base_content：
    // 模拟仅改照片递增 marker_id.version 后，原匹配的提案（自身也曾有 5 项分类并已被步骤 1 修复为 4 项）
    // 在 pending_edit_proposals 中返回 base_content_current=true 且仍可审批通过；
    // 原已过期提案与裁剪碰撞的 v1 过期提案均返回 base_content_current=false 且审批返回 409 Conflict。
    sqlx::query(
        "UPDATE map_markers SET mark_image = '/uploads/markers/photo_bump.jpg', version = version + 1 WHERE id = $1",
    )
    .bind(marker_id)
    .execute(&pool)
    .await
    .unwrap();
    let check_admin = Actor::new("adm-check", "adm-check", true);
    let post_bump_edits = write_svc
        .pending_edit_proposals(&check_admin)
        .await
        .unwrap();
    let matching_row = post_bump_edits
        .iter()
        .find(|p| p.id == matching_baseline_proposal_id)
        .expect("应能查到同步后的匹配提案");
    assert_eq!(matching_row.categories.len(), 4);
    assert_eq!(matching_row.current_marker_version, 2);
    assert!(
        matching_row.base_content_current,
        "照片递增版本后，0021 已同步基线的提案必须由服务端标记 base_content_current=true"
    );
    let stale_row = post_bump_edits
        .iter()
        .find(|p| p.id == stale_baseline_proposal_id)
        .expect("应能查到原过期提案");
    assert!(!stale_row.base_content_current);
    let trunc_stale_row = post_bump_edits
        .iter()
        .find(|p| p.id == trunc_stale_proposal_id)
        .expect("应能查到裁剪防洗白提案");
    assert!(
        !trunc_stale_row.base_content_current,
        "点位裁剪回 4 项后，原本 v1 过期的提案必须仍标记 base_content_current=false"
    );

    let stale_res = write_svc
        .approve_edit_proposal(&check_admin, stale_baseline_proposal_id)
        .await;
    assert!(
        matches!(stale_res, Err(WriteError::Conflict(_))),
        "升级前已过期的提案必须继续返回 409，实际: {stale_res:?}"
    );
    let trunc_stale_res = write_svc
        .approve_edit_proposal(&check_admin, trunc_stale_proposal_id)
        .await;
    assert!(
        matches!(trunc_stale_res, Err(WriteError::Conflict(_))),
        "裁剪后意外与新快照重合的 v1 过期提案必须保持 409，实际: {trunc_stale_res:?}"
    );
    let approved_after_photo_bump = write_svc
        .approve_edit_proposal(&check_admin, matching_baseline_proposal_id)
        .await
        .expect("0021 同步基线后，仅改照片递增版本不得令原本有效的编辑提案误报 409");
    assert_eq!(
        approved_after_photo_bump.title,
        "0013升级后照片改版本仍可审批"
    );

    // 场景 G（P1/P2/P3）：0021 多页中断重试 + 中断窗口防裁剪误审批回归——
    // 1) 为 retry_marker_id（5 分类 v1）插入 1,001 条匹配基线的 PENDING 提案，
    //    同时为 retry_trunc_marker_id（5 分类 v2）插入一条 v1 4 分类过期提案（Case B）；
    // 2) 锁住第 1,001 条提案并给 0021 设置短 lock_timeout：
    //    - 步骤 1.5 在修改任何点位前已置空 Case B 过期提案的 base_content；
    //    - 步骤 2 修复两条点位并持久化暂存表；
    //    - 步骤 3 第 1 页（1,000 条）提交并持久化 last_proposal_id = 第 1,000 条提案 ID；
    //    - 步骤 3 第 2 页在第 1,001 条提案的 FOR UPDATE 上命中 55P03 中断；
    // 3) 在中断窗口内（重跑迁移前）尝试审批 Case B 过期提案（模拟在线 0013 实例）必须立刻返回 409 Conflict，
    //    同时验证游标表已持久化第 1 页游标、第 1 条已更新而第 1,001 条尚未更新；
    // 4) 释放阻塞锁并重跑 migrate::run 后，两张暂存表均被清理，照片递增 version 后第 1,001 条仍标记
    //    base_content_current=true 且审批通过；此外驳回点位后其待审编辑提案必须标记 base_content_current=false。
    let retry_temp = TempDatabase::create().await;
    let retry_pool = retry_temp.connect_pool().await;
    up_to_13.run(&retry_pool).await.unwrap();
    let retry_marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.24, 121.48, 'accessible_toilet',
            ARRAY['accessible_toilet','baby_room','friendly_clinic','self_definition','extra_retry'],
            '0021重试点位', true, true, 'APPROVED', 'legacy-u', $1, true, 1, now() - interval '2 days', now() - interval '1 day')
         RETURNING id",
    )
    .bind(&owner_str)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    let retry_base_content = json!({
        "category": "accessible_toilet",
        "categories": ["accessible_toilet", "baby_room", "friendly_clinic", "self_definition", "extra_retry"],
        "opening_hours_note": Value::Null,
        "title": "0021重试点位",
        "description": Value::Null,
        "source_language": "zh",
        "lat": format!("{:016x}", 31.24_f64.to_bits()),
        "lng": format!("{:016x}", 121.48_f64.to_bits()),
        "is_public": true,
        "is_active": true,
        "open_time_start": Value::Null,
        "open_time_end": Value::Null,
        "venue_type": Value::Null,
        "deactivated": false,
        "last_deactivated_version": 0,
    });
    let retry_prop_ids: Vec<i64> = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, base_marker_version, base_content, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         SELECT $1, 31.24, 121.48, '0021重试点位', 'accessible_toilet', ARRAY['accessible_toilet', 'baby_room'],
            '0021分页重试提案-' || g::text, true, true, 1, $3, 'PENDING', 'legacy-u', $2, true, now()
         FROM generate_series(1, 1001) AS g
         RETURNING id",
    )
    .bind(retry_marker_id)
    .bind(&owner_str)
    .bind(&retry_base_content)
    .fetch_all(&retry_pool)
    .await
    .unwrap();
    assert_eq!(retry_prop_ids.len(), 1001);
    let retry_prop_first = retry_prop_ids[0];
    let retry_prop_1000 = retry_prop_ids[999];
    let retry_prop_1001 = retry_prop_ids[1000];

    let retry_trunc_marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.241, 121.481, 'accessible_toilet',
            ARRAY['accessible_toilet','baby_room','friendly_clinic','self_definition','extra_v2_window'],
            '0021中断窗口防洗白点', true, true, 'APPROVED', 'legacy-u', $1, true, 2, now() - interval '2 days', now() - interval '1 day')
         RETURNING id",
    )
    .bind(&owner_str)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    let retry_trunc_v1_base = json!({
        "category": "accessible_toilet",
        "categories": ["accessible_toilet", "baby_room", "friendly_clinic", "self_definition"],
        "opening_hours_note": Value::Null,
        "title": "0021中断窗口防洗白点",
        "description": Value::Null,
        "source_language": "zh",
        "lat": format!("{:016x}", 31.241_f64.to_bits()),
        "lng": format!("{:016x}", 121.481_f64.to_bits()),
        "is_public": true,
        "is_active": true,
        "open_time_start": Value::Null,
        "open_time_end": Value::Null,
        "venue_type": Value::Null,
        "deactivated": false,
        "last_deactivated_version": 0,
    });
    let retry_trunc_prop_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, base_marker_version, base_content, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.241, 121.481, '0021中断窗口防洗白点', 'accessible_toilet', ARRAY['accessible_toilet'],
            '中断窗口内不得误审批', true, true, 1, $3, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(retry_trunc_marker_id)
    .bind(&owner_str)
    .bind(&retry_trunc_v1_base)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    // P1 混合大小写 'pending' Case B 提案（自身 categories 合法、status='pending'）：
    // 步骤 1 必须先将其规范化为 'PENDING'，步骤 1.5 再置空其 base_content，
    // 确保即便在步骤 2 提交后的中断窗口内，旧 0013 实例（eq_ignore_ascii_case）也绝不能审批通过，且 0022 验证通过。
    let retry_mixed_case_trunc_prop_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, base_marker_version, base_content, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.241, 121.481, '0021中断窗口防洗白点', 'accessible_toilet', ARRAY['accessible_toilet'],
            '混合大小写pending中断窗口不得误审批', true, true, 1, $3, 'pending', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(retry_trunc_marker_id)
    .bind(&owner_str)
    .bind(&retry_trunc_v1_base)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    // P2 历史导入 Case B（base_marker_version=3 > m.version=2）：升级前审批返回 409，
    // 步骤 1.5 必须使用与审批守卫一致的 `base_marker_version <> m.version` 置空其 base_content，
    // 确保步骤 2 裁剪后（含中断窗口及迁移完成后）绝不可因裁剪重合而被误审批。
    let retry_higher_ver_trunc_prop_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, base_marker_version, base_content, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.241, 121.481, '0021中断窗口防洗白点', 'accessible_toilet', ARRAY['accessible_toilet'],
            '高基线版本v3对v2点位不得误审批', true, true, 3, $3, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(retry_trunc_marker_id)
    .bind(&owner_str)
    .bind(&retry_trunc_v1_base)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    // P2-R14：0008 对 base_marker_version <> m.version 的历史导入提案留空 base_content（IS NULL），
    // 且底层点位类别数组本身合法（version=2）而提案 base_marker_version=3；步骤 1.5 同样必须置空其
    // base_marker_version，防止后续编辑将点位推到 version=3 后凭版本号相等误审批覆盖新标题。
    let valid_v2_marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.242, 121.482, 'baby_room', ARRAY['baby_room'],
            '合法类别v2点位', true, true, 'APPROVED', 'legacy-u', $1, true, 2, now() - interval '2 days', now() - interval '1 day')
         RETURNING id",
    )
    .bind(&owner_str)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    let retry_higher_ver_null_base_prop_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, base_marker_version, base_content, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.242, 121.482, '合法类别v2点位', 'baby_room', ARRAY['baby_room'],
            '0008留空base_content且高基线v3提案', true, true, 3, NULL, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(valid_v2_marker_id)
    .bind(&owner_str)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    // P2-R15：即便 base_content 的 category/categories/venue_type 与当前 v2 点位完全一致，但 title 已过期且
    // base_marker_version=3 > m.version=2，步骤 1.5 也必须无条件置空 base_marker_version 与 base_content，
    // 防止点位升级到 v3 后凭版本相等绕过完整快照比对。
    let higher_ver_matching_cat_old_title_base = json!({
        "category": "baby_room",
        "categories": ["baby_room"],
        "opening_hours_note": Value::Null,
        "title": "过期的历史旧标题",
        "description": Value::Null,
        "source_language": "zh",
        "lat": format!("{:016x}", 31.242_f64.to_bits()),
        "lng": format!("{:016x}", 121.482_f64.to_bits()),
        "is_public": true,
        "is_active": true,
        "open_time_start": Value::Null,
        "open_time_end": Value::Null,
        "venue_type": Value::Null,
        "deactivated": false,
        "last_deactivated_version": 0,
    });
    let retry_higher_ver_matching_cat_old_title_prop_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, base_marker_version, base_content, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.242, 121.482, '合法类别v2点位', 'baby_room', ARRAY['baby_room'],
            '类别重合但标题过期的高基线v3提案', true, true, 3, $3, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(valid_v2_marker_id)
    .bind(&owner_str)
    .bind(&higher_ver_matching_cat_old_title_base)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    // P2-R16：模拟 0013 实例在 0021 步骤 1.5 分批扫描间隙，已把原本 v2 的点位编辑升级至 v3（标题已变），
    // 使原先 base_marker_version=3、base_content 带旧标题的提案在 0021 扫描时恰好满足 base_marker_version = m.version；
    // 步骤 1.5a 必须识别完整 base_content 快照不符并置空其基线，防止 0013 或后续审批凭版本号相等放过。
    let raced_v3_marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, source_language, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, deactivated, last_deactivated_version, created_at, updated_at)
         VALUES (31.243, 121.483, 'baby_room', ARRAY['baby_room'], '0013并发升级后新标题', 'zh', true, true,
            'APPROVED', 'legacy-u', $1, false, 3, false, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner_str)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    let raced_v3_old_title_base = json!({
        "category": "baby_room",
        "categories": ["baby_room"],
        "opening_hours_note": Value::Null,
        "title": "0013并发升级前旧标题",
        "description": Value::Null,
        "source_language": "zh",
        "lat": format!("{:016x}", 31.243_f64.to_bits()),
        "lng": format!("{:016x}", 121.483_f64.to_bits()),
        "is_public": true,
        "is_active": true,
        "open_time_start": Value::Null,
        "open_time_end": Value::Null,
        "venue_type": Value::Null,
        "deactivated": false,
        "last_deactivated_version": 0,
    });
    let retry_raced_v3_prop_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, base_marker_version, base_content, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.243, 121.483, '0013并发升级前旧标题', 'baby_room', ARRAY['baby_room'],
            '0013分批并发升v3后被步骤1.5a捕获的旧快照提案', true, true, 3, $3, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(raced_v3_marker_id)
    .bind(&owner_str)
    .bind(&raced_v3_old_title_base)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    up_to_20.run(&retry_pool).await.unwrap();

    // 锁住第 1,001 条提案并给 0021 设置短 lock_timeout：
    // 步骤 1.5、步骤 2 与步骤 3 第 1 页（1,000 条）均成功提交，步骤 3 第 2 页在第 1,001 条上命中 55P03 中断。
    let mut prop_blocker = retry_pool.begin().await.unwrap();
    let _: i64 =
        sqlx::query_scalar("SELECT id FROM marker_edit_proposals WHERE id = $1 FOR UPDATE")
            .bind(retry_prop_1001)
            .fetch_one(&mut *prop_blocker)
            .await
            .unwrap();
    let mut m21_conn = retry_pool.acquire().await.unwrap().detach();
    sqlx::query("SET lock_timeout = '200ms'")
        .execute(&mut m21_conn)
        .await
        .unwrap();
    let m21_sql = MIGRATOR
        .iter()
        .find(|m| m.version == 21)
        .unwrap()
        .sql
        .clone();
    let m21_err = sqlx::raw_sql(m21_sql)
        .execute(&mut m21_conn)
        .await
        .expect_err("步骤 3 第 2 页在提案 #1001 被锁定时应触发 55P03 中断");
    assert_eq!(
        m21_err
            .as_database_error()
            .and_then(|e| e.code())
            .as_deref(),
        Some("55P03"),
        "应精确触发 lock_not_available(55P03)，实际: {m21_err}"
    );
    let _ = sqlx::Connection::close(m21_conn).await;

    // 中断窗口内（尚未重跑迁移）：
    // 1) 在线 0013 实例尝试审批已被步骤 2 裁剪点位的 Case B 过期提案，必须立刻返回 409 Conflict！
    let retry_write = MarkerWriteService::new(
        retry_pool.clone(),
        MarkerCache::new(connect_redis().await, false, unique_cache_namespace()),
    );
    let mid_window_approve = retry_write
        .approve_edit_proposal(&check_admin, retry_trunc_prop_id)
        .await;
    assert!(
        matches!(mid_window_approve, Err(WriteError::Conflict(_))),
        "步骤 2 提交后的中断窗口内，Case B 过期提案也必须立刻拒绝审批（409），实际: {mid_window_approve:?}"
    );
    let mid_window_mixed_case_approve = retry_write
        .approve_edit_proposal(&check_admin, retry_mixed_case_trunc_prop_id)
        .await;
    assert!(
        matches!(mid_window_mixed_case_approve, Err(WriteError::Conflict(_))),
        "步骤 2 提交后的中断窗口内，原混合大小写 'pending' 的 Case B 过期提案也必须立刻返回 409，实际: {mid_window_mixed_case_approve:?}"
    );
    let mid_window_higher_ver_approve = retry_write
        .approve_edit_proposal(&check_admin, retry_higher_ver_trunc_prop_id)
        .await;
    assert!(
        matches!(mid_window_higher_ver_approve, Err(WriteError::Conflict(_))),
        "步骤 2 提交后的中断窗口内，base_marker_version=3 > m.version=2 的 Case B 提案也必须立刻返回 409，实际: {mid_window_higher_ver_approve:?}"
    );
    // 2) 游标表已持久记录第 1 页游标 = 第 1,000 条提案 ID；第 1 条已同步为 4 项，第 1,001 条仍为 5 项。
    let persisted_cursor: Option<i64> =
        sqlx::query_scalar("SELECT last_proposal_id FROM public._lycoris_0021_cursor WHERE id = 1")
            .fetch_one(&retry_pool)
            .await
            .unwrap();
    assert_eq!(
        persisted_cursor,
        Some(retry_prop_1000),
        "第 1 页提交后必须在 _lycoris_0021_cursor 持久保存第 1,000 条提案 ID 游标"
    );
    let first_prop_base_len: i32 = sqlx::query_scalar(
        "SELECT jsonb_array_length(base_content->'categories') FROM marker_edit_proposals WHERE id = $1",
    )
    .bind(retry_prop_first)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    assert_eq!(first_prop_base_len, 4);
    let last_prop_base_len: i32 = sqlx::query_scalar(
        "SELECT jsonb_array_length(base_content->'categories') FROM marker_edit_proposals WHERE id = $1",
    )
    .bind(retry_prop_1001)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    assert_eq!(last_prop_base_len, 5);

    // 释放阻塞锁后重跑 migrate::run：从持久化游标续跑处理第 1,001 条并清理两张内部暂存表。
    prop_blocker.rollback().await.unwrap();
    migrate::run(&retry_pool).await.unwrap();
    migrate::verify_applied(&retry_pool).await.unwrap();
    let staging_dropped: bool = sqlx::query_scalar(
        "SELECT pg_catalog.to_regclass('public._lycoris_0021_marker_repairs') IS NULL
            AND pg_catalog.to_regclass('public._lycoris_0021_cursor') IS NULL",
    )
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    assert!(staging_dropped, "0021 完成后必须清理暂存表与游标表");
    let final_1001_base_len: i32 = sqlx::query_scalar(
        "SELECT jsonb_array_length(base_content->'categories') FROM marker_edit_proposals WHERE id = $1",
    )
    .bind(retry_prop_1001)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    assert_eq!(final_1001_base_len, 4);

    sqlx::query(
        "UPDATE map_markers SET mark_image = '/uploads/markers/retry_photo.jpg', version = version + 1 WHERE id = $1",
    )
    .bind(retry_marker_id)
    .execute(&retry_pool)
    .await
    .unwrap();
    let retry_pending = retry_write
        .pending_edit_proposals(&check_admin)
        .await
        .unwrap();
    let retry_row = retry_pending
        .iter()
        .find(|p| p.id == retry_prop_1001)
        .expect("重试后应查到第 1,001 条待审提案");
    assert!(retry_row.base_content_current);
    assert_eq!(retry_row.current_marker_version, 2);
    // 严格隔离验证底层点位 REJECTED 门禁：
    // 先断言未改动任何内容字段前的 retry_prop_first 为 base_content_current=true，
    // 随后仅将点位 review_status 改为 'REJECTED' 并递增 version（内容快照完全未变），
    // 再断言同一条 retry_prop_first 立刻变为 base_content_current=false（移除 SQL 门禁必失败）。
    let pre_reject_first = retry_pending
        .iter()
        .find(|p| p.id == retry_prop_first)
        .expect("驳回前应查到第 1 条待审提案");
    assert!(
        pre_reject_first.base_content_current,
        "驳回底层点位前，同一条 retry_prop_first 必须先确认 base_content_current=true"
    );
    sqlx::query(
        "UPDATE map_markers SET review_status = 'REJECTED', version = version + 1 WHERE id = $1",
    )
    .bind(retry_marker_id)
    .execute(&retry_pool)
    .await
    .unwrap();
    let after_reject_pending = retry_write
        .pending_edit_proposals(&check_admin)
        .await
        .unwrap();
    let rejected_marker_prop = after_reject_pending
        .iter()
        .find(|p| p.id == retry_prop_first)
        .expect("驳回点位后待审提案仍需留在列表以便管理员驳回");
    assert!(
        !rejected_marker_prop.base_content_current,
        "仅变更底层点位 review_status='REJECTED'（内容快照不变）后，同一条提案必须标记 base_content_current=false"
    );
    // 恢复点位为 APPROVED（内容仍未改）后，第 1,001 条提案依然可通过（同时验证照片+游标续跑端到端闭环）。
    sqlx::query(
        "UPDATE map_markers SET review_status = 'APPROVED', version = version + 1 WHERE id = $1",
    )
    .bind(retry_marker_id)
    .execute(&retry_pool)
    .await
    .unwrap();
    // 进一步模拟点位标题在迁移完成后被管理员修改，版本号从 2 递增到 3（追上原提案的 base_marker_version=3）：
    // 步骤 1.5 已同时置空 base_marker_version 与 base_content，因此该提案必须继续标记
    // base_content_current=false 且审批返回 409，绝不可借版本号巧合覆盖新标题。
    sqlx::query(
        "UPDATE map_markers SET title = '迁移后管理员新标题', version = version + 1 WHERE id IN ($1, $2)",
    )
    .bind(retry_trunc_marker_id)
    .bind(valid_v2_marker_id)
    .execute(&retry_pool)
    .await
    .unwrap();
    let after_v3_pending = retry_write
        .pending_edit_proposals(&check_admin)
        .await
        .unwrap();
    for prop_id in [
        retry_higher_ver_trunc_prop_id,
        retry_higher_ver_null_base_prop_id,
        retry_higher_ver_matching_cat_old_title_prop_id,
        retry_raced_v3_prop_id,
    ] {
        let row = after_v3_pending
            .iter()
            .find(|p| p.id == prop_id)
            .expect("应能查到被步骤 1.5 置空的原 v3 提案");
        assert_eq!(row.base_marker_version, None);
        assert_eq!(row.current_marker_version, 3);
        assert!(
            !row.base_content_current,
            "点位版本追上原 base_marker_version=3 后，被步骤 1.5 失效的提案 {prop_id} 仍必须标记 base_content_current=false"
        );
        let res = retry_write
            .approve_edit_proposal(&check_admin, prop_id)
            .await;
        assert!(
            matches!(res, Err(WriteError::Conflict(_))),
            "点位版本递增至 3 后，原 base_marker_version=3 提案 {prop_id} 仍必须返回 409，实际: {res:?}"
        );
    }
    // P2-R16 运行时守卫验证（不依赖 0021 清理）：
    // 1) base_marker_version == m.version(3) 但 base_content 标题过期 -> list_pending_edits 与审批均必须拒绝（409）；
    // 2) base_marker_version(4) > m.version(3) 即使 base_content 恰好与当前 v3 内容一致 -> 也必须拒绝（409）。
    let runtime_equal_ver_obsolete_prop_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, base_marker_version, base_content, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.242, 121.482, '过期的历史旧标题', 'baby_room', ARRAY['baby_room'],
            '运行时版本相等但快照过期提案', true, true, 3, $3, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(valid_v2_marker_id)
    .bind(&owner_str)
    .bind(&higher_ver_matching_cat_old_title_base)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    let mut matching_v3_base = higher_ver_matching_cat_old_title_base.clone();
    matching_v3_base["title"] = json!("迁移后管理员新标题");
    let runtime_future_ver_matching_prop_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, base_marker_version, base_content, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.242, 121.482, '迁移后管理员新标题', 'baby_room', ARRAY['baby_room'],
            '运行时未来版本号提案', true, true, 4, $3, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(valid_v2_marker_id)
    .bind(&owner_str)
    .bind(&matching_v3_base)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    let runtime_null_base_equal_ver_prop_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title, category, categories, title,
            is_public, is_active, base_marker_version, base_content, status, proposer_username, proposer_public_id, proposer_is_owner, created_at)
         VALUES ($1, 31.242, 121.482, '过期的历史旧标题', 'baby_room', ARRAY['baby_room'],
            '运行时版本相等但缺失base_content快照提案', true, true, 3, NULL, 'PENDING', 'legacy-u', $2, true, now())
         RETURNING id",
    )
    .bind(valid_v2_marker_id)
    .bind(&owner_str)
    .fetch_one(&retry_pool)
    .await
    .unwrap();
    let runtime_pending = retry_write
        .pending_edit_proposals(&check_admin)
        .await
        .unwrap();
    for (prop_id, label) in [
        (
            runtime_equal_ver_obsolete_prop_id,
            "版本相等但 base_content 过期",
        ),
        (
            runtime_future_ver_matching_prop_id,
            "base_marker_version > m.version",
        ),
        (
            runtime_null_base_equal_ver_prop_id,
            "版本相等但 base_content IS NULL",
        ),
    ] {
        let row = runtime_pending
            .iter()
            .find(|p| p.id == prop_id)
            .expect("应能查到运行时验证提案");
        assert!(
            !row.base_content_current,
            "{label} 的提案在列表接口必须返回 base_content_current=false"
        );
        let res = retry_write
            .approve_edit_proposal(&check_admin, prop_id)
            .await;
        assert!(
            matches!(res, Err(WriteError::Conflict(_))),
            "{label} 的提案审批必须返回 409 Conflict，实际: {res:?}"
        );
    }
    let retry_approved = retry_write
        .approve_edit_proposal(&check_admin, retry_prop_1001)
        .await
        .expect("0021 从持久化游标续跑后必须同步第 1,001 条基线，照片改版本后仍可审批通过");
    assert_eq!(retry_approved.title, "0021分页重试提案-1001");
    retry_pool.close().await;
    drop(retry_temp);

    // 验证 Read Committed 并发编辑交错中，0021 绝未覆盖在线已提交的新类别与新 venue_type。
    let live_edited_marker = repo
        .find_by_id(race_repair_marker_id)
        .await
        .unwrap()
        .expect("应能读取并发写入后的点位");
    assert_eq!(
        live_edited_marker.categories,
        vec![
            "accessible_toilet".to_string(),
            "friendly_clinic".to_string()
        ],
        "0021 绝不得用锁前计算的旧修复结果覆盖并发在线写入的合法类别"
    );
    assert_eq!(live_edited_marker.venue_type.as_deref(), Some("park"));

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

    let edit_first_reviewed_at: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT reviewed_at FROM map_markers WHERE id = $1")
            .bind(pending_approved_by_edit_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        edit_first_reviewed_at,
        Some(direct_edit_first_approve_at),
        "PENDING 经旧版直编首次通过后，后续停用/恢复不得覆盖其 reviewed_at"
    );

    let prop_first_reviewed_at: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT reviewed_at FROM map_markers WHERE id = $1")
            .bind(pending_approved_by_prop_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        prop_first_reviewed_at,
        Some(proposal_approve_at),
        "PENDING 经编辑提案通过后，后续停用不得覆盖其 reviewed_at"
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

    // 显式导入 id = 0 的有效译文也必须能被首页无下界游标检索命中。
    let zero_tr_marker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.21, 121.21, 'accessible_toilet', ARRAY['accessible_toilet'], '零号译文源点',
            true, true, 'APPROVED', 'tester', true, 0, now(), now())
         RETURNING id",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    let zero_tr_hash = source_hash_components("zh", Some("零号译文源点"), None);
    sqlx::query(
        "INSERT INTO map_marker_translations (id, marker_id, language, title, source_hash, origin, updated_at)
         VALUES (0, $1, 'en', 'zero-id-translation-needle', $2, 'MANUAL', now())",
    )
    .bind(zero_tr_marker_id)
    .bind(zero_tr_hash)
    .execute(&env.pool)
    .await
    .unwrap();
    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/search?q=zero-id-translation-needle&lang=en",
            None,
            vec![],
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let zero_hits = parse_json(&body);
    assert_eq!(zero_hits.as_array().unwrap().len(), 1);
    assert_eq!(zero_hits[0]["id"], json!(zero_tr_marker_id));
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
        r"INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.2304, 121.4737, U&'\00A0\0009baby_room\3000\000A', ARRAY[U&'\00A0\0009baby_room\3000\000A'], 'Unicode空白母婴点',
            true, true, 'APPROVED', 'dup-owner', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner_public_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();

    let legacy_huge_lng_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (0.0, 100000000000000.25, 'accessible_toilet', ARRAY['accessible_toilet'], '超大经度含小数点',
            true, true, 'APPROVED', 'dup-owner', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner_public_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();

    let legacy_pow53_lng_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (0.0, 9007199254740992.0, 'accessible_toilet', ARRAY['accessible_toilet'], '2的53次方经度点',
            true, true, 'APPROVED', 'dup-owner', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner_public_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();

    // 注入非有限历史坐标（Infinity / NaN），确认查重查询永不抛 numeric 溢出异常。
    sqlx::query(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES ('Infinity'::double precision, 0.0, 'accessible_toilet', ARRAY['accessible_toilet'], '无穷大点',
            true, true, 'APPROVED', 'dup-owner', $1, true, 0, now(), now()),
                ('NaN'::double precision, 0.0, 'accessible_toilet', ARRAY['accessible_toilet'], '非数字点',
            true, true, 'APPROVED', 'dup-owner', $1, true, 0, now(), now())",
    )
    .bind(&owner_public_id)
    .execute(&env.pool)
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

    // 超大有限经度 (0, 100000000000000.25) 精确约简到 (0, -79.75)（PG 17/18 均不得因 ::numeric 舍入丢失 .25）。
    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/nearby-duplicates?lat=0.0&lng=-79.75&radius=50",
            None,
            vec![],
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let huge_hits = parse_json(&body);
    let huge_item = huge_hits
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == legacy_huge_lng_id)
        .expect("超大经度 100000000000000.25 必须在 (0, -79.75) 50m 内精确命中");
    assert!(huge_item["lat"].as_f64().unwrap().abs() < 1e-6);
    assert!((huge_item["lng"].as_f64().unwrap() + 79.75).abs() < 1e-6);

    // 2^53 = 9007199254740992 精确模 360 等于 32°（绝非 float8::numeric 15 位舍入后的 30°）。
    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/nearby-duplicates?lat=0.0&lng=32.0&radius=50",
            None,
            vec![],
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let pow53_hits = parse_json(&body);
    let pow53_item = pow53_hits
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == legacy_pow53_lng_id)
        .expect("2^53 经度必须在 (0, 32) 50m 内精确命中");
    assert!(pow53_item["lat"].as_f64().unwrap().abs() < 1e-6);
    assert!((pow53_item["lng"].as_f64().unwrap() - 32.0).abs() < 1e-6);

    // 直接断言 reduce_degrees_360 的 Sterbenz 循环路径（>= 2^63）与非有限值处理，
    // 并验证 2^63 历史经度点位端到端精确约简到 (0, 8)。
    let red_pos_pow63: Option<f64> = sqlx::query_scalar(
        "SELECT public.reduce_degrees_360(9223372036854775808.0::double precision)",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(red_pos_pow63, Some(8.0), "2^63 模 360 应精确等于 8.0");
    let red_neg_pow63: Option<f64> = sqlx::query_scalar(
        "SELECT public.reduce_degrees_360(-9223372036854775808.0::double precision)",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(red_neg_pow63, Some(-8.0), "-2^63 模 360 应精确等于 -8.0");
    let red_f64_max: Option<f64> = sqlx::query_scalar(
        "SELECT public.reduce_degrees_360(1.7976931348623157e308::double precision)",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(
        red_f64_max,
        Some(128.0),
        "f64::MAX = (2^53 - 1) * 2^971 模 360 应精确等于 128.0"
    );
    let red_neg_f64_max: Option<f64> = sqlx::query_scalar(
        "SELECT public.reduce_degrees_360(-1.7976931348623157e308::double precision)",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(
        red_neg_f64_max,
        Some(-128.0),
        "-f64::MAX 模 360 应精确等于 -128.0"
    );
    for non_finite in [
        "'Infinity'::double precision",
        "'-Infinity'::double precision",
        "'NaN'::double precision",
    ] {
        let sql = format!("SELECT public.reduce_degrees_360({non_finite})");
        let res: Option<f64> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
            .fetch_one(&env.pool)
            .await
            .unwrap();
        assert_eq!(res, None, "{non_finite} 应返回 NULL");
    }
    let legacy_pow63_lng_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (0.0, 9223372036854775808.0, 'accessible_toilet', ARRAY['accessible_toilet'], '2的63次方经度点',
            true, true, 'APPROVED', 'dup-owner', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&owner_public_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    let (status, _, body) = env
        .send_raw(
            Method::GET,
            "/api/markers/nearby-duplicates?lat=0.0&lng=8.0&radius=50",
            None,
            vec![],
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let pow63_hits = parse_json(&body);
    let pow63_item = pow63_hits
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == legacy_pow63_lng_id)
        .expect("2^63 经度必须在 (0, 8) 50m 内精确命中");
    assert!(pow63_item["lat"].as_f64().unwrap().abs() < 1e-6);
    assert!((pow63_item["lng"].as_f64().unwrap() - 8.0).abs() < 1e-6);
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
         VALUES ($1, $2, $3, $4, $5, $6, $7, ''::bytea, 'UPLOADING', now() - interval '1 hour')",
    )
    .bind(stale_upload_id)
    .bind(qowner_uuid)
    .bind(marker_id)
    .bind(Uuid::new_v4())
    .bind(png.len() as i32)
    .bind(sha256_hex(&png))
    .bind(262_144_i32)
    .execute(&env.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO marker_image_upload_chunks (upload_id, chunk_offset, chunk_bytes)
         VALUES ($1, 0, $2)",
    )
    .bind(stale_upload_id)
    .bind(&png[..262_144])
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

    // 当合法新上传提交时，两语句同事务过期清理必须标记 EXPIRED 并清除该过期上传的全部 chunks。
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
    let expired_status: String =
        sqlx::query_scalar("SELECT status FROM marker_image_uploads WHERE upload_id = $1")
            .bind(stale_upload_id)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    let expired_chunks: i64 =
        sqlx::query_scalar("SELECT count(*) FROM marker_image_upload_chunks WHERE upload_id = $1")
            .bind(stale_upload_id)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(expired_status, "EXPIRED");
    assert_eq!(expired_chunks, 0, "过期清理必须在同事务内删除关联分片");

    // 两会话 Read Committed 精确交错测试 + 32 批上限测试：
    // 在独立测试库上构造 35 条已过期 UPLOADING（最旧为 target_upload），通过测试专用 RLS 闸门将
    // 过期清理语句 1 确定性暂停在“已取语句快照 S0、尚未到达 target_upload 行锁”的精确窗口内，
    // 此时由另一会话提交 target_upload 的 chunk 0（COMMIT 在 S0 之后），随后放行清理：
    // 1) 旧单语句 CTE 在 S0 下看不到该分片会残留 1 行，两语句同事务在持父行锁下取新快照 S1 必须删净（0 行）；
    // 2) MATERIALIZED 候选集严格保证单次过期清理最多处理 32 条（35 -> 32 EXPIRED + 3 剩余 UPLOADING）；
    // 3) 同样验证 30 天陈旧回执清理最多删除 32 条。
    let rls_role = format!("lyc_rls_{}", &Uuid::new_v4().simple().to_string()[..12]);
    // 声明顺序早于 race_env：无论正常退出还是中途 panic，Rust 按逆序先 drop race_env（含 TempDatabase FORCE 删库），
    // 再 drop _temp_role 执行 DROP ROLE；且仅在 CREATE ROLE 成功后才 arm()，避免误删同名既有角色。
    let mut temp_role = TempRole::new(rls_role.clone());
    let (race_temp, race_admin_pool) = TempDatabase::create_migrated().await;
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "CREATE ROLE \"{rls_role}\" NOSUPERUSER NOBYPASSRLS LOGIN PASSWORD 'rls_test_pass'"
    )))
    .execute(&race_admin_pool)
    .await
    .unwrap();
    temp_role.arm();
    for grant_sql in [
        format!("GRANT USAGE ON SCHEMA public TO \"{rls_role}\""),
        format!("GRANT ALL ON ALL TABLES IN SCHEMA public TO \"{rls_role}\""),
        format!("GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO \"{rls_role}\""),
    ] {
        sqlx::query(sqlx::AssertSqlSafe(grant_sql))
            .execute(&race_admin_pool)
            .await
            .unwrap();
    }
    let race_app_pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(5)
        .connect_with(
            race_temp
                .options()
                .username(&rls_role)
                .password("rls_test_pass"),
        )
        .await
        .unwrap();
    let race_env = TestEnv::from_existing(race_temp, race_app_pool, |_| {}).await;
    let (rtoken_a, rowner_a) = race_env.create_logged_in_user("exp-race-a", "USER").await;
    let (rtoken_b, _) = race_env.create_logged_in_user("exp-race-b", "USER").await;
    let rowner_a_uuid = Uuid::parse_str(&rowner_a).unwrap();
    let rmarker_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.23, 121.47, 'accessible_toilet', ARRAY['accessible_toilet'], '过期交错点',
            true, true, 'APPROVED', 'exp-race-a', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(&rowner_a)
    .fetch_one(&race_admin_pool)
    .await
    .unwrap();

    let target_upload_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO marker_image_uploads
            (upload_id, owner_public_id, marker_id, client_request_id, total_bytes, sha256, received_bytes, staged_bytes, status, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, 0, ''::bytea, 'UPLOADING', now() - interval '3 hours')",
    )
    .bind(target_upload_id)
    .bind(rowner_a_uuid)
    .bind(rmarker_id)
    .bind(Uuid::new_v4())
    .bind(png.len() as i32)
    .bind(sha256_hex(&png))
    .execute(&race_admin_pool)
    .await
    .unwrap();
    for idx in 1..=34_i32 {
        sqlx::query(
            "INSERT INTO marker_image_uploads
                (upload_id, owner_public_id, marker_id, client_request_id, total_bytes, sha256, received_bytes, staged_bytes, status, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, 0, ''::bytea, 'UPLOADING', now() - interval '2 hours' + make_interval(secs => $7))",
        )
        .bind(Uuid::new_v4())
        .bind(rowner_a_uuid)
        .bind(rmarker_id)
        .bind(Uuid::new_v4())
        .bind(png.len() as i32)
        .bind(sha256_hex(&png))
        .bind(f64::from(idx))
        .execute(&race_admin_pool)
        .await
        .unwrap();
    }

    sqlx::query(
        "CREATE FUNCTION public.test_wait_expiry_gate() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
         BEGIN
             PERFORM pg_advisory_xact_lock(77889911);
             RETURN true;
         END;
         $$",
    )
    .execute(&race_admin_pool)
    .await
    .unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "GRANT EXECUTE ON FUNCTION public.test_wait_expiry_gate() TO \"{rls_role}\""
    )))
    .execute(&race_admin_pool)
    .await
    .unwrap();
    sqlx::query("ALTER TABLE public.marker_image_uploads ENABLE ROW LEVEL SECURITY")
        .execute(&race_admin_pool)
        .await
        .unwrap();
    sqlx::query("ALTER TABLE public.marker_image_uploads FORCE ROW LEVEL SECURITY")
        .execute(&race_admin_pool)
        .await
        .unwrap();
    sqlx::query(
        "CREATE POLICY test_allow_all ON public.marker_image_uploads FOR ALL USING (true) WITH CHECK (true)",
    )
    .execute(&race_admin_pool)
    .await
    .unwrap();
    let gate_policy_sql = format!(
        "CREATE POLICY test_gate_expiry_scan ON public.marker_image_uploads AS RESTRICTIVE FOR SELECT USING (
             CASE
                 WHEN upload_id = '{target_upload_id}'::uuid
                      AND pg_catalog.current_query() LIKE '%SKIP LOCKED%'
                 THEN public.test_wait_expiry_gate()
                 ELSE true
             END
         )"
    );
    sqlx::query(sqlx::AssertSqlSafe(gate_policy_sql))
        .execute(&race_admin_pool)
        .await
        .unwrap();

    // 占住测试闸门锁，使清理语句 1（以非超级用户角色运行以触发 RLS 闸门）在取得快照 S0 后、
    // 进入 target_upload 的 FOR UPDATE SKIP LOCKED 前确定性停住。
    let mut gate_tx = race_admin_pool.begin().await.unwrap();
    let gate_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *gate_tx)
        .await
        .unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(77889911)")
        .execute(&mut *gate_tx)
        .await
        .unwrap();

    let race_router = race_env.router.clone();
    let race_cookie_name = race_env.cookie_name.clone();
    let start_uri = format!("/api/markers/{rmarker_id}/image-uploads");
    let start_body = json!({
        "clientRequestId": Uuid::new_v4().to_string(),
        "totalBytes": png.len(),
        "sha256": sha256_hex(&png),
    })
    .to_string();
    let start_task = tokio::spawn(async move {
        let mut req = Request::builder()
            .method(Method::POST)
            .uri(&start_uri)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ORIGIN, ALLOWED_ORIGIN)
            .header(header::COOKIE, format!("{race_cookie_name}={rtoken_a}"))
            .body(Body::from(start_body))
            .unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 40000))));
        race_router.oneshot(req).await.unwrap().status()
    });

    let mut blocked_in_expiry_scan = false;
    for _ in 0..150 {
        blocked_in_expiry_scan = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM pg_stat_activity a
                WHERE a.wait_event_type = 'Lock'
                  AND a.wait_event = 'advisory'
                  AND $1 = ANY(pg_blocking_pids(a.pid))
            )",
        )
        .bind(gate_pid)
        .fetch_one(&race_admin_pool)
        .await
        .unwrap();
        if blocked_in_expiry_scan {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(
        blocked_in_expiry_scan,
        "过期清理语句 1 应在取得快照后、锁定 target_upload 前被闸门锁确定性阻塞"
    );

    // 清理语句 1 已持快照 S0 且尚未锁 target_upload；此时并发分片写入锁父行、写 chunk 0 并提交。
    let mut chunk_tx = race_admin_pool.begin().await.unwrap();
    let locked_target: Uuid = sqlx::query_scalar(
        "SELECT upload_id FROM marker_image_uploads WHERE upload_id = $1 FOR UPDATE",
    )
    .bind(target_upload_id)
    .fetch_one(&mut *chunk_tx)
    .await
    .unwrap();
    assert_eq!(locked_target, target_upload_id);
    sqlx::query(
        "INSERT INTO marker_image_upload_chunks (upload_id, chunk_offset, chunk_bytes)
         VALUES ($1, 0, $2)",
    )
    .bind(target_upload_id)
    .bind(&png[..262_144])
    .execute(&mut *chunk_tx)
    .await
    .unwrap();
    sqlx::query("UPDATE marker_image_uploads SET received_bytes = $2 WHERE upload_id = $1")
        .bind(target_upload_id)
        .bind(262_144_i32)
        .execute(&mut *chunk_tx)
        .await
        .unwrap();
    chunk_tx.commit().await.unwrap();

    // 放行清理语句 1，并等待整个 start 请求完成。
    gate_tx.commit().await.unwrap();
    assert_eq!(start_task.await.unwrap(), StatusCode::OK);

    let (target_status, target_received): (String, i32) = sqlx::query_as(
        "SELECT status, received_bytes FROM marker_image_uploads WHERE upload_id = $1",
    )
    .bind(target_upload_id)
    .fetch_one(&race_admin_pool)
    .await
    .unwrap();
    assert_eq!(target_status, "EXPIRED");
    assert_eq!(
        target_received, 262_144,
        "并发分片事务应在过期清理锁定父行前已提交"
    );
    let target_chunks_left: i64 =
        sqlx::query_scalar("SELECT count(*) FROM marker_image_upload_chunks WHERE upload_id = $1")
            .bind(target_upload_id)
            .fetch_one(&race_admin_pool)
            .await
            .unwrap();
    assert_eq!(
        target_chunks_left, 0,
        "快照后、锁父行前新提交的分片必须被同事务第二条 DELETE 语句清除，不得遗留孤儿分片"
    );
    let expired_batch_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM marker_image_uploads WHERE status = 'EXPIRED'")
            .fetch_one(&race_admin_pool)
            .await
            .unwrap();
    let remaining_stale_uploading: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM marker_image_uploads WHERE status = 'UPLOADING' AND expires_at <= now()",
    )
    .fetch_one(&race_admin_pool)
    .await
    .unwrap();
    assert_eq!(
        expired_batch_count, 32,
        "MATERIALIZED 候选集必须严格将单次过期清理限制在 32 条以内"
    );
    assert_eq!(remaining_stale_uploading, 3);

    // 验证 30 天陈旧回执清理同样受 32 条上限约束（插入 35 条超过 30 天的 EXPIRED 回执 -> 单次仅删 32 条）。
    let mut old_expired_ids = Vec::with_capacity(35);
    for idx in 1..=35_i32 {
        let uid = Uuid::new_v4();
        old_expired_ids.push(uid);
        sqlx::query(
            "INSERT INTO marker_image_uploads
                (upload_id, owner_public_id, marker_id, client_request_id, total_bytes, sha256, received_bytes, staged_bytes, status, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, 0, ''::bytea, 'EXPIRED', now() - interval '40 days' + make_interval(secs => $7))",
        )
        .bind(uid)
        .bind(rowner_a_uuid)
        .bind(rmarker_id)
        .bind(Uuid::new_v4())
        .bind(png.len() as i32)
        .bind(sha256_hex(&png))
        .bind(f64::from(idx))
        .execute(&race_admin_pool)
        .await
        .unwrap();
    }
    let (status, _, _) = race_env
        .send_json(
            Method::POST,
            &format!("/api/markers/{rmarker_id}/image-uploads"),
            json!({
                "clientRequestId": Uuid::new_v4().to_string(),
                "totalBytes": png.len(),
                "sha256": sha256_hex(&png),
            }),
            Some(&rtoken_b),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let remaining_old_expired: i64 =
        sqlx::query_scalar("SELECT count(*) FROM marker_image_uploads WHERE upload_id = ANY($1)")
            .bind(&old_expired_ids)
            .fetch_one(&race_admin_pool)
            .await
            .unwrap();
    assert_eq!(
        remaining_old_expired, 3,
        "MATERIALIZED 候选集必须严格将单次陈旧回执清理限制在 32 条（35 剩 3）"
    );
    // 关闭连接池后由 RAII 顺序依次 drop race_env（FORCE 删库）与 _temp_role（DROP ROLE）。
    race_env.pool.close().await;
    race_admin_pool.close().await;
}

#[tokio::test]
async fn turkish_locale_preserves_ascii_role_check_and_duplicate_category_filter() {
    let (_tr_db, pool) = TempIcuDatabase::create("tr").await;
    let up_to_13 = Migrator::with_migrations(
        MIGRATOR
            .iter()
            .filter(|m| m.version <= 13)
            .cloned()
            .collect(),
    );
    up_to_13.run(&pool).await.unwrap();

    // 在真实土耳其语 ICU locale 数据库上插入小写 'admin' 角色与全大写 'FRIENDLY_CLINIC' 历史分类。
    // 若使用区域敏感的 upper()/lower()，'admin' 会变成 'ADMİN' 导致 0022 校验失败，
    // 'FRIENDLY_CLINIC' 会变成 'frıendly_clınıc' 被误归类为 'self_definition'。
    let admin_uuid = Uuid::new_v4();
    let password_hash = bcrypt::hash("SecretPass123!", 4).unwrap();
    sqlx::query(
        "INSERT INTO users (public_id, username, nickname, email, password, role, deleted, session_version, row_version)
         VALUES ($1, 'tr-admin', 'tr-admin', 'tr-admin@example.com', $2, 'admin', false, 0, 0)",
    )
    .bind(admin_uuid)
    .bind(password_hash)
    .execute(&pool)
    .await
    .unwrap();

    let clinic_id: i64 = sqlx::query_scalar(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         VALUES (31.23, 121.47, 'FRIENDLY_CLINIC', ARRAY['FRIENDLY_CLINIC'], '土耳其语locale诊所点',
            true, true, 'APPROVED', 'tr-admin', $1, true, 0, now(), now())
         RETURNING id",
    )
    .bind(admin_uuid.to_string())
    .fetch_one(&pool)
    .await
    .unwrap();

    migrate::run(&pool).await.unwrap();
    migrate::verify_applied(&pool).await.unwrap();

    let repo = MarkerRepository::new(pool.clone());
    let clinic_hits = repo
        .find_nearby_duplicates(
            31.23,
            121.47,
            50.0,
            Some(&["friendly_clinic".to_string()]),
            None,
        )
        .await
        .unwrap();
    assert!(
        clinic_hits.iter().any(|m| m.id == clinic_id),
        "土耳其语 ICU locale 下过滤 friendly_clinic 必须命中历史 FRIENDLY_CLINIC 点位"
    );

    let self_def_hits = repo
        .find_nearby_duplicates(
            31.23,
            121.47,
            50.0,
            Some(&["self_definition".to_string()]),
            None,
        )
        .await
        .unwrap();
    assert!(
        !self_def_hits.iter().any(|m| m.id == clinic_id),
        "土耳其语 ICU locale 下 FRIENDLY_CLINIC 绝不得被误折叠为 self_definition"
    );

    pool.close().await;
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
                    "isPublic": true,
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

    // 5. Redis 去重键 TTL 严格受当前窗口剩余 TTL 约束：窗口末端失败重试不得跨窗口绕过下一窗口已耗尽的配额。
    let redis = connect_redis().await;
    let boundary_ns = format!(
        "lycoris:test:rl:window-boundary:{}",
        Uuid::new_v4().simple()
    );
    let limiter = RegisterRateLimiter::new(
        redis.clone(),
        boundary_ns.clone(),
        2,
        std::time::Duration::from_millis(800),
        std::time::Duration::from_secs(2),
    );
    assert_eq!(
        limiter
            .try_acquire_subject_idempotent("subj-1", "req-win1-a")
            .await,
        RateLimitOutcome::Allowed
    );
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    assert_eq!(
        limiter
            .try_acquire_subject_idempotent("subj-1", "req-win1-failed-db")
            .await,
        RateLimitOutcome::Allowed
    );
    let count_key = format!("{boundary_ns}:subj-1");
    let dedup_key = format!(
        "{boundary_ns}:req:subj-1:{}",
        request_id_key("req-win1-failed-db")
    );
    let count_pttl: i64 = redis.pttl(&count_key).await.unwrap();
    let dedup_pttl: i64 = redis.pttl(&dedup_key).await.unwrap();
    assert!(
        dedup_pttl > 0 && dedup_pttl <= count_pttl.max(1) && dedup_pttl <= 500,
        "去重键 TTL({dedup_pttl}ms) 必须不超过计数键剩余 TTL({count_pttl}ms)，不得被刷成完整 800ms"
    );
    // 确定性等待窗口 1 的计数键在 Redis 过期（此刻若未修复，去重键仍有约 400ms 残余）。
    for _ in 0..80 {
        let pttl: i64 = redis.pttl(&count_key).await.unwrap();
        if pttl < 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(
        limiter
            .try_acquire_subject_idempotent("subj-1", "req-win2-a")
            .await,
        RateLimitOutcome::Allowed
    );
    assert_eq!(
        limiter
            .try_acquire_subject_idempotent("subj-1", "req-win2-b")
            .await,
        RateLimitOutcome::Allowed
    );
    assert!(
        matches!(
            limiter
                .try_acquire_subject_idempotent("subj-1", "req-win1-failed-db")
                .await,
            RateLimitOutcome::Limited { .. }
        ),
        "窗口 1 末端的去重键必须随窗口 1 一同过期，不得在窗口 2 满额后继续放行"
    );

    // 6. 断点续传 start：无锁预检命中过期回执，但加锁前该回执被并发清理时，必须补做 Redis 限流校验，绝不无配额建单。
    let race_marker_id = fresh_id;
    let (race_cookie, race_owner_str) = env.create_logged_in_user("rl-prune-race", "USER").await;
    let race_owner_uuid = Uuid::parse_str(&race_owner_str).unwrap();
    // 先消耗完该用户 1/1 的续传限流配额。
    let (status, _, _) = env
        .send_json(
            Method::POST,
            &format!("/api/markers/{race_marker_id}/image-uploads"),
            json!({
                "clientRequestId": Uuid::new_v4().to_string(),
                "totalBytes": png.len(),
                "sha256": sha256_hex(&png),
            }),
            Some(&race_cookie),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    // 插入一条已过期可被并发清理的回执，然后占住该用户的 advisory lock，让 start() 越过无锁预检后卡在等锁点。
    let race_req_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO marker_image_uploads
            (upload_id, owner_public_id, marker_id, client_request_id, total_bytes, sha256, received_bytes, staged_bytes, status, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, 0, ''::bytea, 'EXPIRED', now() - interval '40 days')",
    )
    .bind(Uuid::new_v4())
    .bind(race_owner_uuid)
    .bind(race_marker_id)
    .bind(race_req_id)
    .bind(png.len() as i32)
    .bind(sha256_hex(&png))
    .execute(&env.pool)
    .await
    .unwrap();

    let mut lock_tx = env.pool.begin().await.unwrap();
    let lock_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *lock_tx)
        .await
        .unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 5345))")
        .bind(&race_owner_str)
        .execute(&mut *lock_tx)
        .await
        .unwrap();

    let router = env.router.clone();
    let cookie_name = env.cookie_name.clone();
    let race_body = json!({
        "clientRequestId": race_req_id.to_string(),
        "totalBytes": png.len(),
        "sha256": sha256_hex(&png),
    })
    .to_string();
    let race_uri = format!("/api/markers/{race_marker_id}/image-uploads");
    let req_task = tokio::spawn(async move {
        let mut req = Request::builder()
            .method(Method::POST)
            .uri(&race_uri)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ORIGIN, ALLOWED_ORIGIN)
            .header(header::COOKIE, format!("{cookie_name}={race_cookie}"))
            .body(Body::from(race_body))
            .unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 40000))));
        router.oneshot(req).await.unwrap().status()
    });

    // 必须明确观察到 start() 已被本测试事务 lock_pid 的 advisory lock 阻塞，才允许删除回执，杜绝轮询超时漏测竞态。
    let mut blocked_by_lock_tx = false;
    for _ in 0..150 {
        blocked_by_lock_tx = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM pg_stat_activity a
                WHERE a.wait_event_type = 'Lock'
                  AND a.wait_event = 'advisory'
                  AND $1 = ANY(pg_blocking_pids(a.pid))
            )",
        )
        .bind(lock_pid)
        .fetch_one(&env.pool)
        .await
        .unwrap();
        if blocked_by_lock_tx {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(
        blocked_by_lock_tx,
        "start() 必须在越过无锁预检后被本测试事务(pid={lock_pid})的 advisory lock 确定性阻塞"
    );
    sqlx::query(
        "DELETE FROM marker_image_uploads WHERE owner_public_id = $1 AND client_request_id = $2",
    )
    .bind(race_owner_uuid)
    .bind(race_req_id)
    .execute(&mut *lock_tx)
    .await
    .unwrap();
    lock_tx.commit().await.unwrap();

    let race_status = req_task.await.unwrap();
    assert_eq!(
        race_status,
        StatusCode::TOO_MANY_REQUESTS,
        "过期回执在无锁预检后被并发清理时，必须补做 Redis 限流校验并返回 429"
    );
    let inserted_after_race: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM marker_image_uploads WHERE owner_public_id = $1 AND client_request_id = $2)",
    )
    .bind(race_owner_uuid)
    .bind(race_req_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert!(
        !inserted_after_race,
        "被限流拒绝的请求绝不得漏网插入上传记录"
    );
}

#[tokio::test]
async fn admin_search_prioritizes_exact_signed_id_and_plain_approves_unknown_legacy_category_proposal()
 {
    let temp = TempDatabase::create().await;
    let pool = temp.connect_pool().await;
    migrate::run(&pool).await.unwrap();

    let owner = Uuid::new_v4().to_string();
    let admin = Actor::new("adm-r12", "adm-r12", true);
    let write_svc = MarkerWriteService::new(
        pool.clone(),
        MarkerCache::new(connect_redis().await, false, unique_cache_namespace()),
    );

    // 1. P2-5：历史显式导入 id=0 与 id=-7（较旧）+ 25 条包含 "0" 与 "-7" 的更新文本点位，
    //    验证管理端搜索在所有排序下均将精确 ID 命中排在首页第 1 条。
    sqlx::query(
        "INSERT INTO map_markers (id, lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         OVERRIDING SYSTEM VALUE
         VALUES
            (0, 31.23, 121.47, 'baby_room', ARRAY['baby_room'], '零号历史导入点', true, true,
             'APPROVED', 'legacy-u', $1, true, 1, now() - interval '20 days', now() - interval '20 days'),
            (-7, 31.231, 121.471, 'friendly_clinic', ARRAY['friendly_clinic'], '负七号历史导入点', true, true,
             'APPROVED', 'legacy-u', $1, true, 1, now() - interval '20 days', now() - interval '20 days')",
    )
    .bind(&owner)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO map_markers (lat, lng, category, categories, title, is_public, is_active,
            review_status, username, user_public_id, last_edited_by_owner, version, created_at, updated_at)
         SELECT
            31.24 + g * 0.0001, 121.48, 'baby_room', ARRAY['baby_room'],
            '较新干扰点 10-7 #' || g::text, true, true,
            'APPROVED', 'legacy-u', $1, true, 1,
            now() - ((26 - g) * interval '1 minute'),
            now() - ((26 - g) * interval '1 minute')
         FROM generate_series(1, 25) AS g",
    )
    .bind(&owner)
    .execute(&pool)
    .await
    .unwrap();

    for (q, expected_id) in [("0", 0_i64), ("-7", -7_i64)] {
        for sort in ["updated_desc", "created_desc", "created_asc"] {
            let (total, rows) = write_svc
                .search_markers(
                    &admin,
                    &MarkerSearchQuery {
                        q: q.to_string(),
                        status: None,
                        category: None,
                        deactivated: None,
                        sort: sort.to_string(),
                        page: 0,
                        size: 20,
                    },
                )
                .await
                .unwrap();
            assert_eq!(total, 26, "q={q} sort={sort} 应命中精确 ID + 25 条文本行");
            assert_eq!(rows.len(), 20);
            assert_eq!(
                rows[0].marker.id, expected_id,
                "q={q} sort={sort} 必须将精确 ID {expected_id} 置于第 1 页首位，实际首位: {}",
                rows[0].marker.id
            );
        }
    }

    // 2. P2-6：历史导入的未知主分类提案（EditProposalDto 展示为 self_definition），
    //    验证直接审批（plain approve）与仅改标题的先改再通过（approve_with_changes）均成功落库为
    //    规范化且去重的类别列表，绝不返回 400 BadRequest。
    let legacy_prop_plain_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title,
            category, categories, title, is_public, is_active, base_marker_version, base_content, status,
            proposer_username, proposer_public_id, proposer_is_owner, created_at)
         SELECT 0, 31.23, 121.47, '零号历史导入点',
            'legacy_custom', ARRAY['legacy_custom', 'baby_room', 'legacy_other'],
            '未知主分类直接通过标题', true, true, m.version, jsonb_build_object(
                'category', m.category,
                'categories', to_jsonb(m.categories),
                'opening_hours_note', m.opening_hours_note,
                'title', m.title,
                'description', m.description,
                'source_language', m.source_language,
                'lat', encode(float8send(m.lat), 'hex'),
                'lng', encode(float8send(m.lng), 'hex'),
                'is_public', m.is_public,
                'is_active', m.is_active,
                'open_time_start', m.open_time_start,
                'open_time_end', m.open_time_end,
                'venue_type', m.venue_type,
                'deactivated', m.deactivated,
                'last_deactivated_version', m.last_deactivated_version
            ), 'PENDING', 'legacy-u', $1, true, now()
         FROM map_markers m WHERE m.id = 0
         RETURNING id",
    )
    .bind(&owner)
    .fetch_one(&pool)
    .await
    .unwrap();

    let pending = write_svc.pending_edit_proposals(&admin).await.unwrap();
    let dto = EditProposalDto::from(
        pending
            .into_iter()
            .find(|p| p.id == legacy_prop_plain_id)
            .expect("应能查到历史未知分类提案"),
    );
    assert_eq!(dto.category, "self_definition");
    assert_eq!(dto.categories, vec!["self_definition", "baby_room"]);

    let approved_plain = write_svc
        .approve_edit_proposal(&admin, legacy_prop_plain_id)
        .await
        .expect("界面已展示为 self_definition 的历史提案直接审批不得返回 400");
    assert_eq!(approved_plain.title, "未知主分类直接通过标题");
    assert_eq!(approved_plain.category, "self_definition");
    assert_eq!(
        approved_plain.categories,
        vec!["self_definition".to_string(), "baby_room".to_string()]
    );

    let legacy_prop_partial_id: i64 = sqlx::query_scalar(
        "INSERT INTO marker_edit_proposals (marker_id, marker_lat, marker_lng, marker_title,
            category, categories, title, is_public, is_active, base_marker_version, base_content, status,
            proposer_username, proposer_public_id, proposer_is_owner, created_at)
         SELECT -7, 31.231, 121.471, '负七号历史导入点',
            'legacy_custom', ARRAY['legacy_custom', 'friendly_clinic', 'legacy_other'],
            '原提案标题', true, true, m.version, jsonb_build_object(
                'category', m.category,
                'categories', to_jsonb(m.categories),
                'opening_hours_note', m.opening_hours_note,
                'title', m.title,
                'description', m.description,
                'source_language', m.source_language,
                'lat', encode(float8send(m.lat), 'hex'),
                'lng', encode(float8send(m.lng), 'hex'),
                'is_public', m.is_public,
                'is_active', m.is_active,
                'open_time_start', m.open_time_start,
                'open_time_end', m.open_time_end,
                'venue_type', m.venue_type,
                'deactivated', m.deactivated,
                'last_deactivated_version', m.last_deactivated_version
            ), 'PENDING', 'legacy-u', $1, true, now()
         FROM map_markers m WHERE m.id = -7
         RETURNING id",
    )
    .bind(&owner)
    .fetch_one(&pool)
    .await
    .unwrap();

    let partial_changes: MarkerUpdateRequest = serde_json::from_value(json!({
        "title": "仅修改标题后通过"
    }))
    .unwrap();
    let approved_partial = write_svc
        .approve_edit_proposal_with_changes(
            &admin,
            legacy_prop_partial_id,
            Some(partial_changes),
            "zh",
        )
        .await
        .expect("基于未知主分类提案仅改标题的先改再通过不得返回 400");
    assert_eq!(approved_partial.title, "仅修改标题后通过");
    assert_eq!(approved_partial.category, "self_definition");
    assert_eq!(
        approved_partial.categories,
        vec!["self_definition".to_string(), "friendly_clinic".to_string()]
    );
}
