-- 业务与 PostgreSQL 专项加固（阶段 1g：仅触碰 public.users 的 NOT VALID CHECK）。
-- 使用 `COLLATE "C"` 做与数据库区域设置无关的纯 ASCII 大小写折叠（兼容土耳其语等 locale 下 'admin'）。

ALTER TABLE public.users
    ADD CONSTRAINT ck_users_role
        CHECK (upper(role COLLATE "C") IN ('USER', 'ADMIN')) NOT VALID;
