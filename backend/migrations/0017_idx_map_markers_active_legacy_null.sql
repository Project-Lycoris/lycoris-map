-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_map_markers_active_legacy_null
    ON public.map_markers (category, id)
    WHERE is_public AND review_status = 'APPROVED' AND NOT deactivated AND location IS NULL;
