-- no-transaction
CREATE INDEX CONCURRENTLY idx_marker_favorites_marker_id
    ON public.marker_favorites (marker_id);
