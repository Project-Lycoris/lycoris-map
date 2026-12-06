-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_lower_email
    ON public.users (lower(email))
    WHERE email IS NOT NULL;
