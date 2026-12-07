-- no-transaction
-- Do NOT use IF NOT EXISTS: an interrupted CONCURRENTLY build leaves an INVALID index;
-- failing loudly prevents SQLx from recording success until DROP INDEX CONCURRENTLY clears it.
CREATE INDEX CONCURRENTLY idx_map_markers_active_location_geom_gist
    ON public.map_markers USING GIST ((location::geometry))
    WHERE is_public AND review_status = 'APPROVED' AND NOT deactivated AND location IS NOT NULL;
