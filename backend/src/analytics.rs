//! Privacy-preserving daily traffic counters and admin dashboard summary metrics.
//!
//! Public read handlers increment an in-memory [`TrafficRecorder`] buffer (zero DB
//! writes or row locks on the hot read path). A single background task flushes batched
//! deltas to `daily_traffic_stats` every 30 seconds and on graceful shutdown, while
//! `GET /api/admin/stats` combines persisted PostgreSQL rows with the live unflushed
//! buffer so admins always see current totals.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration as StdDuration;

use chrono::{DateTime, Duration, LocalResult, NaiveDate, TimeZone, Utc};
use chrono_tz::Asia::Shanghai;
use serde::Serialize;
use sqlx::{PgPool, Row};
use tokio::sync::watch;
use tokio::task::JoinHandle;

/// Periodic background flush interval for buffered traffic counts.
pub const TRAFFIC_FLUSH_INTERVAL: StdDuration = StdDuration::from_secs(30);

/// Defensive upper bound on distinct `(day, metric)` entries kept in memory if
/// PostgreSQL is unreachable for an extended period (5 metrics * ~200 days).
const MAX_BUFFERED_ENTRIES: usize = 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TrafficMetric {
    MapViews,
    PlaceViews,
    Searches,
    NearbyQueries,
    Submissions,
}

impl TrafficMetric {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MapViews => "map_views",
            Self::PlaceViews => "place_views",
            Self::Searches => "searches",
            Self::NearbyQueries => "nearby_queries",
            Self::Submissions => "submissions",
        }
    }
}

/// Current calendar date in `Asia/Shanghai` (consistent with business-day bucketing).
pub fn shanghai_today() -> NaiveDate {
    Utc::now().with_timezone(&Shanghai).date_naive()
}

/// Compute exact UTC `[start, end_exclusive)` bounds for an inclusive Shanghai
/// calendar date range so SQL queries use sargable `created_at >= $1 AND created_at < $2`
/// predicates instead of wrapping indexed timestamp columns in `AT TIME ZONE`.
pub fn shanghai_day_bounds_utc(
    start_day: NaiveDate,
    end_day_inclusive: NaiveDate,
) -> (DateTime<Utc>, DateTime<Utc>) {
    let start_local = start_day
        .and_hms_opt(0, 0, 0)
        .expect("00:00:00 is always valid");
    let end_exclusive_local = (end_day_inclusive + Duration::days(1))
        .and_hms_opt(0, 0, 0)
        .expect("00:00:00 is always valid");

    let resolve = |naive| match Shanghai.from_local_datetime(&naive) {
        LocalResult::Single(dt) => dt.with_timezone(&Utc),
        LocalResult::Ambiguous(earliest, _) => earliest.with_timezone(&Utc),
        LocalResult::None => Utc.from_utc_datetime(&naive),
    };
    (resolve(start_local), resolve(end_exclusive_local))
}

/// Thread-safe, lock-brief in-memory traffic accumulator that flushes in batches
/// so public reads never contend on PostgreSQL row locks or consume pool slots.
#[derive(Clone, Default)]
pub struct TrafficRecorder {
    counts: Arc<Mutex<HashMap<(NaiveDate, TrafficMetric), i64>>>,
}

