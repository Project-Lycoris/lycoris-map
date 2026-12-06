-- no-transaction
CREATE INDEX CONCURRENTLY idx_marker_image_proposals_pending
    ON public.marker_image_proposals (created_at DESC, id DESC)
    WHERE status = 'PENDING';
