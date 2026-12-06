SELECT
    kind AS "kind!",
    id AS "id!",
    marker_id AS "marker_id!",
    marker_title AS "marker_title!",
    status AS "status!",
    review_note,
    created_at AS "created_at!",
    reviewed_at,
    image_url
FROM (
    (SELECT 'marker'::text AS kind,
            id,
            id AS marker_id,
            title::text AS marker_title,
            review_status::text AS status,
            review_note::text AS review_note,
            created_at,
            CASE WHEN review_status = 'PENDING' THEN NULL ELSE coalesce(reviewed_at, updated_at) END AS reviewed_at,
            NULL::text AS image_url
     FROM map_markers
     WHERE user_public_id = $1
       AND deactivated = false
     ORDER BY created_at DESC, id DESC
     LIMIT 200)
    UNION ALL
    (SELECT 'edit'::text AS kind,
            p.id,
            p.marker_id,
            p.marker_title::text AS marker_title,
            p.status::text AS status,
            p.review_note::text AS review_note,
            p.created_at,
            p.reviewed_at,
            NULL::text AS image_url
     FROM marker_edit_proposals p
     JOIN map_markers m ON m.id = p.marker_id
     WHERE p.proposer_public_id = $1
       AND m.deactivated = false
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT 200)
    UNION ALL
    (SELECT 'image'::text AS kind,
            p.id,
            p.marker_id,
            p.marker_title::text AS marker_title,
            p.status::text AS status,
            p.review_note::text AS review_note,
            p.created_at,
            p.reviewed_at,
            p.image_url::text AS image_url
     FROM marker_image_proposals p
     JOIN map_markers m ON m.id = p.marker_id
     WHERE p.proposer_public_id = $1
       AND m.deactivated = false
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT 200)
) combined
ORDER BY created_at DESC, kind ASC, id DESC
LIMIT 200
