SELECT
    t.id, t.marker_id, t.language, t.title, t.description, t.source_hash
FROM map_marker_translations t
JOIN map_markers m ON m.id = t.marker_id
WHERE m.is_public = true
  AND m.review_status = 'APPROVED'
  AND m.deactivated = false
  AND t.language IN ('en', 'zh')
  AND ($2::bigint IS NULL OR t.id > $2)
  AND public.translation_search_text(t.title, t.description) LIKE lower($1) ESCAPE '\'
  AND (
    lower(t.title) LIKE lower($1) ESCAPE '\'
    OR (t.description IS NOT NULL AND lower(t.description) LIKE lower($1) ESCAPE '\')
  )
ORDER BY t.id ASC
LIMIT 200
