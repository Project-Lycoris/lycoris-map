-- 空间近距重复点位检查：返回半径内公开已审核点位，以及（已登录时）本人待审点位。
-- 兼容历史分类别名（按 Unicode White_Space 全部 25 个码点去首尾空白后转小写，与 Rust str::trim() 完全等价，
-- 未知/旧值映射为 self_definition）以及 location IS NULL 的有限历史越界坐标：
-- 对 |coord| < 2^53 采用精确 IEEE-754 整数部分 `trunc::bigint % 360 + (x - trunc)` 约简（在 PG 17/18 上均零舍入误差，
-- 例如 100000000000000.25 精确折回 -79.75），超大有限值回退 `mod(x::numeric, 360.0)`，处理越极经度翻转后
-- 用同一规范化 WGS84 坐标同时计算球面距离与返回显示坐标。
-- 参数：$1=lat, $2=lng, $3=radius_meters, $4=categories (nullable text[]), $5=caller_public_id (nullable text)
WITH legacy_null_public AS (
    SELECT
        m.id,
        norm.norm_lat,
        norm.norm_lng
    FROM public.map_markers m
    CROSS JOIN LATERAL (
        SELECT
            CASE
                WHEN lat_step.lat_180 IS NULL THEN NULL
                WHEN lat_step.lat_180 > 90.0::double precision THEN 180.0::double precision - lat_step.lat_180
                WHEN lat_step.lat_180 < -90.0::double precision THEN -180.0::double precision - lat_step.lat_180
                ELSE lat_step.lat_180
            END AS norm_lat,
            CASE
                WHEN lat_step.lat_180 IS NULL OR lng_step.lng_180 IS NULL THEN NULL
                WHEN lat_step.lat_180 > 90.0::double precision OR lat_step.lat_180 < -90.0::double precision THEN
                    CASE
                        WHEN lng_step.lng_180 > 0.0::double precision THEN lng_step.lng_180 - 180.0::double precision
                        ELSE lng_step.lng_180 + 180.0::double precision
                    END
                ELSE lng_step.lng_180
            END AS norm_lng
        FROM (
            SELECT
                CASE
                    WHEN lat_mod IS NULL THEN NULL
                    WHEN lat_mod > 180.0::double precision THEN lat_mod - 360.0::double precision
                    WHEN lat_mod < -180.0::double precision THEN lat_mod + 360.0::double precision
                    ELSE lat_mod
                END AS lat_180
            FROM (
                SELECT CASE
                    WHEN m.lat > '-Infinity'::double precision
                        AND m.lat < 'Infinity'::double precision
                        AND m.lng > '-Infinity'::double precision
                        AND m.lng < 'Infinity'::double precision
                    THEN CASE
                        WHEN abs(m.lat) < 9007199254740992.0::double precision
                            THEN (trunc(m.lat)::bigint % 360)::double precision + (m.lat - trunc(m.lat))
                        ELSE mod(m.lat::numeric, 360.0)::double precision
                    END
                    ELSE NULL
                END AS lat_mod
            ) lat_raw
        ) lat_step
        CROSS JOIN LATERAL (
            SELECT
                CASE
                    WHEN lng_mod IS NULL THEN NULL
                    WHEN lng_mod > 180.0::double precision THEN lng_mod - 360.0::double precision
                    WHEN lng_mod < -180.0::double precision THEN lng_mod + 360.0::double precision
                    ELSE lng_mod
                END AS lng_180
            FROM (
                SELECT CASE
                    WHEN lat_step.lat_180 IS NOT NULL
                        AND m.lng > '-Infinity'::double precision
                        AND m.lng < 'Infinity'::double precision
                    THEN CASE
                        WHEN abs(m.lng) < 9007199254740992.0::double precision
                            THEN (trunc(m.lng)::bigint % 360)::double precision + (m.lng - trunc(m.lng))
                        ELSE mod(m.lng::numeric, 360.0)::double precision
                    END
                    ELSE NULL
                END AS lng_mod
            ) lng_raw
        ) lng_step
    ) norm
    WHERE m.is_public = true
      AND m.review_status = 'APPROVED'
      AND m.deactivated = false
      AND m.location IS NULL
      AND m.lat > '-Infinity'::double precision
      AND m.lat < 'Infinity'::double precision
      AND m.lng > '-Infinity'::double precision
      AND m.lng < 'Infinity'::double precision
      AND (
            $4::text[] IS NULL
            OR EXISTS (
                SELECT 1
                FROM unnest(m.categories) AS cat
                WHERE (
                    CASE
                        WHEN lower(btrim(cat, U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000'))
                            IN ('accessible_toilet', 'baby_room', 'friendly_clinic', 'self_definition')
                            THEN lower(btrim(cat, U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000'))
                        ELSE 'self_definition'
                    END
                ) = ANY($4::text[])
            )
          )
),
own_pending_raw AS (
    SELECT
        m.id,
        m.location,
        CASE
            WHEN m.location IS NOT NULL THEN m.lat
            ELSE norm.norm_lat
        END AS norm_lat,
        CASE
            WHEN m.location IS NOT NULL THEN m.lng
            ELSE norm.norm_lng
        END AS norm_lng
    FROM public.map_markers m
    CROSS JOIN LATERAL (
        SELECT
            CASE
                WHEN lat_step.lat_180 IS NULL THEN NULL
                WHEN lat_step.lat_180 > 90.0::double precision THEN 180.0::double precision - lat_step.lat_180
                WHEN lat_step.lat_180 < -90.0::double precision THEN -180.0::double precision - lat_step.lat_180
                ELSE lat_step.lat_180
            END AS norm_lat,
            CASE
                WHEN lat_step.lat_180 IS NULL OR lng_step.lng_180 IS NULL THEN NULL
                WHEN lat_step.lat_180 > 90.0::double precision OR lat_step.lat_180 < -90.0::double precision THEN
                    CASE
                        WHEN lng_step.lng_180 > 0.0::double precision THEN lng_step.lng_180 - 180.0::double precision
                        ELSE lng_step.lng_180 + 180.0::double precision
                    END
                ELSE lng_step.lng_180
            END AS norm_lng
        FROM (
            SELECT
                CASE
                    WHEN lat_mod IS NULL THEN NULL
                    WHEN lat_mod > 180.0::double precision THEN lat_mod - 360.0::double precision
                    WHEN lat_mod < -180.0::double precision THEN lat_mod + 360.0::double precision
                    ELSE lat_mod
                END AS lat_180
            FROM (
                SELECT CASE
                    WHEN m.location IS NULL
                        AND m.lat > '-Infinity'::double precision
                        AND m.lat < 'Infinity'::double precision
                        AND m.lng > '-Infinity'::double precision
                        AND m.lng < 'Infinity'::double precision
                    THEN CASE
                        WHEN abs(m.lat) < 9007199254740992.0::double precision
                            THEN (trunc(m.lat)::bigint % 360)::double precision + (m.lat - trunc(m.lat))
                        ELSE mod(m.lat::numeric, 360.0)::double precision
                    END
                    ELSE NULL
                END AS lat_mod
            ) lat_raw
        ) lat_step
        CROSS JOIN LATERAL (
            SELECT
                CASE
                    WHEN lng_mod IS NULL THEN NULL
                    WHEN lng_mod > 180.0::double precision THEN lng_mod - 360.0::double precision
                    WHEN lng_mod < -180.0::double precision THEN lng_mod + 360.0::double precision
                    ELSE lng_mod
                END AS lng_180
            FROM (
                SELECT CASE
                    WHEN lat_step.lat_180 IS NOT NULL
                        AND m.lng > '-Infinity'::double precision
                        AND m.lng < 'Infinity'::double precision
                    THEN CASE
                        WHEN abs(m.lng) < 9007199254740992.0::double precision
                            THEN (trunc(m.lng)::bigint % 360)::double precision + (m.lng - trunc(m.lng))
                        ELSE mod(m.lng::numeric, 360.0)::double precision
                    END
                    ELSE NULL
                END AS lng_mod
            ) lng_raw
        ) lng_step
    ) norm
    WHERE $5::text IS NOT NULL
      AND m.user_public_id = $5::text
      AND m.review_status = 'PENDING'
      AND m.deactivated = false
      AND (
            (
                m.location IS NOT NULL
                AND ST_DWithin(
                    m.location,
                    ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326)::geography,
                    $3::double precision,
                    false
                )
            )
            OR (
                m.location IS NULL
                AND m.lat > '-Infinity'::double precision
                AND m.lat < 'Infinity'::double precision
                AND m.lng > '-Infinity'::double precision
                AND m.lng < 'Infinity'::double precision
            )
          )
      AND (
            $4::text[] IS NULL
            OR EXISTS (
                SELECT 1
                FROM unnest(m.categories) AS cat
                WHERE (
                    CASE
                        WHEN lower(btrim(cat, U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000'))
                            IN ('accessible_toilet', 'baby_room', 'friendly_clinic', 'self_definition')
                            THEN lower(btrim(cat, U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000'))
                        ELSE 'self_definition'
                    END
                ) = ANY($4::text[])
            )
          )
),
candidates AS (
    SELECT
        m.id,
        m.lat AS norm_lat,
        m.lng AS norm_lng,
        ST_Distance(
            m.location,
            ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326)::geography,
            false
        ) AS distance
    FROM public.map_markers m
    WHERE m.is_public = true
      AND m.review_status = 'APPROVED'
      AND m.deactivated = false
      AND m.location IS NOT NULL
      AND ST_DWithin(
            m.location,
            ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326)::geography,
            $3::double precision,
            false
          )
      AND (
            $4::text[] IS NULL
            OR EXISTS (
                SELECT 1
                FROM unnest(m.categories) AS cat
                WHERE (
                    CASE
                        WHEN lower(btrim(cat, U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000'))
                            IN ('accessible_toilet', 'baby_room', 'friendly_clinic', 'self_definition')
                            THEN lower(btrim(cat, U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000'))
                        ELSE 'self_definition'
                    END
                ) = ANY($4::text[])
            )
          )
    UNION ALL
    SELECT
        l.id,
        l.norm_lat,
        l.norm_lng,
        CASE
            WHEN l.norm_lat IS NOT NULL AND l.norm_lng IS NOT NULL THEN ST_Distance(
                ST_SetSRID(ST_MakePoint(l.norm_lng, l.norm_lat), 4326)::geography,
                ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326)::geography,
                false
            )
            ELSE NULL
        END AS distance
    FROM legacy_null_public l
    UNION ALL
    SELECT
        p.id,
        p.norm_lat,
        p.norm_lng,
        CASE
            WHEN p.location IS NOT NULL THEN ST_Distance(
                p.location,
                ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326)::geography,
                false
            )
            WHEN p.norm_lat IS NOT NULL AND p.norm_lng IS NOT NULL THEN ST_Distance(
                ST_SetSRID(ST_MakePoint(p.norm_lng, p.norm_lat), 4326)::geography,
                ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326)::geography,
                false
            )
            ELSE NULL
        END AS distance
    FROM own_pending_raw p
)
SELECT
    m.id,
    m.version,
    c.norm_lat AS "lat!",
    c.norm_lng AS "lng!",
    m.category, m.title, m.description,
    m.source_language, m.is_public, m.username, m.user_public_id,
    m.client_request_id, m.is_active, m.open_time_start, m.open_time_end,
    m.review_status, m.last_edited_by, m.last_edited_by_public_id,
    m.last_edited_by_owner, m.mark_image, m.venue_type, m.categories,
    m.opening_hours_note, m.deactivated, m.created_at, m.updated_at
FROM public.map_markers m
JOIN candidates c ON c.id = m.id
WHERE c.distance <= $3::double precision
ORDER BY c.distance ASC, m.id ASC
LIMIT 10
