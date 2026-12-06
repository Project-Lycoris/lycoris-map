-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_map_markers_pending_public
    ON public.map_markers (updated_at DESC, id DESC)
    WHERE is_public AND review_status = 'PENDING' AND NOT deactivated;
