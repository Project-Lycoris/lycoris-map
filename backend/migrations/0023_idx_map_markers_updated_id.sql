-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_map_markers_updated_id
    ON public.map_markers (updated_at DESC, id DESC);
