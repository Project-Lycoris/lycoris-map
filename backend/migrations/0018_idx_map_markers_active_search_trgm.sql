-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_map_markers_active_search_trgm
    ON public.map_markers USING GIN (
        public.marker_search_text(title, description, category, categories, opening_hours_note) gin_trgm_ops
    )
    WHERE is_public AND review_status = 'APPROVED' AND NOT deactivated;
