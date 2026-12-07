UPDATE map_markers
SET review_note = $2,
    reviewed_at = CASE WHEN $3 THEN now() ELSE reviewed_at END
WHERE id = $1
