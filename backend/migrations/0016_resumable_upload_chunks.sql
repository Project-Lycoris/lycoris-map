-- 业务与 PostgreSQL 专项加固（阶段 1c：仅触碰 public.marker_image_uploads 与新建分片表）。
--
-- 滚动升级兼容性说明（详见 deploy/shanghai/README.md 与 deploy/production/README.md）：
--   * 单实例原地停机切换（停旧 -> `--migrate` -> 启新）：默认 `RESUMABLE_UPLOAD_CHUNKS_ENABLED=true` 即可安全升级，
--     新实例会自动兼容并完成 0013 在途写入到 `staged_bytes` 的上传。
--   * 若旧 0013 实例与新实例同时承接流量（零停机混合滚动升级）：
--       阶段 1：先在 `app.env` 配置 `RESUMABLE_UPLOAD_CHUNKS_ENABLED=false` 再上线新实例，确保新旧实例共用 `staged_bytes`；
--       阶段 2：待最后一个 0013 实例排空停止后，再移除该开关（或设为 `true`）启用分片表写入。

DO $$
DECLARE
    matched_name text;
    matched_count integer;
BEGIN
    -- 固定 deparser 展示参数，避免会话开启 quote_all_identifiers=on 时 pg_get_constraintdef 带引号导致匹配失败。
    PERFORM set_config('quote_all_identifiers', 'off', true);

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
