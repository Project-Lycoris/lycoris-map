-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_map_markers_user_public_id
    ON public.map_markers (user_public_id, created_at DESC, id DESC)
    WHERE user_public_id IS NOT NULL;
