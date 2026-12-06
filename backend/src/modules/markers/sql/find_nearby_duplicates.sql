-- 空间近距重复点位检查：返回半径内公开已审核点位，以及（已登录时）本人待审点位。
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
      AND ($4::text[] IS NULL OR m.categories && $4::text[])
      AND ST_DWithin(
            m.location,
            ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326)::geography,
            $3::double precision,
            false
          )
    UNION ALL
    SELECT
        m.id,
        ST_Distance(
            m.location,
            ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326)::geography,
            false
        ) AS distance
    FROM public.map_markers m
    WHERE $5::text IS NOT NULL
      AND m.user_public_id = $5::text
      AND m.review_status = 'PENDING'
      AND m.deactivated = false
      AND m.location IS NOT NULL
      AND ($4::text[] IS NULL OR m.categories && $4::text[])
      AND ST_DWithin(
            m.location,
            ST_SetSRID(ST_MakePoint($2::double precision, $1::double precision), 4326)::geography,
            $3::double precision,
            false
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
ORDER BY c.distance ASC, m.id ASC
LIMIT 10
