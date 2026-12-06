-- 业务与 PostgreSQL 专项加固（阶段 3：无阻塞验证全部 CHECK 约束）。
--
-- `ALTER TABLE ... VALIDATE CONSTRAINT` 仅持 `SHARE UPDATE EXCLUSIVE` 锁，
-- 不阻塞线上读写；完成后所有约束 `convalidated = true`，满足 `verify-copy.py` 校验。

ALTER TABLE public.marker_image_uploads
    VALIDATE CONSTRAINT ck_marker_image_uploads_staged_bytes;

ALTER TABLE public.map_markers
    VALIDATE CONSTRAINT ck_map_markers_review_status,
    VALIDATE CONSTRAINT ck_map_markers_categories_bounds;

ALTER TABLE public.marker_edit_proposals
    VALIDATE CONSTRAINT ck_marker_edit_proposals_status,
    VALIDATE CONSTRAINT ck_marker_edit_proposals_categories_bounds;

ALTER TABLE public.marker_image_proposals
    VALIDATE CONSTRAINT ck_marker_image_proposals_status;

ALTER TABLE public.moderation_events
    VALIDATE CONSTRAINT ck_moderation_events_target_kind;

ALTER TABLE public.users
    VALIDATE CONSTRAINT ck_users_role;
