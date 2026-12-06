-- no-transaction
CREATE INDEX CONCURRENTLY idx_users_lower_email
    ON public.users (lower(email))
    WHERE email IS NOT NULL;
