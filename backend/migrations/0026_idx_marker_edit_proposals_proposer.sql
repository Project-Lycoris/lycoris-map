-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_marker_edit_proposals_proposer
    ON public.marker_edit_proposals (proposer_public_id, created_at DESC, id DESC)
    WHERE proposer_public_id IS NOT NULL;
