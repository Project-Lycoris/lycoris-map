-- no-transaction
-- 业务与 PostgreSQL 专项加固（阶段 2：分批提交纯 DML 修复与回填，无表级排他锁、行锁严格受单批 1000 行约束）。
--
-- 设计要点：
--   1. 首批游标 `last_id IS NULL` 无下界，完整覆盖历史显式导入的 `id <= 0` 行；
--   2. 步骤 1 先修复 `marker_edit_proposals.categories`/`venue_type` 并规范化可识别的混合大小写状态
--      （`'pending'`/`'approved'`/`'rejected'` -> 全大写），同时在步骤 1b 规范化 `marker_image_proposals.status`，
--      确保步骤 1.5 与步骤 3 能准确匹配所有 `PENDING` 提案且 0017/0018/0022 CHECK 校验全部通过；
--   3. 步骤 1.5 在修改任何 `map_markers` 行之前，分两遍按 `p.id` 分批（`LIMIT 1000 FOR UPDATE OF p`，不锁 `map_markers`）
--      把以下升级前即已过期的 `PENDING` 提案同时置空 `base_content` 与 `base_marker_version`：
--      (1.5a) 先快速扫描所有缺失快照（`p.base_content IS NULL`，0008 已为全部当时有效提案回填快照，缺失快照
--             即无法核验内容基线）、`p.base_marker_version > m.version` 的历史异常导入行，以及即便在混部 0013
--             并发写入期间 `m.version` 恰好已追平 `p.base_marker_version` 但完整 `base_content` 快照已过期的行
--             （崩溃重跑时豁免尚待步骤 3 同步的 `_lycoris_0021_marker_repairs` 修复前合法快照）；
--      (1.5b) 再扫描指向待修复点位、`p.base_marker_version < m.version` 且非空快照类别/场所不符的行（防止步骤 2
--             裁剪点位后在中断窗口、旧 0013 实例或迁移完成后因裁剪重合而被误审批）；
--   4. 步骤 2 分批锁行清洗 `map_markers.categories`/`venue_type` 并规范化可识别的混合大小写 `review_status`
--      （重排首位与锁定主类别不一致时先保留 `l.category` 再截断），仅对类别/场所实际变动的点位在同一事务内
--      将修复映射原子写入持久化暂存表 `public._lycoris_0021_marker_repairs`；
--   5. 所有分页步骤（步骤 1/1b/1.5/2/3/4）均将首页与后续页拆分为独立 SQL 语句，确保后续页使用无条件
--      `id > last_id` 范围谓词在 PL/pgSQL 通用计划下始终走主键索引定位而不回扫已处理前缀；步骤 3 单遍
--      按 `p.id` 分页扫描 `marker_edit_proposals` 关联暂存表主键（每批严格 `LIMIT 1000 FOR UPDATE OF p`），
--      并在同一事务内持久化推进 `public._lycoris_0021_cursor.last_proposal_id`；
--   6. 步骤 4 回填 `map_markers.reviewed_at`，步骤 5 清理两张内部暂存表保持最终库表零冗余。
DO $$
DECLARE
    last_id bigint;
    next_id bigint;
    batch_ids bigint[];
    batch_count integer;
    updated_count integer;
