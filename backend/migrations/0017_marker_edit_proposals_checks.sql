-- 业务与 PostgreSQL 专项加固（阶段 1d：仅触碰 public.marker_edit_proposals 的 NOT VALID CHECK）。

ALTER TABLE public.marker_edit_proposals
    ADD CONSTRAINT ck_marker_edit_proposals_status
        CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')) NOT VALID,
    ADD CONSTRAINT ck_marker_edit_proposals_categories_bounds
        CHECK (
            cardinality(categories) BETWEEN 1 AND 4
            AND array_ndims(categories) = 1
            AND array_lower(categories, 1) = 1
            AND CASE
                WHEN array_ndims(categories) = 1 THEN array_position(categories, NULL) IS NULL
                ELSE false
            END
        ) NOT VALID;
