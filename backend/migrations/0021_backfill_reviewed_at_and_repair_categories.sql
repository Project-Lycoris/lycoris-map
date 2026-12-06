-- no-transaction
-- 业务与 PostgreSQL 专项加固（阶段 2：分批提交纯 DML 修复与回填，无表级排他锁、行锁严格受单批 1000 行约束）。
--
-- 设计要点：
--   1. 首批游标 `last_id IS NULL` 无下界，完整覆盖历史显式导入的 `id <= 0` 行；
--   2. 先修复 `marker_edit_proposals.categories` 与 `venue_type`（步骤 1），再修复 `map_markers`（步骤 2），
--      确保步骤 3 更新 `marker_edit_proposals.base_content` 时不会触发 0017 新增的 `NOT VALID` CHECK（23514）；
--   3. 步骤 2 在批内 `SELECT ... FOR UPDATE` 锁定 `map_markers` 行并直接投影最新已提交字段（防 Read Committed
--      EvalPlanQual 覆盖并发在线写入），重排后首位与锁定主类别 `l.category` 不一致时一律先将 `l.category` 置回首位
--      再裁剪至 4 项，并在同一批事务内将修复映射原子写入持久化暂存表 `public._lycoris_0021_marker_repairs`；
--   4. 步骤 3 独立事务按 `proposal.id` 游标分页（单批严格 <= 1000 行）消费暂存表：
--      - 不跨表持锁，杜绝与审核路径（先 proposal 后 marker）的锁序死锁；
--      - 同一事务推进 `last_proposal_id` 游标（耗尽后删除暂存行），中断重试绝不丢失或重复处理提案；
--      - 匹配旧快照（Case A）同步为修复后的 `(category, categories, venue_type)`；
--      - 升级前版本已落后且原快照与旧值不符、但裁剪后意外与新值重合的过期提案（Case B）置空 `base_content` 保持 409；
--   5. 步骤 4 回填 `map_markers.reviewed_at`，步骤 5 清理暂存表 `public._lycoris_0021_marker_repairs`。
DO $$
DECLARE
    last_id bigint;
    next_id bigint;
    batch_count integer;
    updated_count integer;
    rep record;
