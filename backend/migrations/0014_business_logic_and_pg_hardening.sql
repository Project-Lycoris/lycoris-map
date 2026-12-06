-- 业务与 PostgreSQL 专项加固迁移（只追加，绝不修改既有迁移 0001..0013）。
--
-- 包含：
--   1. PostGIS 2D 几何部分 GiST 索引与含 `NOT deactivated` 的地理部分 GiST 索引，
--      让视口框选（viewport）与邻近查询（nearby / nearby-duplicates）均走空间索引；
--   2. `pg_trgm` 扩展及部分 GIN 三元组索引，加速公开点位与译文模糊检索；
--   3. 运营审核队列、用户投稿/统计、图片授权反查、收藏排序与用户登录/查重的缺失索引
--      （`users` 保持非唯一索引，兼容历史重复账号）；
--   4. 断点续传分片表 `marker_image_upload_chunks`，将分片写入从 O(N^2) bytea 拼接
--      降为 O(1) 追加，同时保留旧 `staged_bytes` 列的向后兼容；
--   5. 受控枚举与数组基数的 `NOT VALID` CHECK 约束（不阻断历史存量行，且不限制
--      legacy 异常坐标的既有迁移/空间回归语义）。

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. PostGIS 空间索引（均限定有效公开已审核点位）。
CREATE INDEX idx_map_markers_active_location_geom_gist
    ON public.map_markers USING GIST ((location::geometry))
    WHERE is_public AND review_status = 'APPROVED' AND NOT deactivated AND location IS NOT NULL;

CREATE INDEX idx_map_markers_active_location_geog_gist
    ON public.map_markers USING GIST (location)
    WHERE is_public AND review_status = 'APPROVED' AND NOT deactivated AND location IS NOT NULL;

CREATE INDEX idx_map_markers_active_legacy_null
    ON public.map_markers (category, id)
    WHERE is_public AND review_status = 'APPROVED' AND NOT deactivated AND location IS NULL;

-- 2. 模糊检索 GIN 三元组索引。
CREATE INDEX idx_map_markers_active_title_trgm
    ON public.map_markers USING GIN (lower(title) gin_trgm_ops)
    WHERE is_public AND review_status = 'APPROVED' AND NOT deactivated;

CREATE INDEX idx_map_markers_active_desc_trgm
    ON public.map_markers USING GIN (lower(description) gin_trgm_ops)
    WHERE is_public AND review_status = 'APPROVED' AND NOT deactivated AND description IS NOT NULL;

CREATE INDEX idx_map_marker_translations_title_trgm
    ON public.map_marker_translations USING GIN (lower(title) gin_trgm_ops);

CREATE INDEX idx_map_marker_translations_desc_trgm
    ON public.map_marker_translations USING GIN (lower(description) gin_trgm_ops)
    WHERE description IS NOT NULL;

-- 3. 审核队列、个人投稿/统计、媒体授权、收藏与账号查询索引。
CREATE INDEX idx_map_markers_pending_public
    ON public.map_markers (updated_at DESC, id DESC)
    WHERE is_public AND review_status = 'PENDING' AND NOT deactivated;

CREATE INDEX idx_map_markers_user_public_id
    ON public.map_markers (user_public_id, created_at DESC, id DESC)
    WHERE user_public_id IS NOT NULL;

CREATE INDEX idx_map_markers_mark_image
    ON public.map_markers (mark_image)
    WHERE mark_image IS NOT NULL;

CREATE INDEX idx_map_markers_updated_id
    ON public.map_markers (updated_at DESC, id DESC);

CREATE INDEX idx_marker_edit_proposals_pending
    ON public.marker_edit_proposals (created_at DESC, id DESC)
    WHERE status = 'PENDING';

CREATE INDEX idx_marker_edit_proposals_marker_status
    ON public.marker_edit_proposals (marker_id, status);

CREATE INDEX idx_marker_edit_proposals_proposer
    ON public.marker_edit_proposals (proposer_public_id, created_at DESC, id DESC)
    WHERE proposer_public_id IS NOT NULL;

CREATE INDEX idx_marker_image_proposals_pending
    ON public.marker_image_proposals (created_at DESC, id DESC)
    WHERE status = 'PENDING';

CREATE INDEX idx_marker_image_proposals_image_url
    ON public.marker_image_proposals (image_url);

CREATE INDEX idx_marker_image_proposals_marker_status
    ON public.marker_image_proposals (marker_id, status);

CREATE INDEX idx_marker_image_proposals_proposer
    ON public.marker_image_proposals (proposer_public_id, created_at DESC, id DESC)
    WHERE proposer_public_id IS NOT NULL;

CREATE INDEX idx_marker_favorites_user_id
    ON public.marker_favorites (user_public_id, id ASC);

CREATE INDEX idx_marker_favorites_marker_id
    ON public.marker_favorites (marker_id);

-- 非唯一索引：历史库允许重复用户名/邮箱，仅加速查重与登录，不引入唯一冲突。
CREATE INDEX idx_users_username
    ON public.users (username)
    WHERE username IS NOT NULL;

CREATE INDEX idx_users_lower_username
    ON public.users (lower(username))
    WHERE username IS NOT NULL;

CREATE INDEX idx_users_lower_email
    ON public.users (lower(email))
    WHERE email IS NOT NULL;

-- 4. 断点续传分片存储表（消除 staged_bytes || chunk 的 O(N^2) TOAST/WAL 写放大）。
DO $$
DECLARE
    constraint_name text;
BEGIN
    SELECT c.conname
    INTO constraint_name
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'marker_image_uploads'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%octet_length(staged_bytes)%';

    IF constraint_name IS NOT NULL THEN
        EXECUTE format(
            'ALTER TABLE public.marker_image_uploads DROP CONSTRAINT %I',
            constraint_name
        );
    END IF;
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

CREATE INDEX idx_marker_image_uploads_expired_cleanup
    ON public.marker_image_uploads (expires_at)
    WHERE status = 'EXPIRED';

-- 5. 受控状态与基数 CHECK 约束（NOT VALID：不阻断历史异常行，仅约束新写入/更新）。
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
