-- no-transaction
CREATE INDEX CONCURRENTLY idx_users_lower_username
    ON public.users (lower(username))
    WHERE username IS NOT NULL;
