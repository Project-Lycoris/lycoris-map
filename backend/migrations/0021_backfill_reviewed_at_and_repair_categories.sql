-- no-transaction
-- 业务与 PostgreSQL 专项加固（阶段 2：分批提交纯 DML 修复与回填，无表级排他锁、行锁受单批 1000 行约束）。
--
-- 设计要点：
--   1. 首批游标 `last_id IS NULL` 无下界，完整覆盖历史显式导入的 `id <= 0` 行；
--   2. 先在批内 `SELECT m.id, m.category, m.categories, m.venue_type ... FOR UPDATE` 锁定目标行并直接投影最新已提交字段
--      （Read Committed 下 EvalPlanQual 会基于最新已提交版本重评谓词，并发在线写入已修正的行会自动跳过，
--      仍需修复的行也会基于其最新已提交字段计算清洗结果，绝不覆盖并发写入）；
--      清洗统一规范化为一维、1-based、无 NULL、1..4 项数组：若重排后首位与锁定主类别 `l.category` 不一致
--      （例如 `[0:1]={<65字符>, baby_room}` 或 `[-3:1]={..., baby_room}`），一律先将 `l.category` 置回首位
--      再裁剪至 4 项（同时杜绝 `category varchar(64)` 触发器赋值溢出与主类别丢失），并同步校正 `venue_type`；
--   3. 再回填 `map_markers.reviewed_at`：所有审计表子查询均以 `marker_id = m.id` 命中 `moderation_events_marker_idx`，
--      并覆盖旧 0013 经管理员直编或审批编辑提案首次/再次通过点位的历史场景。
DO $$
DECLARE
    last_id bigint;
    next_id bigint;
    batch_count integer;
    updated_count integer;
    repairs_json jsonb;