BEGIN
    -- 0. 幂等创建崩溃可恢复的修复暂存表与单遍分页游标表（结束时删除）。
    CREATE TABLE IF NOT EXISTS public._lycoris_0021_marker_repairs (
        marker_id bigint PRIMARY KEY,
        old_category text NOT NULL,
        old_categories jsonb NOT NULL,
        old_venue_type text,
        new_category text NOT NULL,
        new_categories jsonb NOT NULL,
        new_venue_type text
    );
    CREATE TABLE IF NOT EXISTS public._lycoris_0021_cursor (
        id smallint PRIMARY KEY CHECK (id = 1),
        last_proposal_id bigint
    );
    COMMIT;

    -- 1. 先分批锁行清洗 marker_edit_proposals.categories/venue_type 并规范化可识别的混合大小写 status，
    --    确保步骤 1.5/3 更新 PENDING 提案 base_content 时绝不漏过混合大小写 'pending' 或触发 0017 CHECK（23514）。
    last_id := NULL;
    LOOP
        IF last_id IS NULL THEN
            SELECT array_agg(id ORDER BY id), max(id)
            INTO batch_ids, next_id
            FROM (
                SELECT p.id
                FROM public.marker_edit_proposals p
                WHERE cardinality(p.categories) = 0
                   OR cardinality(p.categories) > 4
                   OR array_ndims(p.categories) IS DISTINCT FROM 1
                   OR array_lower(p.categories, 1) IS DISTINCT FROM 1
                   OR CASE
                       WHEN array_ndims(p.categories) = 1 THEN array_position(p.categories, NULL) IS NOT NULL
                       ELSE true
                   END
                   OR (
                       upper(p.status COLLATE "C") IN ('PENDING', 'APPROVED', 'REJECTED')
                       AND p.status <> upper(p.status COLLATE "C")
                   )
                ORDER BY p.id
                LIMIT 1000
                FOR UPDATE
            ) s;
        ELSE
            SELECT array_agg(id ORDER BY id), max(id)
            INTO batch_ids, next_id
            FROM (
                SELECT p.id
                FROM public.marker_edit_proposals p
                WHERE p.id > last_id
                  AND (
                      cardinality(p.categories) = 0
                      OR cardinality(p.categories) > 4
                      OR array_ndims(p.categories) IS DISTINCT FROM 1
                      OR array_lower(p.categories, 1) IS DISTINCT FROM 1
                      OR CASE
                          WHEN array_ndims(p.categories) = 1 THEN array_position(p.categories, NULL) IS NOT NULL
                          ELSE true
                      END
                      OR (
                          upper(p.status COLLATE "C") IN ('PENDING', 'APPROVED', 'REJECTED')
                          AND p.status <> upper(p.status COLLATE "C")
                      )
                  )
                ORDER BY p.id
                LIMIT 1000
                FOR UPDATE
            ) s;
        END IF;

        IF batch_ids IS NULL OR next_id IS NULL THEN
            COMMIT;
            EXIT;
        END IF;

        WITH locked AS (
            SELECT p.id, p.category, p.categories, p.venue_type, p.status
            FROM public.marker_edit_proposals p
            WHERE p.id = ANY(batch_ids)
        ),
        repaired AS (
            SELECT
                l.id,
                l.venue_type AS locked_venue_type,
                CASE
                    WHEN upper(l.status COLLATE "C") IN ('PENDING', 'APPROVED', 'REJECTED')
                        THEN upper(l.status COLLATE "C")
                    ELSE l.status
                END AS repaired_status,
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
        )
        UPDATE public.marker_edit_proposals p
        SET categories = r.repaired_categories,
            venue_type = CASE
                WHEN r.locked_venue_type IS NOT NULL
                    AND NOT coalesce('accessible_toilet' = ANY(r.repaired_categories), false)
                THEN NULL
                ELSE r.locked_venue_type
            END,
            status = r.repaired_status
        FROM repaired r
        WHERE p.id = r.id;

        COMMIT;
        last_id := next_id;
    END LOOP;

    -- 1b. 规范化 marker_image_proposals 可识别的混合大小写 status，兼容 0018/0022 CHECK 验证。
    last_id := NULL;
    LOOP
        IF last_id IS NULL THEN
            SELECT array_agg(id ORDER BY id), max(id)
            INTO batch_ids, next_id
            FROM (
                SELECT ip.id
                FROM public.marker_image_proposals ip
                WHERE upper(ip.status COLLATE "C") IN ('PENDING', 'APPROVED', 'REJECTED')
                  AND ip.status <> upper(ip.status COLLATE "C")
                ORDER BY ip.id
                LIMIT 1000
                FOR UPDATE
            ) s;
        ELSE
            SELECT array_agg(id ORDER BY id), max(id)
            INTO batch_ids, next_id
            FROM (
                SELECT ip.id
                FROM public.marker_image_proposals ip
                WHERE ip.id > last_id
                  AND upper(ip.status COLLATE "C") IN ('PENDING', 'APPROVED', 'REJECTED')
                  AND ip.status <> upper(ip.status COLLATE "C")
                ORDER BY ip.id
                LIMIT 1000
                FOR UPDATE
            ) s;
        END IF;

        IF batch_ids IS NULL OR next_id IS NULL THEN
            COMMIT;
            EXIT;
        END IF;

        UPDATE public.marker_image_proposals ip
        SET status = upper(ip.status COLLATE "C")
        WHERE ip.id = ANY(batch_ids);

        COMMIT;
        last_id := next_id;
    END LOOP;

    -- 1.5a 先独立快速扫描无法核验基线的 PENDING 提案：
    --      (1) 缺失快照（p.base_content IS NULL：0008 已为全部有效提案回填快照，缺失即不可验证）；
    --      (2) 历史异常导入的未来版本号（p.base_marker_version > m.version）；
    --      (3) 版本号恰好相等但完整 base_content 快照已过期（防止混部 0013 在分批间隙把 m.version
    --          递增追平 proposal.base_marker_version 后仍凭版本号相等误审批），
    --      同时在崩溃重跑时豁免尚待步骤 3 同步的 _lycoris_0021_marker_repairs 修复前合法快照。
    last_id := NULL;
    LOOP
        IF last_id IS NULL THEN
            SELECT array_agg(id ORDER BY id), max(id)
            INTO batch_ids, next_id
            FROM (
                SELECT p.id
                FROM public.marker_edit_proposals p
                JOIN public.map_markers m ON m.id = p.marker_id
                LEFT JOIN public._lycoris_0021_marker_repairs r ON r.marker_id = m.id
                WHERE p.status = 'PENDING'
                  AND p.base_marker_version IS NOT NULL
                  AND (
                      p.base_content IS NULL
                      OR p.base_marker_version > m.version
                      OR (
                          p.base_marker_version = m.version
                          AND p.base_content IS DISTINCT FROM jsonb_build_object(
                              'category', m.category,
                              'categories', to_jsonb(m.categories),
                              'opening_hours_note', m.opening_hours_note,
                              'title', m.title,
                              'description', m.description,
                              'source_language', m.source_language,
                              'lat', encode(float8send(m.lat), 'hex'),
                              'lng', encode(float8send(m.lng), 'hex'),
                              'is_public', m.is_public,
                              'is_active', m.is_active,
                              'open_time_start', m.open_time_start,
                              'open_time_end', m.open_time_end,
                              'venue_type', m.venue_type,
                              'deactivated', m.deactivated,
                              'last_deactivated_version', m.last_deactivated_version
                          )
                          AND (
                              r.marker_id IS NULL
                              OR p.base_content IS DISTINCT FROM jsonb_build_object(
                                  'category', r.old_category,
                                  'categories', r.old_categories,
                                  'opening_hours_note', m.opening_hours_note,
                                  'title', m.title,
                                  'description', m.description,
                                  'source_language', m.source_language,
                                  'lat', encode(float8send(m.lat), 'hex'),
                                  'lng', encode(float8send(m.lng), 'hex'),
                                  'is_public', m.is_public,
                                  'is_active', m.is_active,
                                  'open_time_start', m.open_time_start,
                                  'open_time_end', m.open_time_end,
                                  'venue_type', r.old_venue_type,
                                  'deactivated', m.deactivated,
                                  'last_deactivated_version', m.last_deactivated_version
                              )
                          )
                      )
                  )
                ORDER BY p.id
                LIMIT 1000
                FOR UPDATE OF p
            ) s;
        ELSE
            SELECT array_agg(id ORDER BY id), max(id)
            INTO batch_ids, next_id
            FROM (
                SELECT p.id
                FROM public.marker_edit_proposals p
                JOIN public.map_markers m ON m.id = p.marker_id
                LEFT JOIN public._lycoris_0021_marker_repairs r ON r.marker_id = m.id
                WHERE p.id > last_id
                  AND p.status = 'PENDING'
                  AND p.base_marker_version IS NOT NULL
                  AND (
                      p.base_content IS NULL
                      OR p.base_marker_version > m.version
                      OR (
                          p.base_marker_version = m.version
                          AND p.base_content IS DISTINCT FROM jsonb_build_object(
                              'category', m.category,
                              'categories', to_jsonb(m.categories),
                              'opening_hours_note', m.opening_hours_note,
                              'title', m.title,
                              'description', m.description,
                              'source_language', m.source_language,
                              'lat', encode(float8send(m.lat), 'hex'),
                              'lng', encode(float8send(m.lng), 'hex'),
                              'is_public', m.is_public,
                              'is_active', m.is_active,
                              'open_time_start', m.open_time_start,
                              'open_time_end', m.open_time_end,
                              'venue_type', m.venue_type,
                              'deactivated', m.deactivated,
                              'last_deactivated_version', m.last_deactivated_version
                          )
                          AND (
                              r.marker_id IS NULL
                              OR p.base_content IS DISTINCT FROM jsonb_build_object(
                                  'category', r.old_category,
                                  'categories', r.old_categories,
                                  'opening_hours_note', m.opening_hours_note,
                                  'title', m.title,
                                  'description', m.description,
                                  'source_language', m.source_language,
                                  'lat', encode(float8send(m.lat), 'hex'),
                                  'lng', encode(float8send(m.lng), 'hex'),
                                  'is_public', m.is_public,
                                  'is_active', m.is_active,
                                  'open_time_start', m.open_time_start,
                                  'open_time_end', m.open_time_end,
                                  'venue_type', r.old_venue_type,
                                  'deactivated', m.deactivated,
                                  'last_deactivated_version', m.last_deactivated_version
                              )
                          )
                      )
                  )
                ORDER BY p.id
                LIMIT 1000
                FOR UPDATE OF p
            ) s;
        END IF;

        IF batch_ids IS NULL OR next_id IS NULL THEN
            COMMIT;
            EXIT;
        END IF;

        UPDATE public.marker_edit_proposals p
        SET base_content = NULL,
            base_marker_version = NULL
        WHERE p.id = ANY(batch_ids);

        COMMIT;
        last_id := next_id;
    END LOOP;

    -- 1.5b 再扫描指向待修复点位且 base_marker_version < m.version 且快照为空或类别/场所不符的 PENDING 提案，
    --      防止步骤 2 裁剪点位后在中断窗口、旧 0013 实例或迁移完成后因裁剪重合而被误审批。
    last_id := NULL;
    LOOP
        IF last_id IS NULL THEN
            SELECT array_agg(id ORDER BY id), max(id)
            INTO batch_ids, next_id
            FROM (
                SELECT p.id
                FROM public.marker_edit_proposals p
                JOIN public.map_markers m ON m.id = p.marker_id
                WHERE p.status = 'PENDING'
                  AND p.base_marker_version IS NOT NULL
                  AND p.base_marker_version < m.version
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
                  AND (
                      p.base_content IS NULL
                      OR NOT (
                          p.base_content->'categories' = to_jsonb(m.categories)
                          AND (p.base_content->>'category') IS NOT DISTINCT FROM m.category::text
                          AND p.base_content ? 'venue_type'
                          AND (p.base_content->>'venue_type') IS NOT DISTINCT FROM m.venue_type::text
                      )
                  )
                ORDER BY p.id
                LIMIT 1000
                FOR UPDATE OF p
            ) s;
        ELSE
            SELECT array_agg(id ORDER BY id), max(id)
            INTO batch_ids, next_id
            FROM (
                SELECT p.id
                FROM public.marker_edit_proposals p
                JOIN public.map_markers m ON m.id = p.marker_id
                WHERE p.id > last_id
                  AND p.status = 'PENDING'
                  AND p.base_marker_version IS NOT NULL
                  AND p.base_marker_version < m.version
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
                  AND (
                      p.base_content IS NULL
                      OR NOT (
                          p.base_content->'categories' = to_jsonb(m.categories)
                          AND (p.base_content->>'category') IS NOT DISTINCT FROM m.category::text
                          AND p.base_content ? 'venue_type'
                          AND (p.base_content->>'venue_type') IS NOT DISTINCT FROM m.venue_type::text
                      )
                  )
                ORDER BY p.id
                LIMIT 1000
                FOR UPDATE OF p
            ) s;
        END IF;

        IF batch_ids IS NULL OR next_id IS NULL THEN
            COMMIT;
            EXIT;
        END IF;

        UPDATE public.marker_edit_proposals p
        SET base_content = NULL,
            base_marker_version = NULL
        WHERE p.id = ANY(batch_ids);

        COMMIT;
        last_id := next_id;
    END LOOP;

    -- 2. 分批锁行清洗 map_markers.categories/venue_type 与可识别混合大小写 review_status，
    --    仅对类别/场所实际发生修复的点位在同一事务内原子持久化修复映射到暂存表。
    last_id := NULL;
    LOOP
        IF last_id IS NULL THEN
            SELECT array_agg(id ORDER BY id), max(id)
            INTO batch_ids, next_id
            FROM (
                SELECT m.id
                FROM public.map_markers m
                WHERE cardinality(m.categories) = 0
                   OR cardinality(m.categories) > 4
                   OR array_ndims(m.categories) IS DISTINCT FROM 1
                   OR array_lower(m.categories, 1) IS DISTINCT FROM 1
                   OR CASE
                       WHEN array_ndims(m.categories) = 1 THEN array_position(m.categories, NULL) IS NOT NULL
                       ELSE true
                   END
                   OR (
                       upper(m.review_status COLLATE "C") IN ('PENDING', 'APPROVED', 'REJECTED')
                       AND m.review_status <> upper(m.review_status COLLATE "C")
                   )
                ORDER BY m.id
                LIMIT 1000
                FOR UPDATE
            ) s;
        ELSE
            SELECT array_agg(id ORDER BY id), max(id)
            INTO batch_ids, next_id
            FROM (
                SELECT m.id
                FROM public.map_markers m
                WHERE m.id > last_id
                  AND (
                      cardinality(m.categories) = 0
                      OR cardinality(m.categories) > 4
                      OR array_ndims(m.categories) IS DISTINCT FROM 1
                      OR array_lower(m.categories, 1) IS DISTINCT FROM 1
                      OR CASE
                          WHEN array_ndims(m.categories) = 1 THEN array_position(m.categories, NULL) IS NOT NULL
                          ELSE true
                      END
                      OR (
                          upper(m.review_status COLLATE "C") IN ('PENDING', 'APPROVED', 'REJECTED')
                          AND m.review_status <> upper(m.review_status COLLATE "C")
                      )
                  )
                ORDER BY m.id
                LIMIT 1000
                FOR UPDATE
            ) s;
        END IF;

        IF batch_ids IS NULL OR next_id IS NULL THEN
            COMMIT;
            EXIT;
        END IF;

        WITH locked AS (
            SELECT m.id, m.category, m.categories, m.venue_type, m.review_status
            FROM public.map_markers m
            WHERE m.id = ANY(batch_ids)
        ),
        repaired AS (
            SELECT
                l.id,
                l.category AS locked_category,
                l.categories AS locked_categories,
                l.venue_type AS locked_venue_type,
                CASE
                    WHEN upper(l.review_status COLLATE "C") IN ('PENDING', 'APPROVED', 'REJECTED')
                        THEN upper(l.review_status COLLATE "C")
                    ELSE l.review_status
                END AS repaired_review_status,
                (
                    cardinality(l.categories) = 0
                    OR cardinality(l.categories) > 4
                    OR array_ndims(l.categories) IS DISTINCT FROM 1
                    OR array_lower(l.categories, 1) IS DISTINCT FROM 1
                    OR CASE
                        WHEN array_ndims(l.categories) = 1 THEN array_position(l.categories, NULL) IS NOT NULL
                        ELSE true
                    END
                ) AS categories_need_repair,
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
            SET categories = CASE
                    WHEN r.categories_need_repair THEN r.repaired_categories
                    ELSE r.locked_categories
                END,
                venue_type = CASE
                    WHEN r.categories_need_repair
                        AND r.locked_venue_type IS NOT NULL
                        AND NOT coalesce('accessible_toilet' = ANY(r.repaired_categories), false)
                    THEN NULL
                    ELSE r.locked_venue_type
                END,
                review_status = r.repaired_review_status
            FROM repaired r
            WHERE m.id = r.id
            RETURNING
                m.id AS marker_id,
                r.categories_need_repair,
                r.locked_category::text AS old_category,
                to_jsonb(r.locked_categories) AS old_categories,
                r.locked_venue_type::text AS old_venue_type,
                m.category::text AS new_category,
                to_jsonb(m.categories) AS new_categories,
                m.venue_type::text AS new_venue_type
        )
        INSERT INTO public._lycoris_0021_marker_repairs (
            marker_id,
            old_category,
            old_categories,
            old_venue_type,
            new_category,
            new_categories,
            new_venue_type
        )
        SELECT
            u.marker_id,
            u.old_category,
            u.old_categories,
            u.old_venue_type,
            u.new_category,
            u.new_categories,
            u.new_venue_type
        FROM updated u
        WHERE u.categories_need_repair
        ON CONFLICT (marker_id) DO UPDATE SET
            old_category = EXCLUDED.old_category,
            old_categories = EXCLUDED.old_categories,
            old_venue_type = EXCLUDED.old_venue_type,
            new_category = EXCLUDED.new_category,
            new_categories = EXCLUDED.new_categories,
            new_venue_type = EXCLUDED.new_venue_type;

        COMMIT;
        last_id := next_id;
    END LOOP;

    -- 3. 单遍按 proposal.id 分页（单批严格 <= 1000 行）关联暂存表主键同步匹配旧快照的 PENDING 提案：
    --    首页与后续页拆分为独立 SQL 语句，使后续页的无条件 `p.id > last_id` 在 PL/pgSQL 通用计划下
    --    始终可直接走主键索引范围扫描（不回扫已处理前缀），并在同事务推进持久化游标。
    IF EXISTS (SELECT 1 FROM public._lycoris_0021_marker_repairs LIMIT 1) THEN
        SELECT last_proposal_id
        INTO last_id
        FROM public._lycoris_0021_cursor
        WHERE id = 1;

        LOOP
            IF last_id IS NULL THEN
                WITH batch_props AS (
                    SELECT
                        p.id,
                        p.base_content,
                        r.old_category,
                        r.old_categories,
                        r.old_venue_type,
                        r.new_category,
                        r.new_categories,
                        r.new_venue_type
                    FROM public.marker_edit_proposals p
                    JOIN public._lycoris_0021_marker_repairs r
                      ON r.marker_id = p.marker_id
                    WHERE p.status = 'PENDING'
                      AND p.base_content IS NOT NULL
                    ORDER BY p.id
                    LIMIT 1000
                    FOR UPDATE OF p
                ),
                updated_props AS (
                    UPDATE public.marker_edit_proposals p
                    SET base_content = b.base_content || jsonb_build_object(
                        'category', b.new_category,
                        'categories', b.new_categories,
                        'venue_type', b.new_venue_type
                    )
                    FROM batch_props b
                    WHERE p.id = b.id
                      AND b.base_content->'categories' = b.old_categories
                      AND (b.base_content->>'category') IS NOT DISTINCT FROM b.old_category
                      AND b.base_content ? 'venue_type'
                      AND (b.base_content->>'venue_type') IS NOT DISTINCT FROM b.old_venue_type
                    RETURNING p.id
                )
                SELECT
                    (SELECT count(*)::integer FROM batch_props),
                    (SELECT max(id) FROM batch_props),
                    (SELECT count(*)::integer FROM updated_props)
                INTO batch_count, next_id, updated_count;
            ELSE
                WITH batch_props AS (
                    SELECT
                        p.id,
                        p.base_content,
                        r.old_category,
                        r.old_categories,
                        r.old_venue_type,
                        r.new_category,
                        r.new_categories,
                        r.new_venue_type
                    FROM public.marker_edit_proposals p
                    JOIN public._lycoris_0021_marker_repairs r
                      ON r.marker_id = p.marker_id
                    WHERE p.id > last_id
                      AND p.status = 'PENDING'
                      AND p.base_content IS NOT NULL
                    ORDER BY p.id
                    LIMIT 1000
                    FOR UPDATE OF p
                ),
                updated_props AS (
                    UPDATE public.marker_edit_proposals p
                    SET base_content = b.base_content || jsonb_build_object(
                        'category', b.new_category,
                        'categories', b.new_categories,
                        'venue_type', b.new_venue_type
                    )
                    FROM batch_props b
                    WHERE p.id = b.id
                      AND b.base_content->'categories' = b.old_categories
                      AND (b.base_content->>'category') IS NOT DISTINCT FROM b.old_category
                      AND b.base_content ? 'venue_type'
                      AND (b.base_content->>'venue_type') IS NOT DISTINCT FROM b.old_venue_type
                    RETURNING p.id
                )
                SELECT
                    (SELECT count(*)::integer FROM batch_props),
                    (SELECT max(id) FROM batch_props),
                    (SELECT count(*)::integer FROM updated_props)
                INTO batch_count, next_id, updated_count;
            END IF;

            IF batch_count = 0 OR next_id IS NULL THEN
                COMMIT;
                EXIT;
            END IF;

            INSERT INTO public._lycoris_0021_cursor (id, last_proposal_id)
            VALUES (1, next_id)
            ON CONFLICT (id) DO UPDATE SET last_proposal_id = EXCLUDED.last_proposal_id;
            COMMIT;
            last_id := next_id;
        END LOOP;
    END IF;

    -- 4. 分批回填 map_markers.reviewed_at（所有 moderation_events 查询均走 moderation_events_marker_idx，
    --    首页与后续页拆分保证 PL/pgSQL 通用计划下始终走主键索引定位）。
    last_id := NULL;
    LOOP
        IF last_id IS NULL THEN
            SELECT array_agg(id ORDER BY id), max(id)
            INTO batch_ids, next_id
            FROM (
                SELECT id
                FROM public.map_markers
                WHERE review_status <> 'PENDING'
                  AND reviewed_at IS NULL
                ORDER BY id
                LIMIT 1000
                FOR UPDATE
            ) s;
        ELSE
            SELECT array_agg(id ORDER BY id), max(id)
            INTO batch_ids, next_id
            FROM (
                SELECT id
                FROM public.map_markers
                WHERE id > last_id
                  AND review_status <> 'PENDING'
                  AND reviewed_at IS NULL
                ORDER BY id
                LIMIT 1000
                FOR UPDATE
            ) s;
        END IF;

        IF batch_ids IS NULL OR next_id IS NULL THEN
            COMMIT;
            EXIT;
        END IF;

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
        WHERE m.id = ANY(batch_ids)
          AND m.review_status <> 'PENDING'
          AND m.reviewed_at IS NULL;

        COMMIT;
        last_id := next_id;
    END LOOP;

    -- 5. 全部点位修复与提案基线同步完成后清理内部暂存表与游标表，保持最终库表零冗余。
    DROP TABLE IF EXISTS public._lycoris_0021_cursor;
    DROP TABLE IF EXISTS public._lycoris_0021_marker_repairs;
    COMMIT;
END
$$;
