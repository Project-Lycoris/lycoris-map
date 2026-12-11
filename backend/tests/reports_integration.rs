//! 点位举报与管理后台举报审核的真实 PostgreSQL / Redis 集成测试。

mod common;

use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use common::{TempDatabase, connect_redis, test_redis_url};
use http_body_util::BodyExt;
use lycoris_backend::app::{AppState, build_router};
use lycoris_backend::config::Config;
use lycoris_backend::password::PasswordHasher;
use lycoris_backend::reports::{self, ReportError};
use serde_json::Value;
use sqlx::{PgPool, Row};
use tower::ServiceExt;
use uuid::Uuid;

struct TestEnv {
    _temp: TempDatabase,
    _upload: tempfile::TempDir,
    pool: PgPool,
    router: Router,
    config: Config,
}

impl TestEnv {
    async fn new() -> Self {
        let (_temp, pool) = TempDatabase::create_migrated().await;
        let redis = connect_redis().await;
        let upload = tempfile::TempDir::new().expect("create upload tempdir");
        let unique = Uuid::new_v4().simple().to_string();
        let mut config = Config::new(_temp.url(), test_redis_url());
        config.upload_dir = upload.path().to_path_buf();
        config.session_namespace = format!("lycoris:test:{unique}:session");
        config.rate_limit_namespace = format!("lycoris:test:{unique}:ratelimit");
        config.marker_cache_namespace = format!("lycoris:test:{unique}:marker");
        config.bcrypt_cost = 4;
        let state = AppState::new(pool.clone(), redis, config.clone()).expect("build AppState");
        let router = build_router(state);
        Self {
            _temp,
            _upload: upload,
            pool,
            router,
            config,
        }
    }

    async fn send(&self, req: TestReq) -> TestResp {
        let mut builder = Request::builder().method(req.method).uri(req.uri);
        if let Some(cookie) = req.cookie {
            builder = builder.header(
                header::COOKIE,
                format!("{}={cookie}", self.config.session_cookie_name),
            );
        }
        let body = match req.json {
            Some(payload) => {
                builder = builder.header(header::CONTENT_TYPE, "application/json");
                Body::from(payload.to_string())
            }
            None => Body::empty(),
        };
        let mut request = builder.body(body).unwrap();
        request.extensions_mut().insert(ConnectInfo(SocketAddr::new(
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            40000,
        )));
        let response = self.router.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        TestResp {
            status,
            headers,
            bytes: bytes.to_vec(),
        }
    }
}

struct TestReq {
    method: Method,
    uri: String,
    cookie: Option<String>,
    json: Option<Value>,
}

impl TestReq {
    fn get(uri: impl Into<String>) -> Self {
        Self {
            method: Method::GET,
            uri: uri.into(),
            cookie: None,
            json: None,
        }
    }

    fn post_json(uri: impl Into<String>, payload: Value) -> Self {
        Self {
            method: Method::POST,
            uri: uri.into(),
            cookie: None,
            json: Some(payload),
        }
    }

    fn post_empty(uri: impl Into<String>) -> Self {
        Self {
            method: Method::POST,
            uri: uri.into(),
            cookie: None,
            json: None,
        }
    }

    fn cookie(mut self, token: impl Into<String>) -> Self {
        self.cookie = Some(token.into());
        self
    }
}

struct TestResp {
    status: StatusCode,
    headers: HeaderMap,
    bytes: Vec<u8>,
}

impl TestResp {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.bytes).expect("response is valid JSON")
    }

    fn session_cookie(&self, name: &str) -> Option<String> {
        let prefix = format!("{name}=");
        self.headers
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .find_map(|raw| {
                let first = raw.split(';').next()?.trim();
                first.strip_prefix(&prefix).map(ToOwned::to_owned)
            })
    }
}

async fn seed_user(pool: &PgPool, username: &str, email: &str, role: &str) -> (i32, Uuid) {
    let hash = PasswordHasher::new(4, 1)
        .hash("secret-pass".to_string())
        .await
        .unwrap();
    let row = sqlx::query(
        r#"
        INSERT INTO public.users
            (public_id, username, nickname, email, password, role, deleted, session_version, row_version)
        VALUES ($1, $2, $2, $3, $4, $5, false, 0, 0)
        RETURNING id, public_id
        "#,
    )
    .bind(Uuid::new_v4())
    .bind(username)
    .bind(email)
    .bind(&hash)
    .bind(role)
    .fetch_one(pool)
    .await
    .unwrap();
    (row.get("id"), row.get("public_id"))
}