impl TrafficRecorder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record a single event for today's `Asia/Shanghai` date without touching the DB.
    pub fn record(&self, metric: TrafficMetric) {
        self.record_on(shanghai_today(), metric);
    }

    /// Record a single event for an explicit Shanghai calendar day (useful in tests).
    pub fn record_on(&self, day: NaiveDate, metric: TrafficMetric) {
        let mut guard = self.counts.lock().unwrap_or_else(|e| e.into_inner());
        let key = (day, metric);
        if let Some(value) = guard.get_mut(&key) {
            *value = value.saturating_add(1);
        } else if guard.len() < MAX_BUFFERED_ENTRIES {
            guard.insert(key, 1);
        }
    }

    /// Snapshot currently buffered unflushed counts so admin stats reflect live traffic.
    pub fn snapshot(&self) -> HashMap<(NaiveDate, TrafficMetric), i64> {
        let guard = self.counts.lock().unwrap_or_else(|e| e.into_inner());
        guard.clone()
    }

    /// Drain all buffered counts and persist them in a single batched upsert.
    /// On DB failure, logs at `warn` level and restores the unsent deltas so
    /// transient outages do not lose counts.
    pub async fn flush(&self, pool: &PgPool) -> Result<usize, sqlx::Error> {
        let batch = {
            let mut guard = self.counts.lock().unwrap_or_else(|e| e.into_inner());
            if guard.is_empty() {
                return Ok(0);
            }
            std::mem::take(&mut *guard)
        };

        let mut days = Vec::with_capacity(batch.len());
        let mut metrics = Vec::with_capacity(batch.len());
        let mut counts = Vec::with_capacity(batch.len());
        for (&(day, metric), &delta) in &batch {
            if delta > 0 {
                days.push(day);
                metrics.push(metric.as_str().to_string());
                counts.push(delta);
            }
        }
        if days.is_empty() {
            return Ok(0);
        }

        let row_count = days.len();
        let result = sqlx::query(
            "INSERT INTO daily_traffic_stats (day, metric, count)
             SELECT d, m, c
             FROM UNNEST($1::date[], $2::text[], $3::bigint[]) AS t(d, m, c)
             ON CONFLICT (day, metric)
             DO UPDATE SET count = daily_traffic_stats.count + EXCLUDED.count",
        )
        .bind(&days)
        .bind(&metrics)
        .bind(&counts)
        .execute(pool)
        .await;

        match result {
            Ok(_) => Ok(row_count),
            Err(error) => {
                tracing::warn!(
                    entries = row_count,
                    error = %error,
                    "failed to flush buffered daily traffic stats; retaining counts in memory"
                );
                let mut guard = self.counts.lock().unwrap_or_else(|e| e.into_inner());
                for (key, delta) in batch {
                    if let Some(existing) = guard.get_mut(&key) {
                        *existing = existing.saturating_add(delta);
                    } else if guard.len() < MAX_BUFFERED_ENTRIES {
                        guard.insert(key, delta);
                    }
                }
                Err(error)
            }
        }
    }

    /// Run a periodic background flush task until `shutdown` signals `true`,
    /// performing one final flush before exiting.
    pub fn spawn_flush_loop(
        &self,
        pool: PgPool,
        mut shutdown: watch::Receiver<bool>,
    ) -> JoinHandle<()> {
        let recorder = self.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(TRAFFIC_FLUSH_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            // Skip immediate first tick at startup.
            ticker.tick().await;
            loop {
                tokio::select! {
                    _ = ticker.tick() => {
                        let _ = recorder.flush(&pool).await;
                    }
                    changed = shutdown.changed() => {
                        if changed.is_err() || *shutdown.borrow() {
                            break;
                        }
                    }
                }
            }
            let _ = recorder.flush(&pool).await;
        })
    }
}

