-- 业务与 PostgreSQL 专项加固（阶段 1：纯元数据短锁 DDL，不在排他锁内执行全表扫描或回填）。
--
-- 拆分设计（严格遵循 PostgreSQL 零停机迁移锁级别）：
--   * 0014（本文件）：扩展、IMMUTABLE 检索函数、ADD COLUMN reviewed_at（PG 11+ 元数据操作）、
--     审核状态变迁触发器（兼容 0013 混合版本写入）、断点续传分片表、以及 7 个 `NOT VALID`
--     CHECK 约束（只持毫秒级元数据锁，不扫描全表）；
--   * 0015：行级更新回填 `reviewed_at` 与保留 `venue_type` 合法性的 `categories` 兜底修复
--     （无表级排他锁）；
--   * 0016：对 7 个 CHECK 约束逐个 `VALIDATE CONSTRAINT`（仅持 SHARE UPDATE EXCLUSIVE，
--     不阻塞读写，且最终满足 `verify-copy.py` 的 `unvalidatedConstraints == 0`）；
--   * 0017..0038：22 个独立 `-- no-transaction` 单语句 `CREATE INDEX CONCURRENTLY` 迁移
--     （不带 `IF NOT EXISTS`，避免中断遗留 INVALID 索引在重试时被静默标记为成功）。

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. 统一检索文本函数（IMMUTABLE + PARALLEL SAFE，供 0020/0021 部分 GIN 三元组索引与查询共享）。
CREATE OR REPLACE FUNCTION public.marker_search_text(
    p_title text,
    p_description text,
    p_category text,
    p_categories text[],
    p_opening_hours_note text
) RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT lower(
        coalesce(p_title, '') || ' '
        || coalesce(p_description, '') || ' '
        || coalesce(p_category, '') || ' '
        || coalesce(array_to_string(p_categories, ' '), '') || ' '
        || coalesce(p_opening_hours_note, '')
    )
$$;

CREATE OR REPLACE FUNCTION public.translation_search_text(
    p_title text,
    p_description text
) RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT lower(coalesce(p_title, '') || ' ' || coalesce(p_description, ''))
$$;

-- 2. 独立记录点位审核决策时间，并在数据库边界兜底追踪旧实例的状态变更。
ALTER TABLE public.map_markers
    ADD COLUMN reviewed_at timestamptz;

CREATE OR REPLACE FUNCTION public.sync_marker_reviewed_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.review_status <> 'PENDING' AND NEW.reviewed_at IS NULL THEN
            NEW.reviewed_at := coalesce(NEW.updated_at, now());
        END IF;
    ELSIF NEW.review_status IS DISTINCT FROM OLD.review_status THEN
        IF NEW.review_status = 'PENDING' THEN
            NEW.reviewed_at := NULL;
        ELSIF NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at THEN
            NEW.reviewed_at := now();
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER map_markers_track_reviewed_at
    BEFORE INSERT OR UPDATE ON public.map_markers
    FOR EACH ROW
    EXECUTE FUNCTION public.sync_marker_reviewed_at();

-- 3. 断点续传分片表与旧匿名约束严格替换（marker_image_uploads 仅存少量临时上传会话）。
DO $$
DECLARE
    matched_name text;
    matched_count integer;
BEGIN
    SELECT count(*), min(c.conname)
    INTO matched_count, matched_name
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'marker_image_uploads'
      AND c.contype = 'c'
      AND c.conname <> 'ck_marker_image_uploads_staged_bytes'
      AND pg_get_constraintdef(c.oid) LIKE '%octet_length(staged_bytes)%'
      AND pg_get_constraintdef(c.oid) LIKE '%received_bytes%'
      AND pg_get_constraintdef(c.oid) LIKE '%UPLOADING%';

    IF matched_count <> 1 OR matched_name IS NULL THEN
        RAISE EXCEPTION
            'Expected exactly 1 legacy staged_bytes CHECK constraint on public.marker_image_uploads, found %',
            matched_count;
    END IF;

    EXECUTE format(
        'ALTER TABLE public.marker_image_uploads DROP CONSTRAINT %I',
        matched_name
    );
END
$$;

ALTER TABLE public.marker_image_uploads
    ADD CONSTRAINT ck_marker_image_uploads_staged_bytes CHECK (
        (status = 'UPLOADING'
            AND (octet_length(staged_bytes) = 0 OR octet_length(staged_bytes) = received_bytes))
        OR (status <> 'UPLOADING' AND octet_length(staged_bytes) = 0)
    ) NOT VALID;

CREATE TABLE public.marker_image_upload_chunks (
    upload_id uuid NOT NULL
        REFERENCES public.marker_image_uploads(upload_id) ON DELETE CASCADE,
    chunk_offset integer NOT NULL CHECK (chunk_offset >= 0),
    chunk_bytes bytea NOT NULL CHECK (octet_length(chunk_bytes) BETWEEN 1 AND 262144),
    PRIMARY KEY (upload_id, chunk_offset)
);

-- 4. 先以 NOT VALID 登记约束（元数据级短锁，立即可拦新坏写），再由 0015 修复、0016 无阻塞 VALIDATE。
ALTER TABLE public.map_markers
    ADD CONSTRAINT ck_map_markers_review_status
        CHECK (review_status IN ('PENDING', 'APPROVED', 'REJECTED')) NOT VALID,
    ADD CONSTRAINT ck_map_markers_categories_bounds
        CHECK (cardinality(categories) BETWEEN 1 AND 4) NOT VALID;

ALTER TABLE public.marker_edit_proposals
    ADD CONSTRAINT ck_marker_edit_proposals_status
        CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')) NOT VALID,
    ADD CONSTRAINT ck_marker_edit_proposals_categories_bounds
        CHECK (cardinality(categories) BETWEEN 1 AND 4) NOT VALID;

ALTER TABLE public.marker_image_proposals
    ADD CONSTRAINT ck_marker_image_proposals_status
        CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')) NOT VALID;

ALTER TABLE public.moderation_events
    ADD CONSTRAINT ck_moderation_events_target_kind
        CHECK (target_kind IN ('marker', 'edit', 'image', 'user')) NOT VALID;

ALTER TABLE public.users
    ADD CONSTRAINT ck_users_role
        CHECK (upper(role) IN ('USER', 'ADMIN')) NOT VALID;
