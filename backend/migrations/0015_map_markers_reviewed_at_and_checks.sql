-- 业务与 PostgreSQL 专项加固（阶段 1b：仅触碰 public.map_markers 的短锁元数据 DDL）。
-- 不在本事务内扫描全表或触碰其他存量表，杜绝与上传完成/提案审核的跨表锁序死锁。

ALTER TABLE public.map_markers
    ADD COLUMN reviewed_at timestamptz;

-- 数据库边界兜底追踪审核决策时间，确保旧 0013 实例混合写入与自动 APPROVED 插入均保留 reviewed_at。
CREATE OR REPLACE FUNCTION public.sync_marker_reviewed_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF upper(NEW.review_status COLLATE "C") <> 'PENDING' AND NEW.reviewed_at IS NULL THEN
            NEW.reviewed_at := coalesce(NEW.updated_at, now());
        END IF;
    ELSIF upper(NEW.review_status COLLATE "C") IS DISTINCT FROM upper(OLD.review_status COLLATE "C") THEN
        IF upper(NEW.review_status COLLATE "C") = 'PENDING' THEN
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

ALTER TABLE public.map_markers
    ADD CONSTRAINT ck_map_markers_review_status
        CHECK (review_status IN ('PENDING', 'APPROVED', 'REJECTED')) NOT VALID,
    ADD CONSTRAINT ck_map_markers_categories_bounds
        CHECK (
            cardinality(categories) BETWEEN 1 AND 4
            AND array_ndims(categories) = 1
            AND array_lower(categories, 1) = 1
            AND CASE
                WHEN array_ndims(categories) = 1 THEN array_position(categories, NULL) IS NULL
                ELSE false
            END
        ) NOT VALID;
