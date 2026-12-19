-- Immutable digest of the original, normalized creation fields for keyed submissions.
-- Do not backfill from mutable marker content. Older rows use conservative replay checks.
ALTER TABLE public.map_markers ADD COLUMN creation_fingerprint bytea;
