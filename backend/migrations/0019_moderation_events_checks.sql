-- 业务与 PostgreSQL 专项加固（阶段 1f：仅触碰 public.moderation_events 的 NOT VALID CHECK）。

ALTER TABLE public.moderation_events
    ADD CONSTRAINT ck_moderation_events_target_kind
        CHECK (target_kind IN ('marker', 'edit', 'image', 'user')) NOT VALID;
