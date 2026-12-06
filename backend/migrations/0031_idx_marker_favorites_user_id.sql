-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_marker_favorites_user_id
    ON public.marker_favorites (user_public_id, id ASC);
