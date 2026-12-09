-- Privacy-preserving daily traffic counters for the admin dashboard overview.
-- Stores only aggregate per-day event totals with zero PII, IPs, or user identifiers.
CREATE TABLE IF NOT EXISTS daily_traffic_stats (
    day   DATE   NOT NULL,
    metric TEXT  NOT NULL CHECK (metric IN ('map_views', 'place_views', 'searches', 'nearby_queries', 'submissions')),
    count BIGINT NOT NULL DEFAULT 0 CHECK (count >= 0),
    PRIMARY KEY (day, metric)
);

CREATE INDEX IF NOT EXISTS daily_traffic_stats_day_idx ON daily_traffic_stats (day DESC);
