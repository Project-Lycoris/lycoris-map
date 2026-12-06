-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_marker_image_proposals_image_url
    ON public.marker_image_proposals (image_url);
