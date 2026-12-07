SELECT
    p.id, p.marker_id, p.marker_title, p.marker_lat, p.marker_lng, p.category, p.title, p.description,
    p.language, p.is_public, p.is_active, p.open_time_start, p.open_time_end, p.venue_type, p.categories, p.opening_hours_note,
    p.proposer_username, p.proposer_public_id, p.proposer_is_owner, p.status,
    p.base_marker_version, p.base_content, p.created_at,
    m.version AS "current_marker_version!",
    coalesce(
        upper(m.review_status COLLATE "C") <> 'REJECTED'
        AND p.base_marker_version IS NOT NULL
        AND p.base_marker_version <= m.version
        AND CASE
            WHEN p.base_content IS NOT NULL THEN p.base_content = jsonb_build_object(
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
            ELSE p.base_marker_version = m.version
        END,
        false
    ) AS "base_content_current!"
FROM marker_edit_proposals p
JOIN map_markers m ON m.id = p.marker_id
WHERE p.status = 'PENDING'
  AND m.deactivated = false
ORDER BY p.created_at DESC, p.id DESC
