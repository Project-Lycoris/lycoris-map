-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_marker_image_uploads_expired_cleanup
    ON public.marker_image_uploads (expires_at)
    WHERE status = 'EXPIRED';
