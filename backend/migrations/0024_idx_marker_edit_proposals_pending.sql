-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_marker_edit_proposals_pending
    ON public.marker_edit_proposals (created_at DESC, id DESC)
    WHERE status = 'PENDING';
