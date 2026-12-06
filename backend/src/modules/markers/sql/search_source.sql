SELECT
    id, version, lat, lng, category, title, description, source_language,
    is_public, username, user_public_id, client_request_id, is_active,
    open_time_start, open_time_end, review_status, last_edited_by,
    last_edited_by_public_id, last_edited_by_owner, mark_image, venue_type, categories, opening_hours_note, deactivated, created_at, updated_at
FROM map_markers m
WHERE m.is_public = true
  AND m.review_status = 'APPROVED'
  AND m.deactivated = false
  AND public.marker_search_text(m.title, m.description, m.category, m.categories, m.opening_hours_note)
      LIKE lower($1) ESCAPE '\'
  AND (
    lower(m.title) LIKE lower($1) ESCAPE '\'
    OR (m.description IS NOT NULL AND lower(m.description) LIKE lower($1) ESCAPE '\')
    OR lower(m.category) LIKE lower($1) ESCAPE '\'
    OR EXISTS (
        SELECT 1
        FROM unnest(m.categories) AS cat
        WHERE lower(cat) LIKE lower($1) ESCAPE '\'
    )
    OR (m.opening_hours_note IS NOT NULL AND lower(m.opening_hours_note) LIKE lower($1) ESCAPE '\')
  )
ORDER BY m.id ASC
LIMIT 200
