-- no-transaction
-- 业务与 PostgreSQL 专项加固（阶段 3：按表独立提交无阻塞 VALIDATE CONSTRAINT）。
--
-- 每张表单独 `VALIDATE CONSTRAINT` 后立即 `COMMIT`，仅持 `SHARE UPDATE EXCLUSIVE` 锁、
-- 不阻塞线上读写且不跨表持锁；完成后全部约束 `convalidated = true`，满足 `verify-copy.py` 校验。
DO $$
BEGIN
    ALTER TABLE public.marker_image_uploads
        VALIDATE CONSTRAINT ck_marker_image_uploads_staged_bytes;
    COMMIT;

    ALTER TABLE public.map_markers
        VALIDATE CONSTRAINT ck_map_markers_review_status,
        VALIDATE CONSTRAINT ck_map_markers_categories_bounds;
    COMMIT;

    ALTER TABLE public.marker_edit_proposals
        VALIDATE CONSTRAINT ck_marker_edit_proposals_status,
        VALIDATE CONSTRAINT ck_marker_edit_proposals_categories_bounds;
    COMMIT;

    ALTER TABLE public.marker_image_proposals
        VALIDATE CONSTRAINT ck_marker_image_proposals_status;
    COMMIT;

    ALTER TABLE public.moderation_events
        VALIDATE CONSTRAINT ck_moderation_events_target_kind;
    COMMIT;

    ALTER TABLE public.users
        VALIDATE CONSTRAINT ck_users_role;
    COMMIT;
END
$$;
