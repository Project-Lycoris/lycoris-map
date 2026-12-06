-- no-transaction
-- 业务与 PostgreSQL 专项加固（阶段 2：分批提交纯 DML 修复与回填，无表级排他锁、行锁受单批 1000 行约束）。
--
-- 执行顺序至关重要：
--   1. 先修复 `map_markers.categories` 与 `marker_edit_proposals.categories`（0014 已登记 NOT VALID 基数约束，
--      必须在后续 UPDATE reviewed_at 之前完成修复，同时在 venue_type 非空时保留主类别与 'accessible_toilet'）；
--   2. 再按 id 分批回填 `map_markers.reviewed_at`：
--      * 对 `APPROVED` 点位：若最近一次显式审核事件是 `approve`/`approve_with_changes`，取该事件时间；
--        若最近一次显式审核事件是 `reject`，说明旧版管理员直编（action='edit'）随后将其置为 APPROVED，
--        取该 reject 之后（按 `(created_at, id)` 严格在后）最早一次 `edit` 事件时间；无匹配时回退 `updated_at`。
--      * 对 `REJECTED` 点位：取最近一次 `reject` 事件时间，无事件时回退 `updated_at`。
DO $$
DECLARE
    last_id bigint;
    next_id bigint;
    batch_count integer;
    updated_count integer;
BEGIN
    -- 1. 分批修复 map_markers.categories（确保满足 cardinality BETWEEN 1 AND 4 与 ck_map_markers_venue_type）。
    last_id := 0;
    LOOP
        WITH batch AS (
            SELECT id
            FROM public.map_markers
            WHERE id > last_id
              AND (cardinality(categories) = 0 OR cardinality(categories) > 4)
            ORDER BY id
            LIMIT 1000
        ),
        updated AS (
            UPDATE public.map_markers m
            SET categories = CASE
                WHEN cardinality(m.categories) = 0 THEN ARRAY[m.category::text]
                WHEN cardinality(m.categories) > 4
                    AND m.venue_type IS NOT NULL
                    AND 'accessible_toilet' = ANY(m.categories)
                    AND NOT ('accessible_toilet' = ANY(m.categories[1:4]))
                THEN m.categories[1:3] || ARRAY['accessible_toilet'::text]
                WHEN cardinality(m.categories) > 4 THEN m.categories[1:4]
                ELSE m.categories
            END
            FROM batch b
            WHERE m.id = b.id
            RETURNING m.id
        )
        SELECT
            (SELECT count(*)::integer FROM batch),
            (SELECT max(id) FROM batch),
            (SELECT count(*)::integer FROM updated)
        INTO batch_count, next_id, updated_count;

        COMMIT;
        EXIT WHEN batch_count = 0 OR next_id IS NULL;
        last_id := next_id;
    END LOOP;

    -- 2. 分批修复 marker_edit_proposals.categories。
    last_id := 0;
    LOOP
        WITH batch AS (
            SELECT id
            FROM public.marker_edit_proposals
            WHERE id > last_id
              AND (cardinality(categories) = 0 OR cardinality(categories) > 4)
            ORDER BY id
            LIMIT 1000
        ),
        updated AS (
            UPDATE public.marker_edit_proposals p
            SET categories = CASE
                WHEN cardinality(p.categories) = 0 THEN ARRAY[p.category::text]
                WHEN cardinality(p.categories) > 4
                    AND p.venue_type IS NOT NULL
                    AND 'accessible_toilet' = ANY(p.categories)
                    AND NOT ('accessible_toilet' = ANY(p.categories[1:4]))
                THEN p.categories[1:3] || ARRAY['accessible_toilet'::text]
                WHEN cardinality(p.categories) > 4 THEN p.categories[1:4]
                ELSE p.categories
            END
            FROM batch b
            WHERE p.id = b.id
            RETURNING p.id
        )
        SELECT
            (SELECT count(*)::integer FROM batch),
            (SELECT max(id) FROM batch),
            (SELECT count(*)::integer FROM updated)
        INTO batch_count, next_id, updated_count;

        COMMIT;
        EXIT WHEN batch_count = 0 OR next_id IS NULL;
        last_id := next_id;
    END LOOP;

    -- 3. 分批回填 map_markers.reviewed_at。
    last_id := 0;
    LOOP
        WITH batch AS (
            SELECT id
            FROM public.map_markers
            WHERE id > last_id
              AND review_status <> 'PENDING'
              AND reviewed_at IS NULL
            ORDER BY id
            LIMIT 1000
        ),
        updated AS (
            UPDATE public.map_markers m
            SET reviewed_at = coalesce(
                CASE
                    WHEN m.review_status = 'APPROVED' THEN (
                        SELECT CASE
                            WHEN latest.action IN ('approve', 'approve_with_changes') THEN latest.created_at
                            WHEN latest.action = 'reject' THEN (
                                SELECT min(e2.created_at)
                                FROM public.moderation_events e2
                                WHERE e2.target_kind = 'marker'
                                  AND e2.target_id = m.id
                                  AND e2.action = 'edit'
                                  AND (e2.created_at, e2.id) > (latest.created_at, latest.id)
                            )
                        END
                        FROM (
                            SELECT e.id, e.action, e.created_at
                            FROM public.moderation_events e
                            WHERE e.target_kind = 'marker'
                              AND e.target_id = m.id
                              AND e.action IN ('approve', 'approve_with_changes', 'reject')
                            ORDER BY e.created_at DESC, e.id DESC
                            LIMIT 1
                        ) latest
                    )
                    WHEN m.review_status = 'REJECTED' THEN (
                        SELECT max(e.created_at)
                        FROM public.moderation_events e
                        WHERE e.target_kind = 'marker'
                          AND e.target_id = m.id
                          AND e.action = 'reject'
                    )
                END,
                m.updated_at
            )
            FROM batch b
            WHERE m.id = b.id
              AND m.review_status <> 'PENDING'
              AND m.reviewed_at IS NULL
            RETURNING m.id
        )
        SELECT
            (SELECT count(*)::integer FROM batch),
            (SELECT max(id) FROM batch),
            (SELECT count(*)::integer FROM updated)
        INTO batch_count, next_id, updated_count;

        COMMIT;
        EXIT WHEN batch_count = 0 OR next_id IS NULL;
        last_id := next_id;
    END LOOP;
END
$$;
