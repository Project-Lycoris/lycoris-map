-- no-transaction
-- 业务与 PostgreSQL 专项加固（阶段 2：分批提交纯 DML 修复与回填，无表级排他锁、行锁受单批 1000 行约束）。
--
-- 设计要点：
--   1. 首批游标 `last_id IS NULL` 无下界，完整覆盖历史显式导入的 `id <= 0` 行；
--   2. 先修复 `map_markers.categories` 与 `marker_edit_proposals.categories`，且使用 `coalesce(... = ANY(...), false)`
--      防止数组含 NULL 元素时三值逻辑丢失 `'accessible_toilet'`；
--   3. 再回填 `map_markers.reviewed_at`：所有审计表子查询均以 `marker_id = m.id` 命中 `moderation_events_marker_idx`，
--      并覆盖旧 0013 经管理员直编（`target_kind='marker', action='edit'`）或审批编辑提案
--      （`target_kind='edit', action IN ('approve', 'approve_with_changes')`）首次/再次通过点位的历史场景。
DO $$
DECLARE
    last_id bigint;
    next_id bigint;
    batch_count integer;
    updated_count integer;
BEGIN
    -- 1. 分批修复 map_markers.categories（确保满足 cardinality BETWEEN 1 AND 4 与 ck_map_markers_venue_type）。
    last_id := NULL;
    LOOP
        WITH batch AS (
            SELECT id
            FROM public.map_markers
            WHERE (last_id IS NULL OR id > last_id)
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
                    AND coalesce('accessible_toilet' = ANY(m.categories), false)
                    AND NOT coalesce('accessible_toilet' = ANY(m.categories[1:4]), false)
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
    last_id := NULL;
    LOOP
        WITH batch AS (
            SELECT id
            FROM public.marker_edit_proposals
            WHERE (last_id IS NULL OR id > last_id)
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
                    AND coalesce('accessible_toilet' = ANY(p.categories), false)
                    AND NOT coalesce('accessible_toilet' = ANY(p.categories[1:4]), false)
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

    -- 3. 分批回填 map_markers.reviewed_at（所有 moderation_events 查询均走 moderation_events_marker_idx）。
    last_id := NULL;
    LOOP
        WITH batch AS (
            SELECT id
            FROM public.map_markers
            WHERE (last_id IS NULL OR id > last_id)
              AND review_status <> 'PENDING'
              AND reviewed_at IS NULL
            ORDER BY id
            LIMIT 1000
        ),
        updated AS (
            UPDATE public.map_markers m
            SET reviewed_at = coalesce(
                CASE
                    WHEN m.review_status = 'APPROVED' THEN coalesce(
                        (
                            SELECT CASE
                                WHEN latest.action IN ('approve', 'approve_with_changes') THEN latest.created_at
                                WHEN latest.action = 'reject' THEN coalesce(
                                    (
                                        SELECT min(e2.created_at)
                                        FROM public.moderation_events e2
                                        WHERE e2.marker_id = m.id
                                          AND (
                                              (e2.target_kind = 'marker' AND e2.action = 'edit')
                                              OR (e2.target_kind = 'edit' AND e2.action IN ('approve', 'approve_with_changes'))
                                          )
                                          AND (e2.created_at, e2.id) > (latest.created_at, latest.id)
                                    ),
                                    m.updated_at
                                )
                            END
                            FROM (
                                SELECT e.id, e.action, e.created_at
                                FROM public.moderation_events e
                                WHERE e.marker_id = m.id
                                  AND e.target_kind = 'marker'
                                  AND e.action IN ('approve', 'approve_with_changes', 'reject')
                                ORDER BY e.created_at DESC, e.id DESC
                                LIMIT 1
                            ) latest
                        ),
                        (
                            SELECT min(e2.created_at)
                            FROM public.moderation_events e2
                            WHERE e2.marker_id = m.id
                              AND (
                                  (e2.target_kind = 'marker' AND e2.action = 'edit')
                                  OR (e2.target_kind = 'edit' AND e2.action IN ('approve', 'approve_with_changes'))
                              )
                        )
                    )
                    WHEN m.review_status = 'REJECTED' THEN (
                        SELECT e.created_at
                        FROM public.moderation_events e
                        WHERE e.marker_id = m.id
                          AND e.target_kind = 'marker'
                          AND e.action = 'reject'
                        ORDER BY e.created_at DESC, e.id DESC
                        LIMIT 1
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
