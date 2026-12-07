-- no-transaction
CREATE INDEX CONCURRENTLY idx_marker_image_proposals_image_url
    ON public.marker_image_proposals (image_url);