BEGIN
    -- 1. 分批先锁行并直接从锁定行投影清洗 map_markers.categories 与 venue_type，
    --    提交释放 map_markers 锁后再单独事务更新匹配旧快照的 PENDING 编辑提案 base_content，
    --    既避免照片更新递增 version 后合法提案误判 409 过期，又不跨表持锁杜绝与审核路径的锁序死锁。
    last_id := NULL;
    LOOP
        WITH locked AS (
            SELECT m.id, m.category, m.categories, m.venue_type
            FROM public.map_markers m
            WHERE (last_id IS NULL OR m.id > last_id)
              AND (
                  cardinality(m.categories) = 0
                  OR cardinality(m.categories) > 4
                  OR array_ndims(m.categories) IS DISTINCT FROM 1
                  OR array_lower(m.categories, 1) IS DISTINCT FROM 1
                  OR CASE
                      WHEN array_ndims(m.categories) = 1 THEN array_position(m.categories, NULL) IS NOT NULL
                      ELSE true
                  END
              )
            ORDER BY m.id
            LIMIT 1000
            FOR UPDATE
        ),
        repaired AS (
            SELECT
                l.id,
                l.category AS locked_category,
                l.categories AS locked_categories,
                l.venue_type AS locked_venue_type,
                CASE
                    WHEN cardinality(safe_primary.arr) > 4
                        AND l.venue_type IS NOT NULL
                        AND 'accessible_toilet' = ANY(safe_primary.arr)
                        AND NOT ('accessible_toilet' = ANY(safe_primary.arr[1:4]))
                    THEN safe_primary.arr[1:3] || ARRAY['accessible_toilet'::text]
                    WHEN cardinality(safe_primary.arr) > 4 THEN safe_primary.arr[1:4]
                    ELSE safe_primary.arr
                END AS repaired_categories
            FROM locked l
            CROSS JOIN LATERAL (
                SELECT coalesce(
                    array_agg(elem ORDER BY ord) FILTER (WHERE elem IS NOT NULL),
                    ARRAY[]::text[]
                ) AS arr
                FROM unnest(l.categories) WITH ORDINALITY AS u(elem, ord)
            ) non_null
            CROSS JOIN LATERAL (
                SELECT CASE
                    WHEN cardinality(non_null.arr) = 0 THEN ARRAY[l.category::text]
                    WHEN non_null.arr[1] IS DISTINCT FROM l.category::text
                        THEN ARRAY[l.category::text] || array_remove(non_null.arr, l.category::text)
                    ELSE non_null.arr
                END AS arr
            ) safe_primary
        ),
        updated AS (
            UPDATE public.map_markers m
            SET categories = r.repaired_categories,
                venue_type = CASE
                    WHEN r.locked_venue_type IS NOT NULL
                        AND NOT coalesce('accessible_toilet' = ANY(r.repaired_categories), false)
                    THEN NULL
                    ELSE r.locked_venue_type
                END
            FROM repaired r
            WHERE m.id = r.id
            RETURNING
                m.id,
                r.locked_category::text AS old_category,
                to_jsonb(r.locked_categories) AS old_categories,
                r.locked_venue_type::text AS old_venue_type,
                m.category::text AS new_category,
                to_jsonb(m.categories) AS new_categories,
                m.venue_type::text AS new_venue_type
        )
        SELECT
            (SELECT count(*)::integer FROM locked),
            (SELECT max(id) FROM locked),
            (SELECT jsonb_agg(to_jsonb(u)) FROM updated u)
        INTO batch_count, next_id, repairs_json;

        COMMIT;

        IF repairs_json IS NOT NULL THEN
            WITH target_proposals AS (
                SELECT
                    p.id,
                    r.new_category,
                    r.new_categories,
                    r.new_venue_type
                FROM public.marker_edit_proposals p
                JOIN jsonb_to_recordset(repairs_json) AS r(
                    id bigint,
                    old_category text,
                    old_categories jsonb,
                    old_venue_type text,
                    new_category text,
                    new_categories jsonb,
                    new_venue_type text
                ) ON p.marker_id = r.id
                WHERE p.status = 'PENDING'
                  AND p.base_content IS NOT NULL
                  AND p.base_content->'categories' = r.old_categories
                  AND (p.base_content->>'category') IS NOT DISTINCT FROM r.old_category
                  AND p.base_content ? 'venue_type'
                  AND (p.base_content->>'venue_type') IS NOT DISTINCT FROM r.old_venue_type
                ORDER BY p.id
                FOR UPDATE OF p
            )
            UPDATE public.marker_edit_proposals p
            SET base_content = p.base_content || jsonb_build_object(
                'category', t.new_category,
                'categories', t.new_categories,
                'venue_type', t.new_venue_type
            )
            FROM target_proposals t
            WHERE p.id = t.id;

            COMMIT;
        END IF;

        EXIT WHEN batch_count = 0 OR next_id IS NULL;
        last_id := next_id;
    END LOOP;

    -- 2. 分批先锁行并直接从锁定行投影清洗 marker_edit_proposals.categories 与 venue_type。
    last_id := NULL;
    LOOP
        WITH locked AS (
            SELECT p.id, p.category, p.categories, p.venue_type
            FROM public.marker_edit_proposals p
            WHERE (last_id IS NULL OR p.id > last_id)
              AND (
                  cardinality(p.categories) = 0
                  OR cardinality(p.categories) > 4
                  OR array_ndims(p.categories) IS DISTINCT FROM 1
                  OR array_lower(p.categories, 1) IS DISTINCT FROM 1
                  OR CASE
                      WHEN array_ndims(p.categories) = 1 THEN array_position(p.categories, NULL) IS NOT NULL
                      ELSE true
                  END
              )
            ORDER BY p.id
            LIMIT 1000
            FOR UPDATE
        ),
        repaired AS (
            SELECT
                l.id,
                l.venue_type AS locked_venue_type,
                CASE
                    WHEN cardinality(safe_primary.arr) > 4
                        AND l.venue_type IS NOT NULL
                        AND 'accessible_toilet' = ANY(safe_primary.arr)
                        AND NOT ('accessible_toilet' = ANY(safe_primary.arr[1:4]))
                    THEN safe_primary.arr[1:3] || ARRAY['accessible_toilet'::text]
                    WHEN cardinality(safe_primary.arr) > 4 THEN safe_primary.arr[1:4]
                    ELSE safe_primary.arr
                END AS repaired_categories
            FROM locked l
            CROSS JOIN LATERAL (
                SELECT coalesce(
                    array_agg(elem ORDER BY ord) FILTER (WHERE elem IS NOT NULL),
                    ARRAY[]::text[]
                ) AS arr
                FROM unnest(l.categories) WITH ORDINALITY AS u(elem, ord)
            ) non_null
            CROSS JOIN LATERAL (
                SELECT CASE
                    WHEN cardinality(non_null.arr) = 0 THEN ARRAY[l.category::text]
                    WHEN non_null.arr[1] IS DISTINCT FROM l.category::text
                        THEN ARRAY[l.category::text] || array_remove(non_null.arr, l.category::text)
                    ELSE non_null.arr
                END AS arr
            ) safe_primary
        ),
        updated AS (
            UPDATE public.marker_edit_proposals p
            SET categories = r.repaired_categories,
                venue_type = CASE
                    WHEN r.locked_venue_type IS NOT NULL
                        AND NOT coalesce('accessible_toilet' = ANY(r.repaired_categories), false)
                    THEN NULL
                    ELSE r.locked_venue_type
                END
            FROM repaired r
            WHERE p.id = r.id
            RETURNING p.id
        )
        SELECT
            (SELECT count(*)::integer FROM locked),
            (SELECT max(id) FROM locked),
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
            FOR UPDATE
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
