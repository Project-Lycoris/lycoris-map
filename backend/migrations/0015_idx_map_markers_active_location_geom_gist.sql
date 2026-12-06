-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_map_markers_active_location_geom_gist
    ON public.map_markers USING GIST ((location::geometry))
    WHERE is_public AND review_status = 'APPROVED' AND NOT deactivated AND location IS NOT NULL;
