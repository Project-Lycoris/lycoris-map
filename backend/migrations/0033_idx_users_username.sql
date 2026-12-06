-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_username
    ON public.users (username)
    WHERE username IS NOT NULL;
