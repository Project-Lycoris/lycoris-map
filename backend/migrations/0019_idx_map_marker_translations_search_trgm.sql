-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_map_marker_translations_search_trgm
    ON public.map_marker_translations USING GIN (
        public.translation_search_text(title, description) gin_trgm_ops
    );
