-- 空间近距重复点位检查：返回半径内公开已审核点位，以及（已登录时）本人待审点位。
-- 兼容历史分类别名（未知/旧值映射为 self_definition）以及 location IS NULL 的有限历史越界坐标。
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
                        WHEN lower(cat) IN ('accessible_toilet', 'baby_room', 'friendly_clinic', 'self_definition')
                            THEN lower(cat)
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
                        WHEN lower(cat) IN ('accessible_toilet', 'baby_room', 'friendly_clinic', 'self_definition')
                            THEN lower(cat)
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
                        WHEN lower(cat) IN ('accessible_toilet', 'baby_room', 'friendly_clinic', 'self_definition')
                            THEN lower(cat)
                        ELSE 'self_definition'
                    END
                ) = ANY($4::text[])
            )
          )
)
SELECT
    m.id, m.version, m.lat, m.lng, m.category, m.title, m.description,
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
