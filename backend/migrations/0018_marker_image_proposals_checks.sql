-- 业务与 PostgreSQL 专项加固（阶段 1e：仅触碰 public.marker_image_proposals 的 NOT VALID CHECK）。

ALTER TABLE public.marker_image_proposals
    ADD CONSTRAINT ck_marker_image_proposals_status
        CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')) NOT VALID;
