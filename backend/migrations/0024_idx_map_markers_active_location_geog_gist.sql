-- no-transaction
CREATE INDEX CONCURRENTLY idx_map_markers_active_location_geog_gist
    ON public.map_markers USING GIST (location)
    WHERE is_public AND review_status = 'APPROVED' AND NOT deactivated AND location IS NOT NULL;
