-- 业务与 PostgreSQL 专项加固（阶段 1g：仅触碰 public.users 的 NOT VALID CHECK）。

ALTER TABLE public.users
    ADD CONSTRAINT ck_users_role
        CHECK (upper(role) IN ('USER', 'ADMIN')) NOT VALID;
