-- no-transaction
CREATE INDEX CONCURRENTLY idx_users_username
    ON public.users (username)
    WHERE username IS NOT NULL;
