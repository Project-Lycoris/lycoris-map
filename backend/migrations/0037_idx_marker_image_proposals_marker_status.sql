-- no-transaction
CREATE INDEX CONCURRENTLY idx_marker_image_proposals_marker_status
    ON public.marker_image_proposals (marker_id, status);