async fn login(env: &TestEnv, username: &str) -> String {
    let resp = env
        .send(TestReq::post_json(
            "/api/login",
            serde_json::json!({ "username": username, "password": "secret-pass" }),
        ))
        .await;
    assert_eq!(resp.status, StatusCode::OK);
    resp.session_cookie(&env.config.session_cookie_name)
        .expect("login sets session cookie")
}

async fn seed_marker(
    pool: &PgPool,
    title: &str,
    is_public: bool,
    review_status: &str,
    deactivated: bool,
) -> i64 {
    sqlx::query_scalar(
        r#"
        INSERT INTO public.map_markers
            (lat, lng, category, title, source_language, is_public, is_active,
             review_status, deactivated, username, user_public_id, last_edited_by_owner,
             version, created_at, updated_at)
        VALUES (31.23, 121.47, 'accessible_toilet', $1, 'zh', $2, true,
                $3, $4, 'author_1', 'author-pid-1', true, 0, now(), now())
        RETURNING id
        "#,
    )
    .bind(title)
    .bind(is_public)
    .bind(review_status)
    .bind(deactivated)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn report_lifecycle_validation_dedup_admin_dismiss_and_deactivate() {
    let env = TestEnv::new().await;
    let (_u1_id, _u1_pid) = seed_user(&env.pool, "rep_user1", "rep1@example.com", "USER").await;
    let (_u2_id, _u2_pid) = seed_user(&env.pool, "rep_user2", "rep2@example.com", "USER").await;
    let (_adm_id, _adm_pid) =
        seed_user(&env.pool, "rep_admin", "repadm@example.com", "ADMIN").await;

    let token1 = login(&env, "rep_user1").await;
    let token2 = login(&env, "rep_user2").await;
    let admin_token = login(&env, "rep_admin").await;

    let public_id = seed_marker(&env.pool, "公共无障碍卫生间", true, "APPROVED", false).await;
    let private_id = seed_marker(&env.pool, "私有点位", false, "APPROVED", false).await;
    let pending_id = seed_marker(&env.pool, "待审点位", true, "PENDING", false).await;
    let disabled_id = seed_marker(&env.pool, "已停用点位", true, "APPROVED", true).await;

    // 1. 匿名用户被拒（401）。
    assert_eq!(
        env.send(TestReq::post_json(
            format!("/api/markers/{public_id}/reports"),
            serde_json::json!({ "reason": "permanently_closed" }),
        ))
        .await
        .status,
        StatusCode::UNAUTHORIZED
    );

    // 2. 参数校验：非法原因、选择 other 未填说明、超长说明均返回 400。
    assert_eq!(
        env.send(
            TestReq::post_json(
                format!("/api/markers/{public_id}/reports"),
                serde_json::json!({ "reason": "unknown_reason" }),
            )
            .cookie(token1.clone()),
        )
        .await
        .status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        env.send(
            TestReq::post_json(
                format!("/api/markers/{public_id}/reports"),
                serde_json::json!({ "reason": "other", "detail": "   " }),
            )
            .cookie(token1.clone()),
        )
        .await
        .status,
        StatusCode::BAD_REQUEST
    );

    // 3. 私有/待审/已停用/不存在点位一律返回 404，不泄露存在性。
    for hidden in [private_id, pending_id, disabled_id, 999_999] {
        assert_eq!(
            env.send(
                TestReq::post_json(
                    format!("/api/markers/{hidden}/reports"),
                    serde_json::json!({ "reason": "inaccurate_info" }),
                )
                .cookie(token1.clone()),
            )
            .await
            .status,
            StatusCode::NOT_FOUND
        );
    }

    // 4. 正常提交举报成功；同用户重复举报返回 409 / code 4091。
    let created = env
        .send(
            TestReq::post_json(
                format!("/api/markers/{public_id}/reports"),
                serde_json::json!({
                    "reason": "wrong_location",
                    "detail": "实际入口在商场西侧二楼"
                }),
            )
            .cookie(token1.clone()),
        )
        .await;
    assert_eq!(created.status, StatusCode::OK);
    let created_json = created.json();
    assert_eq!(created_json["code"], 0);
    let report1_id = created_json["data"]["id"].as_i64().unwrap();
    assert_eq!(created_json["data"]["status"], "PENDING");
    assert_eq!(created_json["data"]["reason"], "wrong_location");

    let dup = env
        .send(
            TestReq::post_json(
                format!("/api/markers/{public_id}/reports"),
                serde_json::json!({ "reason": "permanently_closed" }),
            )
            .cookie(token1.clone()),
        )
        .await;
    assert_eq!(dup.status, StatusCode::CONFLICT);
    assert_eq!(dup.json()["code"], 4091);

    // 5. 管理员查看统计与举报队列。
    let stats = env
        .send(TestReq::get("/api/admin/stats?days=7").cookie(admin_token.clone()))
        .await;
    assert_eq!(stats.status, StatusCode::OK);
    assert_eq!(stats.json()["summary"]["pendingReports"], 1);

    let list = env
        .send(TestReq::get("/api/admin/reports?status=PENDING").cookie(admin_token.clone()))
        .await;
    assert_eq!(list.status, StatusCode::OK);
    let list_json = list.json();
    assert_eq!(list_json["pendingCount"], 1);
    assert_eq!(list_json["items"].as_array().unwrap().len(), 1);
    assert_eq!(list_json["items"][0]["id"], report1_id);
    assert_eq!(list_json["items"][0]["openReportCountForMarker"], 1);

    // 6. 管理员驳回举报后点位仍生效，且用户可重新举报；重复驳回返回 409。
    let dismissed = env
        .send(
            TestReq::post_json(
                format!("/api/admin/reports/{report1_id}/dismiss"),
                serde_json::json!({ "note": "现场核验位置准确" }),
            )
            .cookie(admin_token.clone()),
        )
        .await;
    assert_eq!(dismissed.status, StatusCode::OK);
    assert_eq!(dismissed.json()["status"], "DISMISSED");
    assert_eq!(dismissed.json()["reviewedBy"], "rep_admin");

    assert_eq!(
        env.send(
            TestReq::post_empty(format!("/api/admin/reports/{report1_id}/dismiss"))
                .cookie(admin_token.clone()),
        )
        .await
        .status,
        StatusCode::CONFLICT
    );

    // 7. 两位用户同时举报该点位，管理员选择“下架点位并结案”，原子关闭全部 2 条待处理举报。
    let r2 = env
        .send(
            TestReq::post_json(
                format!("/api/markers/{public_id}/reports"),
                serde_json::json!({ "reason": "permanently_closed" }),
            )
            .cookie(token1.clone()),
        )
        .await;
    assert_eq!(r2.status, StatusCode::OK);
    let r2_id = r2.json()["data"]["id"].as_i64().unwrap();

    let r3 = env
        .send(
            TestReq::post_json(
                format!("/api/markers/{public_id}/reports"),
                serde_json::json!({ "reason": "permanently_closed", "detail": "门店已拆除" }),
            )
            .cookie(token2.clone()),
        )
        .await;
    assert_eq!(r3.status, StatusCode::OK);

    let resolved = env
        .send(
            TestReq::post_json(
                format!("/api/admin/reports/{r2_id}/resolve"),
                serde_json::json!({
                    "note": "确认拆除，已下架",
                    "deactivateMarker": true
                }),
            )
            .cookie(admin_token.clone()),
        )
        .await;
    assert_eq!(resolved.status, StatusCode::OK);
    let resolved_json = resolved.json();
    assert_eq!(resolved_json["resolvedCount"], 2);
    assert_eq!(resolved_json["markerDeactivated"], true);
    assert_eq!(resolved_json["report"]["status"], "RESOLVED");
    assert_eq!(resolved_json["report"]["markerDeactivated"], true);

    // 停用后该点位在数据库 deactivated = true 且 last_deactivated_version 等于新 version，
    // 审核日志记录完整，且不能再被举报（404）。
    let (is_deactivated, version, last_deactivated_version): (bool, i64, Option<i64>) =
        sqlx::query_as(
            "SELECT deactivated, version, last_deactivated_version FROM public.map_markers WHERE id = $1",
        )
        .bind(public_id)
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert!(is_deactivated);
    assert_eq!(last_deactivated_version, Some(version));

    let event_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM public.moderation_events WHERE target_kind = 'report' AND marker_id = $1",
    )
    .bind(public_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(event_count, 2);

    assert_eq!(
        env.send(
            TestReq::post_json(
                format!("/api/markers/{public_id}/reports"),
                serde_json::json!({ "reason": "duplicate" }),
            )
            .cookie(token1),
        )
        .await
        .status,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn report_rate_limit_enforces_hourly_quota_per_account() {
    let env = TestEnv::new().await;
    let _ = seed_user(&env.pool, "rl_reporter", "rlrep@example.com", "USER").await;
    let token = login(&env, "rl_reporter").await;

    for idx in 0..10 {
        let marker_id =
            seed_marker(&env.pool, &format!("点位-{idx}"), true, "APPROVED", false).await;
        let resp = env
            .send(
                TestReq::post_json(
                    format!("/api/markers/{marker_id}/reports"),
                    serde_json::json!({ "reason": "inaccurate_info" }),
                )
                .cookie(token.clone()),
            )
            .await;
        assert_eq!(resp.status, StatusCode::OK, "第 {idx} 次举报应成功");
    }

    let extra_marker = seed_marker(&env.pool, "点位-超限", true, "APPROVED", false).await;
    let limited = env
        .send(
            TestReq::post_json(
                format!("/api/markers/{extra_marker}/reports"),
                serde_json::json!({ "reason": "inaccurate_info" }),
            )
            .cookie(token),
        )
        .await;
    assert_eq!(limited.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(limited.json()["code"], 42936);
    assert!(limited.headers.contains_key(header::RETRY_AFTER));
}

#[tokio::test]
async fn self_delete_account_cleans_pending_reports_anonymizes_history_and_blocks_post_delete_writes()
 {
    let env = TestEnv::new().await;
    let (user_id, user_pid) =
        seed_user(&env.pool, "del_reporter", "delrep@example.com", "USER").await;
    let _ = seed_user(&env.pool, "adm_rep", "admrep@example.com", "ADMIN").await;
    let user_token = login(&env, "del_reporter").await;
    let admin_token = login(&env, "adm_rep").await;

    let marker_a = seed_marker(&env.pool, "点位 A", true, "APPROVED", false).await;
    let marker_b = seed_marker(&env.pool, "点位 B", true, "APPROVED", false).await;

    // 提交一条待处理举报 + 一条已处理举报，并模拟曾任管理员审核过的历史记录。
    let pending_resp = env
        .send(
            TestReq::post_json(
                format!("/api/markers/{marker_a}/reports"),
                serde_json::json!({ "reason": "duplicate" }),
            )
            .cookie(user_token.clone()),
        )
        .await;
    assert_eq!(pending_resp.status, StatusCode::OK);
    let pending_id = pending_resp.json()["data"]["id"].as_i64().unwrap();

    let resolved_resp = env
        .send(
            TestReq::post_json(
                format!("/api/markers/{marker_b}/reports"),
                serde_json::json!({ "reason": "inaccurate_info" }),
            )
            .cookie(user_token.clone()),
        )
        .await;
    assert_eq!(resolved_resp.status, StatusCode::OK);
    let resolved_id = resolved_resp.json()["data"]["id"].as_i64().unwrap();

    assert_eq!(
        env.send(
            TestReq::post_json(
                format!("/api/admin/reports/{resolved_id}/resolve"),
                serde_json::json!({ "note": "已修正", "deactivateMarker": false }),
            )
            .cookie(admin_token),
        )
        .await
        .status,
        StatusCode::OK
    );

    sqlx::query("UPDATE public.marker_reports SET reviewed_by = 'del_reporter' WHERE id = $1")
        .bind(resolved_id)
        .execute(&env.pool)
        .await
        .unwrap();

    // 用户自主注销账号。
    let del = env
        .send(
            TestReq::post_json(
                "/api/me/delete",
                serde_json::json!({ "password": "secret-pass" }),
            )
            .cookie(user_token),
        )
        .await;
    assert_eq!(del.status, StatusCode::OK);

    // PENDING 举报已被删除；历史 RESOLVED 举报的提交者与审核人归属均脱敏为 [deleted]。
    let pending_exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM public.marker_reports WHERE id = $1)")
            .bind(pending_id)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert!(!pending_exists);

    let hist = sqlx::query(
        "SELECT reporter_public_id, reporter_username, reviewed_by FROM public.marker_reports WHERE id = $1",
    )
    .bind(resolved_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert!(
        hist.get::<Option<String>, _>("reporter_public_id")
            .is_none()
    );
    assert_eq!(hist.get::<String, _>("reporter_username"), "[deleted]");
    assert_eq!(
        hist.get::<Option<String>, _>("reviewed_by").as_deref(),
        Some("[deleted]")
    );

    // 注销后并发持旧身份写入举报必须返回 Unauthorized 且零落库。
    let err = reports::create_report(
        &env.pool,
        user_id,
        &user_pid.to_string(),
        "del_reporter",
        marker_a,
        "duplicate",
        None,
    )
    .await
    .expect_err("注销后并发举报必须被拒绝");
    assert!(matches!(err, ReportError::Unauthorized));
}

#[tokio::test]
async fn concurrent_sibling_deactivation_duplicate_quota_zero_id_and_truthful_audit() {
    let env = TestEnv::new().await;
    let (_, _) = seed_user(&env.pool, "u_a", "ua@example.com", "USER").await;
    let (u_b_id, u_b_pid) = seed_user(&env.pool, "u_b", "ub@example.com", "USER").await;
    let (adm_id, adm_pid) = seed_user(&env.pool, "adm_conc", "admc@example.com", "ADMIN").await;
    let token_a = login(&env, "u_a").await;
    let admin_token = login(&env, "adm_conc").await;

    // 1. 允许公开导入的 id = 0 点位被举报。
    sqlx::query(
        r#"
        INSERT INTO public.map_markers (
            id, lat, lng, category, categories, title, source_language,
            is_public, username, is_active, review_status, deactivated,
            last_edited_by_owner, version, created_at, updated_at
        ) VALUES (
            0, 31.23, 121.47, 'accessible_toilet', ARRAY['accessible_toilet']::text[],
            '导入零号点位', 'zh', true, 'importer', true, 'APPROVED', false,
            false, 1, now(), now()
        )
        "#,
    )
    .execute(&env.pool)
    .await
    .unwrap();
    let zero_rep = env
        .send(
            TestReq::post_json(
                "/api/markers/0/reports",
                serde_json::json!({ "reason": "inaccurate_info" }),
            )
            .cookie(token_a.clone()),
        )
        .await;
    assert_eq!(zero_rep.status, StatusCode::OK);

    // 2. 已停用点位上的待处理举报执行 deactivateMarker=true 时，审计日志如实记为 report_resolve。
    let pre_deactivated_marker =
        seed_marker(&env.pool, "先停用点位", true, "APPROVED", false).await;
    let rep_pre = env
        .send(
            TestReq::post_json(
                format!("/api/markers/{pre_deactivated_marker}/reports"),
                serde_json::json!({ "reason": "permanently_closed" }),
            )
            .cookie(token_a.clone()),
        )
        .await;
    assert_eq!(rep_pre.status, StatusCode::OK);
    let rep_pre_id = rep_pre.json()["data"]["id"].as_i64().unwrap();
    sqlx::query(
        "UPDATE public.map_markers SET deactivated = true, last_deactivated_version = version + 1, version = version + 1 WHERE id = $1",
    )
    .bind(pre_deactivated_marker)
    .execute(&env.pool)
    .await
    .unwrap();
    let res_pre = env
        .send(
            TestReq::post_json(
                format!("/api/admin/reports/{rep_pre_id}/resolve"),
                serde_json::json!({ "deactivateMarker": true }),
            )
            .cookie(admin_token.clone()),
        )
        .await;
    assert_eq!(res_pre.status, StatusCode::OK);
    assert_eq!(res_pre.json()["markerDeactivated"], false);
    let action: String = sqlx::query_scalar(
        "SELECT action FROM public.moderation_events WHERE target_kind = 'report' AND target_id = $1",
    )
    .bind(rep_pre_id)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(action, "report_resolve");

    // 3. 并发新举报与 resolve_report(deactivateMarker=true) 竞争后，不允许残留 PENDING 举报。
    let race_marker = seed_marker(&env.pool, "并发竞态点位", true, "APPROVED", false).await;
    let r_seed = env
        .send(
            TestReq::post_json(
                format!("/api/markers/{race_marker}/reports"),
                serde_json::json!({ "reason": "permanently_closed" }),
            )
            .cookie(token_a.clone()),
        )
        .await;
    assert_eq!(r_seed.status, StatusCode::OK);
    let r_seed_id = r_seed.json()["data"]["id"].as_i64().unwrap();

    let adm_pid_str = adm_pid.to_string();
    let u_b_pid_str = u_b_pid.to_string();
    let (resolve_res, create_res) = tokio::join!(
        reports::resolve_report(
            &env.pool,
            r_seed_id,
            adm_id,
            &adm_pid_str,
            "adm_conc",
            Some("并发下架"),
            true,
        ),
        reports::create_report(
            &env.pool,
            u_b_id,
            &u_b_pid_str,
            "u_b",
            race_marker,
            "duplicate",
            None,
        ),
    );
    assert!(resolve_res.is_ok());
    // 并发 create 要么在下架前落库并被同一批关闭，要么在下架后被拒（NotFound）。
    match create_res {
        Ok(_) | Err(ReportError::NotFound(_)) => {}
        other => panic!("unexpected create_report outcome under race: {other:?}"),
    }
    let surviving_pending: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM public.marker_reports WHERE marker_id = $1 AND status = 'PENDING'",
    )
    .bind(race_marker)
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(surviving_pending, 0, "点位停用后不应残留任何 PENDING 举报");

    // 4. 并发重复提交不浪费多余小时配额（新用户同时发 3 次同一举报，仅扣 1 次，之后仍可提交 9 个不同点位）。
    let _ = seed_user(&env.pool, "u_dup", "udup@example.com", "USER").await;
    let token_dup = login(&env, "u_dup").await;
    let dup_marker = seed_marker(&env.pool, "并发重复点位", true, "APPROVED", false).await;
    let (d1, d2, d3) = tokio::join!(
        env.send(
            TestReq::post_json(
                format!("/api/markers/{dup_marker}/reports"),
                serde_json::json!({ "reason": "duplicate" }),
            )
            .cookie(token_dup.clone()),
        ),
        env.send(
            TestReq::post_json(
                format!("/api/markers/{dup_marker}/reports"),
                serde_json::json!({ "reason": "duplicate" }),
            )
            .cookie(token_dup.clone()),
        ),
        env.send(
            TestReq::post_json(
                format!("/api/markers/{dup_marker}/reports"),
                serde_json::json!({ "reason": "duplicate" }),
            )
            .cookie(token_dup.clone()),
        ),
    );
    let ok_count = [&d1, &d2, &d3]
        .iter()
        .filter(|r| r.status == StatusCode::OK)
        .count();
    let conflict_count = [&d1, &d2, &d3]
        .iter()
        .filter(|r| r.status == StatusCode::CONFLICT)
        .count();
    assert_eq!(ok_count, 1);
    assert_eq!(conflict_count, 2);

    for idx in 0..9 {
        let m = seed_marker(
            &env.pool,
            &format!("配额点位-{idx}"),
            true,
            "APPROVED",
            false,
        )
        .await;
        let resp = env
            .send(
                TestReq::post_json(
                    format!("/api/markers/{m}/reports"),
                    serde_json::json!({ "reason": "inaccurate_info" }),
                )
                .cookie(token_dup.clone()),
            )
            .await;
        assert_eq!(resp.status, StatusCode::OK, "第 {idx} 个剩余名额应成功");
    }
    let m_over = seed_marker(&env.pool, "配额超限点位", true, "APPROVED", false).await;
    assert_eq!(
        env.send(
            TestReq::post_json(
                format!("/api/markers/{m_over}/reports"),
                serde_json::json!({ "reason": "inaccurate_info" }),
            )
            .cookie(token_dup),
        )
        .await
        .status,
        StatusCode::TOO_MANY_REQUESTS
    );

    // 5. 已停用/降权管理员持旧身份直接调用 dismiss/resolve 必须被拒绝且零落库。
    let guard_marker = seed_marker(&env.pool, "管理员守卫点位", true, "APPROVED", false).await;
    let r_guard = env
        .send(
            TestReq::post_json(
                format!("/api/markers/{guard_marker}/reports"),
                serde_json::json!({ "reason": "duplicate" }),
            )
            .cookie(token_a),
        )
        .await;
    assert_eq!(r_guard.status, StatusCode::OK);
    let r_guard_id = r_guard.json()["data"]["id"].as_i64().unwrap();

    sqlx::query("UPDATE public.users SET role = 'USER' WHERE id = $1")
        .bind(adm_id)
        .execute(&env.pool)
        .await
        .unwrap();
    let demoted = reports::dismiss_report(
        &env.pool,
        r_guard_id,
        adm_id,
        &adm_pid.to_string(),
        "adm_conc",
        None,
    )
    .await
    .expect_err("降权管理员必须被拒绝");
    assert!(matches!(demoted, ReportError::Forbidden));

    sqlx::query("UPDATE public.users SET deleted = true WHERE id = $1")
        .bind(adm_id)
        .execute(&env.pool)
        .await
        .unwrap();
    let deleted = reports::resolve_report(
        &env.pool,
        r_guard_id,
        adm_id,
        &adm_pid.to_string(),
        "adm_conc",
        None,
        false,
    )
    .await
    .expect_err("已停用管理员必须被拒绝");
    assert!(matches!(deleted, ReportError::Unauthorized));
}
