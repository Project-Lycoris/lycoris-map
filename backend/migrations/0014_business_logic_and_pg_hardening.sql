-- 业务与 PostgreSQL 专项加固迁移（短事务 DDL，所有索引均拆分至 0015..0036 独立 CONCURRENTLY 迁移）。
--
-- 包含：
--   1. `pg_trgm` 扩展及覆盖全检索字段的 IMMUTABLE 规范化检索函数
--      `marker_search_text` / `translation_search_text`（供 0018/0019 GIN 三元组索引与查询共用）；
--   2. `map_markers.reviewed_at` 独立审核决策时间戳列及历史回填，避免管理员直编覆盖拒绝时间；
--   3. 断点续传分片表 `marker_image_upload_chunks`，严格校验并替换旧匿名 staged_bytes 约束，
--      消除 O(N^2) bytea 拼接写放大且保留 0013 在途上传向前兼容；
--   4. 存量数组基数规范化与全量已验证（validated）CHECK 约束，满足 `verify-copy.py` 的
--      `unvalidatedConstraints == 0` 检查，不留不可更新的历史异常行。
--
-- 维护与上线说明：
--   * 本迁移不含整表重建或长耗时建索引；全部 22 个索引在 0015..0036 中各自以 `-- no-transaction`
--     + 单语句 `CREATE INDEX CONCURRENTLY` 构建，不阻塞线上读写。
--   * 若采用多实例滚动升级（0013 与 0014 并存），阶段 1 请先设置
--     `RESUMABLE_UPLOAD_CHUNKS_ENABLED=false`（新实例兼容读写旧 staged_bytes），
--     待全部 0013 实例下线后再切换为 `true` 启用分片表写入；单实例切换保持默认 `true` 即可。

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. 统一检索文本函数（IMMUTABLE + PARALLEL SAFE，供 0015 部分 GIN 三元组索引与查询共享）。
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

-- 2. 独立记录点位审核决策时间，与直编 updated_at 解耦。
ALTER TABLE public.map_markers
    ADD COLUMN reviewed_at timestamptz;

UPDATE public.map_markers m
SET reviewed_at = coalesce(
    (
        SELECT max(e.created_at)
        FROM public.moderation_events e
        WHERE e.target_kind = 'marker'
          AND e.target_id = m.id
          AND e.action IN ('approve', 'approve_with_changes', 'reject')
    ),
    m.updated_at
)
WHERE m.review_status <> 'PENDING'
  AND m.reviewed_at IS NULL;

-- 3. 断点续传分片表与旧匿名约束严格替换。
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
    );

CREATE TABLE public.marker_image_upload_chunks (
    upload_id uuid NOT NULL
        REFERENCES public.marker_image_uploads(upload_id) ON DELETE CASCADE,
    chunk_offset integer NOT NULL CHECK (chunk_offset >= 0),
    chunk_bytes bytea NOT NULL CHECK (octet_length(chunk_bytes) BETWEEN 1 AND 262144),
    PRIMARY KEY (upload_id, chunk_offset)
);

-- 4. 存量数组基数兜底修复后，添加全量已验证（validated）CHECK 约束。
UPDATE public.map_markers
SET categories = CASE
    WHEN cardinality(categories) = 0 THEN ARRAY[category::text]
    WHEN cardinality(categories) > 4 THEN categories[1:4]
    ELSE categories
END
WHERE cardinality(categories) = 0 OR cardinality(categories) > 4;

UPDATE public.marker_edit_proposals
SET categories = CASE
    WHEN cardinality(categories) = 0 THEN ARRAY[category::text]
    WHEN cardinality(categories) > 4 THEN categories[1:4]
    ELSE categories
END
WHERE cardinality(categories) = 0 OR cardinality(categories) > 4;

ALTER TABLE public.map_markers
    ADD CONSTRAINT ck_map_markers_review_status
        CHECK (review_status IN ('PENDING', 'APPROVED', 'REJECTED')),
    ADD CONSTRAINT ck_map_markers_categories_bounds
        CHECK (cardinality(categories) BETWEEN 1 AND 4);

ALTER TABLE public.marker_edit_proposals
    ADD CONSTRAINT ck_marker_edit_proposals_status
        CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    ADD CONSTRAINT ck_marker_edit_proposals_categories_bounds
        CHECK (cardinality(categories) BETWEEN 1 AND 4);

ALTER TABLE public.marker_image_proposals
    ADD CONSTRAINT ck_marker_image_proposals_status
        CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED'));

ALTER TABLE public.moderation_events
    ADD CONSTRAINT ck_moderation_events_target_kind
        CHECK (target_kind IN ('marker', 'edit', 'image', 'user'));

ALTER TABLE public.users
    ADD CONSTRAINT ck_users_role
        CHECK (upper(role) IN ('USER', 'ADMIN'));
