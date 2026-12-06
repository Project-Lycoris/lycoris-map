-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_marker_edit_proposals_marker_status
    ON public.marker_edit_proposals (marker_id, status);
