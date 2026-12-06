-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_marker_favorites_marker_id
    ON public.marker_favorites (marker_id);
