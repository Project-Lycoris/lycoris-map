-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_map_markers_mark_image
    ON public.map_markers (mark_image)
    WHERE mark_image IS NOT NULL;
