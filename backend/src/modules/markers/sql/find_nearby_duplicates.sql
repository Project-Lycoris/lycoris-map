-- 空间近距重复点位检查：返回半径内公开已审核点位，以及（已登录时）本人待审点位。
-- 兼容历史分类别名（trim+小写，未知/旧值映射为 self_definition）以及 location IS NULL 的有限历史越界坐标；
-- 对越界历史坐标在返回投影中折叠回合法 WGS84 显示区间 [-90,90] / [-180,180]，避免破坏客户端坐标契约。
-- 参数：$1=lat, $2=lng, $3=radius_meters, $4=categories (nullable text[]), $5=caller_public_id (nullable text)
WITH candidates AS (
    SELECT
        m.id,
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
                        WHEN lower(btrim(cat)) IN ('accessible_toilet', 'baby_room', 'friendly_clinic', 'self_definition')
                            THEN lower(btrim(cat))
                        ELSE 'self_definition'
                    END
                ) = ANY($4::text[])
            )
          )
    UNION ALL
    SELECT
        m.id,
        CASE
            WHEN m.lat > '-Infinity'::double precision
                AND m.lat < 'Infinity'::double precision
                AND m.lng > '-Infinity'::double precision
                AND m.lng < 'Infinity'::double precision
            THEN 6371000 * 2 * asin(sqrt(
                    LEAST(1.0, GREATEST(0.0,
                        power(sin(radians((m.lat - $1::double precision) / 2)), 2)
                        + cos(radians($1::double precision)) * cos(radians(m.lat))
                        * power(sin(radians((m.lng - $2::double precision) / 2)), 2)
                    ))
                 ))
            ELSE NULL
        END AS distance
    FROM public.map_markers m
    WHERE m.is_public = true
      AND m.review_status = 'APPROVED'
      AND m.deactivated = false
      AND m.location IS NULL
      AND (
            $4::text[] IS NULL
            OR EXISTS (
                SELECT 1
                FROM unnest(m.categories) AS cat
                WHERE (
                    CASE
                        WHEN lower(btrim(cat)) IN ('accessible_toilet', 'baby_room', 'friendly_clinic', 'self_definition')
                            THEN lower(btrim(cat))
                        ELSE 'self_definition'
                    END
                ) = ANY($4::text[])
            )
          )
    UNION ALL
    SELECT
        m.id,
        CASE
            WHEN m.location IS NOT NULL THEN ST_Distance(
                m.location,
                ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326)::geography,
                false
            )
            WHEN m.lat > '-Infinity'::double precision
                AND m.lat < 'Infinity'::double precision
                AND m.lng > '-Infinity'::double precision
                AND m.lng < 'Infinity'::double precision
            THEN 6371000 * 2 * asin(sqrt(
                    LEAST(1.0, GREATEST(0.0,
                        power(sin(radians((m.lat - $1::double precision) / 2)), 2)
                        + cos(radians($1::double precision)) * cos(radians(m.lat))
                        * power(sin(radians((m.lng - $2::double precision) / 2)), 2)
                    ))
                 ))
            ELSE NULL
        END AS distance
    FROM public.map_markers m
    WHERE $5::text IS NOT NULL
      AND m.user_public_id = $5::text
      AND m.review_status = 'PENDING'
      AND m.deactivated = false
      AND (
            m.location IS NULL
            OR ST_DWithin(
                m.location,
                ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326)::geography,
                $3::double precision,
                false
            )
          )
      AND (
            $4::text[] IS NULL
            OR EXISTS (
                SELECT 1
                FROM unnest(m.categories) AS cat
                WHERE (
                    CASE
                        WHEN lower(btrim(cat)) IN ('accessible_toilet', 'baby_room', 'friendly_clinic', 'self_definition')
                            THEN lower(btrim(cat))
                        ELSE 'self_definition'
                    END
                ) = ANY($4::text[])
            )
          )
)
SELECT
    m.id,
    m.version,
    CASE
        WHEN m.location IS NOT NULL THEN m.lat
        ELSE GREATEST(-90.0::double precision, LEAST(90.0::double precision,
            degrees(asin(LEAST(1.0::double precision, GREATEST(-1.0::double precision, sin(radians(m.lat))))))
        ))
    END AS "lat!",
    CASE
        WHEN m.location IS NOT NULL THEN m.lng
        ELSE GREATEST(-180.0::double precision, LEAST(180.0::double precision,
            CASE
                WHEN abs(m.lng + CASE WHEN cos(radians(m.lat)) < 0 THEN 180.0::double precision ELSE 0.0::double precision END) < 1e12::double precision
                THEN (m.lng + CASE WHEN cos(radians(m.lat)) < 0 THEN 180.0::double precision ELSE 0.0::double precision END)
                    - 360.0::double precision * floor(((m.lng + CASE WHEN cos(radians(m.lat)) < 0 THEN 180.0::double precision ELSE 0.0::double precision END) + 180.0::double precision) / 360.0::double precision)
                ELSE degrees(atan2(
                    sin(radians(m.lng + CASE WHEN cos(radians(m.lat)) < 0 THEN 180.0::double precision ELSE 0.0::double precision END)),
                    cos(radians(m.lng + CASE WHEN cos(radians(m.lat)) < 0 THEN 180.0::double precision ELSE 0.0::double precision END))
                ))
            END
        ))
    END AS "lng!",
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
