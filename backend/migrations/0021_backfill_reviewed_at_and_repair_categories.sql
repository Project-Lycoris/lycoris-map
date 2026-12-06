-- no-transaction
-- 业务与 PostgreSQL 专项加固（阶段 2：分批提交纯 DML 修复与回填，无表级排他锁、行锁受单批 1000 行约束）。
--
-- 设计要点：
--   1. 首批游标 `last_id IS NULL` 无下界，完整覆盖历史显式导入的 `id <= 0` 行；
--   2. 先清洗 `map_markers.categories` 与 `marker_edit_proposals.categories`：
--      * 先去除数组内所有 NULL 元素（防止生产 SQLx `Vec<String>` 解码失败或 `ANY(...)` 三值逻辑漏判）；
--      * 若去空后为空数组则回退为 `ARRAY[category]`；若去空后超过 4 项且 `venue_type IS NOT NULL`
--        且 `'accessible_toilet'` 在第 5 位及之后，则保留前 3 项并拼入 `'accessible_toilet'`；
--      * 同一 UPDATE 内若 `venue_type IS NOT NULL` 但清洗后不再含 `'accessible_toilet'`（例如历史尾部 NULL
--        使旧 CHECK 评估为 UNKNOWN 放行），同步将 `venue_type` 置为 NULL，保证升级与运行时一致合法；
--   3. 再回填 `map_markers.reviewed_at`：所有审计表子查询均以 `marker_id = m.id` 命中 `moderation_events_marker_idx`，
--      并覆盖旧 0013 经管理员直编或审批编辑提案首次/再次通过点位的历史场景。
DO $$
DECLARE
    last_id bigint;
    next_id bigint;
    batch_count integer;
    updated_count integer;
BEGIN
    -- 1. 分批清洗并修复 map_markers.categories 与 venue_type。
    last_id := NULL;
    LOOP
        WITH batch AS (
            SELECT
                m.id,
                CASE
                    WHEN cardinality(non_null.arr) = 0 THEN ARRAY[m.category::text]
                    WHEN cardinality(non_null.arr) > 4
                        AND m.venue_type IS NOT NULL
                        AND 'accessible_toilet' = ANY(non_null.arr)
                        AND NOT ('accessible_toilet' = ANY(non_null.arr[1:4]))
                    THEN non_null.arr[1:3] || ARRAY['accessible_toilet'::text]
                    WHEN cardinality(non_null.arr) > 4 THEN non_null.arr[1:4]
                    ELSE non_null.arr
                END AS repaired_categories
            FROM public.map_markers m
            CROSS JOIN LATERAL (
                SELECT coalesce(
                    array_agg(elem ORDER BY ord) FILTER (WHERE elem IS NOT NULL),
                    ARRAY[]::text[]
                ) AS arr
                FROM unnest(m.categories) WITH ORDINALITY AS u(elem, ord)
            ) non_null
            WHERE (last_id IS NULL OR m.id > last_id)
              AND (
                  cardinality(m.categories) = 0
                  OR cardinality(m.categories) > 4
                  OR array_position(m.categories, NULL) IS NOT NULL
              )
            ORDER BY m.id
            LIMIT 1000
        ),
        updated AS (
            UPDATE public.map_markers m
            SET categories = b.repaired_categories,
                venue_type = CASE
                    WHEN m.venue_type IS NOT NULL
                        AND NOT ('accessible_toilet' = ANY(b.repaired_categories))
                    THEN NULL
                    ELSE m.venue_type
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

    -- 2. 分批清洗并修复 marker_edit_proposals.categories 与 venue_type。
    last_id := NULL;
    LOOP
        WITH batch AS (
            SELECT
                p.id,
                CASE
                    WHEN cardinality(non_null.arr) = 0 THEN ARRAY[p.category::text]
                    WHEN cardinality(non_null.arr) > 4
                        AND p.venue_type IS NOT NULL
                        AND 'accessible_toilet' = ANY(non_null.arr)
                        AND NOT ('accessible_toilet' = ANY(non_null.arr[1:4]))
                    THEN non_null.arr[1:3] || ARRAY['accessible_toilet'::text]
                    WHEN cardinality(non_null.arr) > 4 THEN non_null.arr[1:4]
                    ELSE non_null.arr
                END AS repaired_categories
            FROM public.marker_edit_proposals p
            CROSS JOIN LATERAL (
                SELECT coalesce(
                    array_agg(elem ORDER BY ord) FILTER (WHERE elem IS NOT NULL),
                    ARRAY[]::text[]
                ) AS arr
                FROM unnest(p.categories) WITH ORDINALITY AS u(elem, ord)
            ) non_null
            WHERE (last_id IS NULL OR p.id > last_id)
              AND (
                  cardinality(p.categories) = 0
                  OR cardinality(p.categories) > 4
                  OR array_position(p.categories, NULL) IS NOT NULL
              )
            ORDER BY p.id
            LIMIT 1000
        ),
        updated AS (
            UPDATE public.marker_edit_proposals p
            SET categories = b.repaired_categories,
                venue_type = CASE
                    WHEN p.venue_type IS NOT NULL
                        AND NOT ('accessible_toilet' = ANY(b.repaired_categories))
                    THEN NULL
                    ELSE p.venue_type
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