BEGIN
    -- 0. 幂等创建崩溃可恢复的修复暂存表（仅用于 0021 内部跨事务传递修复前后快照与分页游标，结束时删除）。
    CREATE TABLE IF NOT EXISTS public._lycoris_0021_marker_repairs (
        marker_id bigint PRIMARY KEY,
        old_category text NOT NULL,
        old_categories jsonb NOT NULL,
        old_venue_type text,
        new_category text NOT NULL,
        new_categories jsonb NOT NULL,
        new_venue_type text,
        marker_version bigint NOT NULL,
        last_proposal_id bigint
    );
    COMMIT;

    -- 1. 先分批锁行清洗 marker_edit_proposals.categories 与 venue_type，
    --    保证后续步骤 3 更新 PENDING 提案的 base_content 时，提案自身已满足 0017 的 categories CHECK。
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

    -- 2. 分批锁行清洗 map_markers.categories 与 venue_type，并在同一事务原子持久化修复映射到暂存表。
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
                m.id AS marker_id,
                r.locked_category::text AS old_category,
                to_jsonb(r.locked_categories) AS old_categories,
                r.locked_venue_type::text AS old_venue_type,
                m.category::text AS new_category,
                to_jsonb(m.categories) AS new_categories,
                m.venue_type::text AS new_venue_type,
                m.version AS marker_version
        ),
        staged AS (
            INSERT INTO public._lycoris_0021_marker_repairs (
                marker_id,
                old_category,
                old_categories,
                old_venue_type,
                new_category,
                new_categories,
                new_venue_type,
                marker_version,
                last_proposal_id
            )
            SELECT
                u.marker_id,
                u.old_category,
                u.old_categories,
                u.old_venue_type,
                u.new_category,
                u.new_categories,
                u.new_venue_type,
                u.marker_version,
                NULL
            FROM updated u
            ON CONFLICT (marker_id) DO UPDATE SET
                old_category = EXCLUDED.old_category,
                old_categories = EXCLUDED.old_categories,
                old_venue_type = EXCLUDED.old_venue_type,
                new_category = EXCLUDED.new_category,
                new_categories = EXCLUDED.new_categories,
                new_venue_type = EXCLUDED.new_venue_type,
                marker_version = EXCLUDED.marker_version,
                last_proposal_id = NULL
            RETURNING marker_id
        )
        SELECT
            (SELECT count(*)::integer FROM locked),
            (SELECT max(id) FROM locked),
            (SELECT count(*)::integer FROM staged)
        INTO batch_count, next_id, updated_count;

        COMMIT;
        EXIT WHEN batch_count = 0 OR next_id IS NULL;
        last_id := next_id;
    END LOOP;

    -- 3. 逐个待同步点位按 proposal.id 游标分页（单批严格 <= 1000 行）消费暂存表并同步 PENDING 提案 base_content：
    --    同一事务内原子推进 last_proposal_id（耗尽后删除暂存行），中断重试绝不丢失也绝不重复处理已同步提案。
    LOOP
        SELECT
            marker_id,
            old_category,
            old_categories,
            old_venue_type,
            new_category,
            new_categories,
            new_venue_type,
            marker_version,
            last_proposal_id
        INTO rep
        FROM public._lycoris_0021_marker_repairs
        ORDER BY marker_id
        LIMIT 1;
        EXIT WHEN NOT FOUND;

        LOOP
            WITH batch_props AS (
                SELECT
                    p.id,
                    p.base_marker_version,
                    p.base_content
                FROM public.marker_edit_proposals p
                WHERE p.marker_id = rep.marker_id
                  AND (rep.last_proposal_id IS NULL OR p.id > rep.last_proposal_id)
                  AND p.status = 'PENDING'
                  AND p.base_content IS NOT NULL
                ORDER BY p.id
                LIMIT 1000
                FOR UPDATE
            ),
            updated_props AS (
                UPDATE public.marker_edit_proposals p
                SET base_content = CASE
                    -- Case A: 提案基线精确匹配修复前点位快照 -> 同步为修复后快照，防止照片递增 version 后误报 409。
                    WHEN b.base_content->'categories' = rep.old_categories
                         AND (b.base_content->>'category') IS NOT DISTINCT FROM rep.old_category
                         AND b.base_content ? 'venue_type'
                         AND (b.base_content->>'venue_type') IS NOT DISTINCT FROM rep.old_venue_type
                    THEN b.base_content || jsonb_build_object(
                        'category', rep.new_category,
                        'categories', rep.new_categories,
                        'venue_type', rep.new_venue_type
                    )
                    -- Case B: 提案在升级前版本已落后且原快照与修复前点位不符（已过期），
                    -- 但裁剪后意外与新快照重合 -> 置空 base_content 保持其过期（409）语义。
                    WHEN b.base_marker_version < rep.marker_version
                         AND b.base_content->'categories' = rep.new_categories
                         AND (b.base_content->>'category') IS NOT DISTINCT FROM rep.new_category
                         AND b.base_content ? 'venue_type'
                         AND (b.base_content->>'venue_type') IS NOT DISTINCT FROM rep.new_venue_type
                    THEN NULL
                    ELSE b.base_content
                END
                FROM batch_props b
                WHERE p.id = b.id
                  AND (
                      (
                          b.base_content->'categories' = rep.old_categories
                          AND (b.base_content->>'category') IS NOT DISTINCT FROM rep.old_category
                          AND b.base_content ? 'venue_type'
                          AND (b.base_content->>'venue_type') IS NOT DISTINCT FROM rep.old_venue_type
                      )
                      OR (
                          b.base_marker_version < rep.marker_version
                          AND b.base_content->'categories' = rep.new_categories
                          AND (b.base_content->>'category') IS NOT DISTINCT FROM rep.new_category
                          AND b.base_content ? 'venue_type'
                          AND (b.base_content->>'venue_type') IS NOT DISTINCT FROM rep.new_venue_type
                      )
                  )
                RETURNING p.id
            )
            SELECT
                (SELECT count(*)::integer FROM batch_props),
                (SELECT max(id) FROM batch_props),
                (SELECT count(*)::integer FROM updated_props)
            INTO batch_count, next_id, updated_count;

            IF batch_count = 0 OR next_id IS NULL THEN
                DELETE FROM public._lycoris_0021_marker_repairs
                WHERE marker_id = rep.marker_id;
                COMMIT;
                EXIT;
            ELSE
                UPDATE public._lycoris_0021_marker_repairs
                SET last_proposal_id = next_id
                WHERE marker_id = rep.marker_id;
                COMMIT;
                rep.last_proposal_id := next_id;
            END IF;
        END LOOP;
    END LOOP;

    -- 4. 分批回填 map_markers.reviewed_at（所有 moderation_events 查询均走 moderation_events_marker_idx）。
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

    -- 5. 全部点位修复与提案基线同步完成后清理暂存表，保持最终库表零冗余。
    DROP TABLE IF EXISTS public._lycoris_0021_marker_repairs;
    COMMIT;
END
$$;
