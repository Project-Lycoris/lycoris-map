//! Privacy-preserving daily traffic counters and admin dashboard summary metrics.
//!
//! Records only aggregate daily counts in `daily_traffic_stats` (zero PII, IPs, or cookies)
//! and combines them with live PostgreSQL marker/user/moderation aggregates for `GET /api/admin/stats`.

use std::collections::HashMap;

use chrono::{Duration, NaiveDate, Utc};
use chrono_tz::Asia::Shanghai;
use serde::Serialize;
use sqlx::{PgPool, Row};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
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

/// Non-blocking increment so traffic counting never adds latency to or fails public requests.
pub fn record_traffic(pool: PgPool, metric: TrafficMetric) {
    tokio::spawn(async move {
        if let Err(error) = increment_traffic(&pool, metric).await {
            tracing::debug!(metric = metric.as_str(), error = %error, "failed to record daily traffic metric");
        }
    });
}

/// Direct increment helper used by background recording and integration tests.
pub async fn increment_traffic(pool: &PgPool, metric: TrafficMetric) -> Result<(), sqlx::Error> {
    let today = Utc::now().with_timezone(&Shanghai).date_naive();
    sqlx::query(
        "INSERT INTO daily_traffic_stats (day, metric, count)
         VALUES ($1, $2, 1)
         ON CONFLICT (day, metric)
         DO UPDATE SET count = daily_traffic_stats.count + 1",
    )
    .bind(today)
    .bind(metric.as_str())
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
) -> Result<AdminStatsResponse, sqlx::Error> {
    let days = requested_days.clamp(7, 90);
    let today = Utc::now().with_timezone(&Shanghai).date_naive();
    let window_start = today - Duration::days(days - 1);
    let thirty_days_start = today - Duration::days(29);
    let seven_days_start = today - Duration::days(6);
    let query_start = window_start.min(thirty_days_start);

    let marker_row = sqlx::query(
        "SELECT
            COUNT(*)::bigint AS total_markers,
            COUNT(*) FILTER (WHERE review_status = 'APPROVED' AND NOT deactivated)::bigint AS approved_markers,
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
         WHERE review_status = 'APPROVED' AND NOT deactivated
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

    for row in traffic_rows {
        let day: NaiveDate = row.get("day");
        let metric: String = row.get("metric");
        let count: i64 = row.get("count");
        let entry = traffic_map.entry(day).or_insert((0, 0, 0, 0, 0));
        let is_view_metric = match metric.as_str() {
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
    }

    let marker_daily_rows = sqlx::query(
        "SELECT (created_at AT TIME ZONE 'Asia/Shanghai')::date AS day, COUNT(*)::bigint AS count
         FROM map_markers
         WHERE (created_at AT TIME ZONE 'Asia/Shanghai')::date >= $1
           AND (created_at AT TIME ZONE 'Asia/Shanghai')::date <= $2
         GROUP BY 1",
    )
    .bind(window_start)
    .bind(today)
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
         WHERE (created_at AT TIME ZONE 'Asia/Shanghai')::date >= $1
           AND (created_at AT TIME ZONE 'Asia/Shanghai')::date <= $2
         GROUP BY 1",
    )
    .bind(window_start)
    .bind(today)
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