/// Direct increment helper for explicit calendar day persistence (used in tests).
pub async fn increment_traffic_on(
    pool: &PgPool,
    day: NaiveDate,
    metric: TrafficMetric,
    delta: i64,
) -> Result<(), sqlx::Error> {
    if delta <= 0 {
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO daily_traffic_stats (day, metric, count)
         VALUES ($1, $2, $3)
         ON CONFLICT (day, metric)
         DO UPDATE SET count = daily_traffic_stats.count + EXCLUDED.count",
    )
    .bind(day)
    .bind(metric.as_str())
    .bind(delta)
    .execute(pool)
    .await?;
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminStatsResponse {
    pub days: i64,
    pub summary: AdminStatsSummary,
    pub category_breakdown: Vec<CategoryCount>,
    pub daily_traffic: Vec<DailyTrafficPoint>,
    pub daily_activity: Vec<DailyActivityPoint>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminStatsSummary {
    pub total_markers: i64,
    pub approved_markers: i64,
    pub pending_markers: i64,
    pub rejected_markers: i64,
    pub deactivated_markers: i64,
    pub pending_edits: i64,
    pub pending_images: i64,
    pub pending_reports: i64,
    pub total_pending: i64,
    pub total_users: i64,
    pub active_users: i64,
    pub today_views: i64,
    pub last_7_days_views: i64,
    pub last_30_days_views: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryCount {
    pub category: String,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyTrafficPoint {
    pub date: String,
    pub map_views: i64,
    pub place_views: i64,
    pub searches: i64,
    pub nearby_queries: i64,
    pub submissions: i64,
    pub total: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyActivityPoint {
    pub date: String,
    pub new_markers: i64,
    pub approved: i64,
    pub rejected: i64,
}

pub async fn query_admin_stats(
    pool: &PgPool,
    requested_days: i64,
    pending_traffic: &HashMap<(NaiveDate, TrafficMetric), i64>,
) -> Result<AdminStatsResponse, sqlx::Error> {
    query_admin_stats_for_day(pool, requested_days, shanghai_today(), pending_traffic).await
}

pub async fn query_admin_stats_for_day(
    pool: &PgPool,
    requested_days: i64,
    today: NaiveDate,
    pending_traffic: &HashMap<(NaiveDate, TrafficMetric), i64>,
) -> Result<AdminStatsResponse, sqlx::Error> {
    let days = requested_days.clamp(7, 90);
    let window_start = today - Duration::days(days - 1);
    let thirty_days_start = today - Duration::days(29);
    let seven_days_start = today - Duration::days(6);
    let query_start = window_start.min(thirty_days_start);
    let (range_start_utc, range_end_utc) = shanghai_day_bounds_utc(window_start, today);

    let marker_row = sqlx::query(
        "SELECT
            COUNT(*)::bigint AS total_markers,
            COUNT(*) FILTER (WHERE is_public AND review_status = 'APPROVED' AND NOT deactivated)::bigint AS approved_markers,
            COUNT(*) FILTER (WHERE review_status = 'PENDING' AND NOT deactivated)::bigint AS pending_markers,
            COUNT(*) FILTER (WHERE review_status = 'REJECTED' AND NOT deactivated)::bigint AS rejected_markers,
            COUNT(*) FILTER (WHERE deactivated)::bigint AS deactivated_markers
         FROM map_markers",
    )
    .fetch_one(pool)
    .await?;

    let pending_edits: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM marker_edit_proposals WHERE status = 'PENDING'",
    )
    .fetch_one(pool)
    .await?;

    let pending_images: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM marker_image_proposals WHERE status = 'PENDING'",
    )
    .fetch_one(pool)
    .await?;

    let pending_reports: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::bigint FROM marker_reports WHERE status = 'PENDING'")
            .fetch_one(pool)
            .await?;

    let user_row = sqlx::query(
        "SELECT
            COUNT(*)::bigint AS total_users,
            COUNT(*) FILTER (WHERE NOT deleted)::bigint AS active_users
         FROM users",
    )
    .fetch_one(pool)
    .await?;

    let category_rows = sqlx::query(
        "SELECT category, COUNT(*)::bigint AS count
         FROM map_markers
         WHERE is_public AND review_status = 'APPROVED' AND NOT deactivated
         GROUP BY category
         ORDER BY count DESC, category ASC",
    )
    .fetch_all(pool)
    .await?;

    let category_breakdown: Vec<CategoryCount> = category_rows
        .into_iter()
        .map(|row| CategoryCount {
            category: row.get("category"),
            count: row.get("count"),
        })
        .collect();

    let traffic_rows = sqlx::query(
        "SELECT day, metric, count
         FROM daily_traffic_stats
         WHERE day >= $1 AND day <= $2",
    )
    .bind(query_start)
    .bind(today)
    .fetch_all(pool)
    .await?;

    let mut traffic_map: HashMap<NaiveDate, (i64, i64, i64, i64, i64)> = HashMap::new();
    let mut today_views: i64 = 0;
    let mut last_7_days_views: i64 = 0;
    let mut last_30_days_views: i64 = 0;

    let mut apply_metric = |day: NaiveDate, metric: &str, count: i64| {
        if day < query_start || day > today || count <= 0 {
            return;
        }
        let entry = traffic_map.entry(day).or_insert((0, 0, 0, 0, 0));
        let is_view_metric = match metric {
            "map_views" => {
                entry.0 += count;
                true
            }
            "place_views" => {
                entry.1 += count;
                true
            }
            "searches" => {
                entry.2 += count;
                true
            }
            "nearby_queries" => {
                entry.3 += count;
                true
            }
            "submissions" => {
                entry.4 += count;
                false
            }
            _ => false,
        };
        if is_view_metric {
            if day == today {
                today_views += count;
            }
            if day >= seven_days_start {
                last_7_days_views += count;
            }
            if day >= thirty_days_start {
                last_30_days_views += count;
            }
        }
    };

    for row in traffic_rows {
        let day: NaiveDate = row.get("day");
        let metric: String = row.get("metric");
        let count: i64 = row.get("count");
        apply_metric(day, &metric, count);
    }
    for (&(day, metric), &count) in pending_traffic {
        apply_metric(day, metric.as_str(), count);
    }

    let marker_daily_rows = sqlx::query(
        "SELECT (created_at AT TIME ZONE 'Asia/Shanghai')::date AS day, COUNT(*)::bigint AS count
         FROM map_markers
         WHERE created_at >= $1
           AND created_at < $2
         GROUP BY 1",
    )
    .bind(range_start_utc)
    .bind(range_end_utc)
    .fetch_all(pool)
    .await?;

    let mut new_markers_by_day: HashMap<NaiveDate, i64> = HashMap::new();
    for row in marker_daily_rows {
        let day: NaiveDate = row.get("day");
        let count: i64 = row.get("count");
        new_markers_by_day.insert(day, count);
    }

    let moderation_daily_rows = sqlx::query(
        "SELECT
            (created_at AT TIME ZONE 'Asia/Shanghai')::date AS day,
            COUNT(*) FILTER (WHERE action IN ('approve', 'approve_with_changes'))::bigint AS approved,
            COUNT(*) FILTER (WHERE action = 'reject')::bigint AS rejected
         FROM moderation_events
         WHERE created_at >= $1
           AND created_at < $2
         GROUP BY 1",
    )
    .bind(range_start_utc)
    .bind(range_end_utc)
    .fetch_all(pool)
    .await?;

    let mut moderation_by_day: HashMap<NaiveDate, (i64, i64)> = HashMap::new();
    for row in moderation_daily_rows {
        let day: NaiveDate = row.get("day");
        let approved: i64 = row.get("approved");
        let rejected: i64 = row.get("rejected");
        moderation_by_day.insert(day, (approved, rejected));
    }

    let mut daily_traffic = Vec::with_capacity(days as usize);
    let mut daily_activity = Vec::with_capacity(days as usize);
    for offset in 0..days {
        let day = window_start + Duration::days(offset);
        let date = day.format("%Y-%m-%d").to_string();
        let (map_views, place_views, searches, nearby_queries, submissions) =
            traffic_map.get(&day).copied().unwrap_or((0, 0, 0, 0, 0));
        daily_traffic.push(DailyTrafficPoint {
            date: date.clone(),
            map_views,
            place_views,
            searches,
            nearby_queries,
            submissions,
            total: map_views + place_views + searches + nearby_queries,
        });
        let new_markers = new_markers_by_day.get(&day).copied().unwrap_or(0);
        let (approved, rejected) = moderation_by_day.get(&day).copied().unwrap_or((0, 0));
        daily_activity.push(DailyActivityPoint {
            date,
            new_markers,
            approved,
            rejected,
        });
    }

    let pending_markers: i64 = marker_row.get("pending_markers");
    Ok(AdminStatsResponse {
        days,
        summary: AdminStatsSummary {
            total_markers: marker_row.get("total_markers"),
            approved_markers: marker_row.get("approved_markers"),
            pending_markers,
            rejected_markers: marker_row.get("rejected_markers"),
            deactivated_markers: marker_row.get("deactivated_markers"),
            pending_edits,
            pending_images,
            pending_reports,
            total_pending: pending_markers + pending_edits + pending_images,
            total_users: user_row.get("total_users"),
            active_users: user_row.get("active_users"),
            today_views,
            last_7_days_views,
            last_30_days_views,
        },
        category_breakdown,
        daily_traffic,
        daily_activity,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metric_names_match_sql_check_constraint() {
        assert_eq!(TrafficMetric::MapViews.as_str(), "map_views");
        assert_eq!(TrafficMetric::PlaceViews.as_str(), "place_views");
        assert_eq!(TrafficMetric::Searches.as_str(), "searches");
        assert_eq!(TrafficMetric::NearbyQueries.as_str(), "nearby_queries");
        assert_eq!(TrafficMetric::Submissions.as_str(), "submissions");
    }

    #[test]
    fn shanghai_day_bounds_map_cleanly_to_utc_minus_eight_hours() {
        let day = NaiveDate::from_ymd_opt(2026, 12, 9).unwrap();
        let (start, end) = shanghai_day_bounds_utc(day, day);
        assert_eq!(start.to_rfc3339(), "2026-12-08T16:00:00+00:00");
        assert_eq!(end.to_rfc3339(), "2026-12-09T16:00:00+00:00");
    }

    #[test]
    fn traffic_recorder_aggregates_in_memory_without_db_calls() {
        let recorder = TrafficRecorder::new();
        let day = NaiveDate::from_ymd_opt(2026, 12, 9).unwrap();
        recorder.record_on(day, TrafficMetric::MapViews);
        recorder.record_on(day, TrafficMetric::MapViews);
        recorder.record_on(day, TrafficMetric::Searches);

        let snap = recorder.snapshot();
        assert_eq!(snap.get(&(day, TrafficMetric::MapViews)), Some(&2));
        assert_eq!(snap.get(&(day, TrafficMetric::Searches)), Some(&1));
    }

    #[test]
    fn stats_response_serializes_in_camel_case_contract() {
        let payload = AdminStatsResponse {
            days: 30,
            summary: AdminStatsSummary {
                total_markers: 10,
                approved_markers: 7,
                pending_markers: 2,
                rejected_markers: 1,
                deactivated_markers: 0,
                pending_edits: 1,
                pending_images: 0,
                pending_reports: 2,
                total_pending: 3,
                total_users: 5,
                active_users: 4,
                today_views: 42,
                last_7_days_views: 180,
                last_30_days_views: 650,
            },
            category_breakdown: vec![CategoryCount {
                category: "accessible_toilet".to_string(),
                count: 7,
            }],
            daily_traffic: vec![DailyTrafficPoint {
                date: "2026-12-09".to_string(),
                map_views: 20,
                place_views: 12,
                searches: 6,
                nearby_queries: 4,
                submissions: 2,
                total: 42,
            }],
            daily_activity: vec![DailyActivityPoint {
                date: "2026-12-09".to_string(),
                new_markers: 2,
                approved: 1,
                rejected: 0,
            }],
        };
        let json = serde_json::to_value(&payload).expect("serialize AdminStatsResponse");
        assert_eq!(json["days"], 30);
        assert_eq!(json["summary"]["totalPending"], 3);
        assert_eq!(json["summary"]["pendingReports"], 2);
        assert_eq!(json["summary"]["last7DaysViews"], 180);
        assert_eq!(json["summary"]["last30DaysViews"], 650);
        assert_eq!(
            json["categoryBreakdown"][0]["category"],
            "accessible_toilet"
        );
        assert_eq!(json["dailyTraffic"][0]["mapViews"], 20);
        assert_eq!(json["dailyTraffic"][0]["nearbyQueries"], 4);
        assert_eq!(json["dailyActivity"][0]["newMarkers"], 2);
    }
}
