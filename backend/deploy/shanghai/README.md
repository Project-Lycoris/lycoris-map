# Shanghai production

`lycoris-map.cn` runs Web, Rust, PostgreSQL/PostGIS and Redis on `111.229.9.16`.
Shanghai is the sole write authority. The overseas Web remains on Cloudflare Pages;
`api.lycoris-map.com` is a Cloudflare Worker route to the same Shanghai API, preserving
the URL used by installed native apps. See `../cloudflare-api/worker.js`.

Cutover completed on **2026-10-08**. The active database is
`lycoris_import_2026100802`, with originals in `/opt/lycoris/data/uploads-final-20261008`.
The previous application is stopped with container restart disabled. Both Web
domains and the native API were checked against the same public marker IDs;
search, nearby results, details, images, authorization and HTTPS redirects passed.
The complete source snapshot, final Shanghai dump and private configuration are
also retained in the operator's local `Documents/Lycoris-Backups` directory.

## Host layout

- Release: `/opt/lycoris/releases/shanghai-20261008` (backend from `ded3b83`).
- Private configuration: `/opt/lycoris/private/{app,smtp,deploy}.env`, mode 0600.
- PostgreSQL/Redis and original images: `/opt/lycoris/data`.
- Migration snapshots and previous configurations: `/opt/lycoris/backups`.
- Caddy serves public HTTPS and redirects HTTP; nginx serves static Web files on
  loopback 18080. Rust, PostgreSQL and Redis bind only to loopback.
- `LYCORIS_GATEWAY_IMAGE` can pin the verified imported Caddy image ID when the
  registry is unreachable. Backend and frontend releases are explicitly pinned.

Compose uses raw environment files. Do not print expanded Compose configuration or
commit private files. `SESSION_COOKIE_SECURE=true`; the exact write origins are
`https://lycoris-map.cn`, `https://www.lycoris-map.cn`, and `https://lycoris-map.com`.
Cookie domains are unset, keeping each site's browser session host-only. Accounts,
password hashes, favorites, moderation records and uploads share the same database.
Old sessions are not carried over; users sign in again after the cutover.

## Copy and cutover

1. Back up both hosts' configuration and databases. Compare the previous Shanghai
   snapshot to ensure it contains no unmerged private edits.
2. `copy-snapshot.py --output /opt/lycoris/backups/<batch>` captures a consistent
   source PostgreSQL snapshot, full table fingerprints and immutable original
   images. Photo albums and resumable-upload bytes are included. Redis and session
   tokens are deliberately excluded. Transfer privately and verify SHA256SUMS.
3. Restore to a **new** `lycoris_import_<digits>` database and new media directory
   with `restore-copy.py`; verify with `verify-copy.py` before running the app.
   During final cutover, `--media-source` reuses previously copied immutable
   originals after checking every size and SHA-256. Transfer new originals first;
   retain and verify the complete final archive separately as a recovery backup.
4. Run the new image's explicit `--migrate`, preserving a pre-migration dump.
   Normal startup only validates schema compatibility.
5. Rehearse readiness, public/search/nearby/detail/media, denied writes, and SMTP
   TLS/authentication. Before enabling both public sites, stop source application
   writes, capture the final database and any newly added originals, then repeat
   restoration and validation. Never activate two independently writable copies.
6. Start Shanghai with the final imported database. Activate the API Worker route,
   verify both domains and native API requests, and leave the old application
   stopped. Retain the old database and images as historical recovery material.

The snapshot helpers describe the one-time Korea-to-Shanghai migration. For later
releases, back up the **active Shanghai database** and upload directory. If the
release adds migrations, explicitly run the new image's `--migrate`; otherwise
normal startup validates the existing schema without changing it. Recreate only
the changed services with this stack's
`compose.yml` and `/opt/lycoris/private/deploy.env`. Do not deploy against the retired
Korea stack or copy its historical database over new Shanghai writes.

### Pre-flight constraint audit before `--migrate` (migrations 0014–0022)

Migration `0021` normalizes case for recognized values and repairs category arrays
(automatically repairing every row for `ck_map_markers_categories_bounds` and
`ck_marker_edit_proposals_categories_bounds`, so those two constraints need no
pre-flight check), and migration `0022` runs `VALIDATE CONSTRAINT` across six tables
after `0021` has already committed. Before running `--migrate` against production,
run the read-only pre-flight check below and confirm every query returns **zero rows**
(if any unexpected value appears, inspect and clean it up before migrating):

```sql
-- 1. users.role (allowed case-insensitively: USER, ADMIN)
SELECT DISTINCT role FROM public.users
 WHERE role IS NULL OR upper(role COLLATE "C") NOT IN ('USER', 'ADMIN');

-- 2. map_markers.review_status (allowed after 0021 case normalization: PENDING, APPROVED, REJECTED)
SELECT DISTINCT review_status FROM public.map_markers
 WHERE review_status IS NULL OR upper(review_status COLLATE "C") NOT IN ('PENDING', 'APPROVED', 'REJECTED');

-- 3. marker_edit_proposals.status (allowed after 0021 case normalization)
SELECT DISTINCT status FROM public.marker_edit_proposals
 WHERE status IS NULL OR upper(status COLLATE "C") NOT IN ('PENDING', 'APPROVED', 'REJECTED');

-- 4. marker_image_proposals.status (allowed after 0021 case normalization)
SELECT DISTINCT status FROM public.marker_image_proposals
 WHERE status IS NULL OR upper(status COLLATE "C") NOT IN ('PENDING', 'APPROVED', 'REJECTED');

-- 5. moderation_events.target_kind (exact lowercase required: marker, edit, image, user)
SELECT DISTINCT target_kind FROM public.moderation_events
 WHERE target_kind IS NULL OR target_kind NOT IN ('marker', 'edit', 'image', 'user');

-- 6. marker_image_uploads staged_bytes invariant
SELECT upload_id, status, received_bytes, octet_length(staged_bytes) AS staged_len
  FROM public.marker_image_uploads
 WHERE NOT (
       (status = 'UPLOADING' AND (octet_length(staged_bytes) = 0 OR octet_length(staged_bytes) = received_bytes))
    OR (status <> 'UPLOADING' AND octet_length(staged_bytes) = 0)
 );
```

### Mixed-version rolling upgrade (`RESUMABLE_UPLOAD_CHUNKS_ENABLED`)

On single-instance in-place cutover (stop the old container, run `--migrate`, then
start the new container), the default `RESUMABLE_UPLOAD_CHUNKS_ENABLED=true` is safe:
the new binary transparently completes in-flight 0013 uploads staged in
`marker_image_uploads.staged_bytes` while storing new uploads in
`marker_image_upload_chunks`.

If an **already-running** 0013 instance and a post-0016 instance will ever share
live traffic during a rolling rollout:
1. Run `--migrate` and set `RESUMABLE_UPLOAD_CHUNKS_ENABLED=false` in
   `/opt/lycoris/private/app.env` **before** routing traffic to any post-0016
   instance, so both versions write to `staged_bytes` and can complete each other's
   in-flight uploads.
   - **No 0013 restarts or in-place binary rollback after migration 0014**: once
     `--migrate` records migration `0014`+ in `_sqlx_migrations`, any newly started
     or restarted `0013` container rejects the unknown migration version at startup
     (`verify_applied`). `RESUMABLE_UPLOAD_CHUNKS_ENABLED=false` keeps existing live
     `0013` processes serving uploads only until they drain; it cannot bring back a
     replaced `0013` replica or roll back the binary to `0013`. Take a pre-upgrade
     database backup before running `--migrate`, and plan forward-fix upgrades (or
     single-instance in-place cutover) rather than restarting `0013` replicas.
   - **Fail-closed admin routes during drain**: version-checked moderation
     (`POST /api/admin/v2/markers/{id}/approve|reject`,
     `POST /api/admin/v2/markers/edit-proposals/{id}/approve`,
     `POST /api/admin/v2/moderation/batch`) and status-preserving content edits
     (`PATCH /api/admin/markers/{id}/content`) fail closed (`404`) if routed to a
     draining `0013` instance instead of invoking `0013`'s unchecked or
     auto-approving handlers; wait until all `0013` instances are drained before
     relying on new admin writes.
2. Drain and stop the last 0013 instance.
3. Remove `RESUMABLE_UPLOAD_CHUNKS_ENABLED=false` (or set it to `true`) and recreate
   the app container to switch new uploads onto `marker_image_upload_chunks`.

An application rollback must preserve new user writes. Do not blindly restore the
old source database after public cutover, drop volumes, or lower ID sequences.

## Domain, filing and TLS

The apex and `www` DNS records resolve to Shanghai. Both public websites display
`辽ICP备2026022983号-1` and `辽公网安备21030202000333号`, with the official public-security
icon and links to the corresponding government portals. On the map, these links
precede Leaflet in the existing attribution control. They wrap on narrow screens
and move with the mobile sheet; no separate fixed-height filing bar is reserved.
Administration retains the same links in a normal footer.

Caddy manages certificates for both `.cn` hostnames through ACME and renews them
automatically. Keep DNS pointed at Shanghai, public TCP 80/443 reachable, and
`/opt/lycoris/data/caddy` writable and persistent. Back up that directory and
`/opt/lycoris/data/caddy-config` privately: they contain certificate private keys
and ACME account material. Do not add manual `tls <cert> <key>` directives to the
normal release configuration, as those disable automatic certificate management.

For a first transition from a still-valid manual certificate, temporarily add the
global `auto_https ignore_loaded_certs` option while retaining the manual `tls`
directives. Validate and gracefully reload Caddy, wait for both certificates to
be issued into persistent storage, then remove the temporary option and manual
directives. Validate and reload again; verify both live hostnames with normal TLS
verification and `/health/ready`. Keep the old certificate and gateway config as
private rollback material. When updating an individually bind-mounted config,
preserve its inode or recreate the container so it reads the new file.

Only TCP 80/443 are public Web ports. Caddy accepts a forwarded client address
only from a Cloudflare address that also presents `X-Lycoris-Edge-Secret`. Any
Cloudflare customer's Worker can connect from those ranges, so the range check
alone is not sufficient. Other requests use the TCP peer address. Set
`LYCORIS_EDGE_SECRET` in `/opt/lycoris/private/deploy.env` (at least 32 random
characters, for example `openssl rand -hex 32`) to the same value as the API
Worker's `EDGE_SECRET`. Compose refuses to start Caddy without it. Configure the
Worker secret first, then recreate Caddy.
The OSM route remains a bounded, cached tile relay through the existing Worker.
Tencent and Tianditu browser keys remain deployment inputs. Mainland media is
served by Rust's authorized upload routes; `.com` retains its existing authorized
R2 delivery cache.

## Edge compression, Geo-IP routing, and Tencent Cloud CDN

- **Compression**: Caddy owns `zstd` and `gzip` encoding at the TLS edge using a strict allowlist (static frontend assets plus public read-only `/api/markers/{public,viewport,nearby,search}`). Authenticated/private/admin routes and binary uploads stay uncompressed. Keep `gzip off;` in `nginx.conf` so Caddy can negotiate `zstd` for modern browsers.
- **Geo-IP routing (`.cn` ↔ `.com`)**: `nginx.conf` includes `geo-cn.conf` (generated from official APNIC delegated stats via `python3 backend/deploy/shanghai/update-cn-cidrs.py`). Always commit `geo-cn.conf` alongside `compose.yml` and validate with `nginx -t` inside the web container before reloading. Refresh `geo-cn.conf` quarterly.
- **Tencent Cloud CDN (Mainland China acceleration for `lycoris-map.cn`)**:
  - **DNSPod split-line routing**: `@` `默认` → `CNAME lycoris-map.cn.cdn.dnsv1.com` (Mainland China CDN traffic pack); `@` `境外` → `A 111.229.9.16` (keeps Cloudflare `lycoris-api-shanghai` Worker, Let's Encrypt ACME HTTP-01 renewal, and overseas browsers direct to Shanghai without spending Mainland CDN traffic).
  - **Origin pull & anti-spoofing**: Configure CDN origin as `111.229.9.16` over **HTTPS** with origin Host and origin SNI set to `lycoris-map.cn`. Add two `Set` origin-pull headers: `X-Lycoris-CDN-Secret` (matching `LYCORIS_CDN_SECRET` in `/opt/lycoris/private/deploy.env`, >= 32 random chars) and `X-Lycoris-Client-IP: $client_ip`. Caddy strips these headers before proxying upstream and only trusts the forwarded client IP when the exact shared secret matches.
  - **Safe cache policy**: Default `全部文件` → **不缓存** so HTML, `/api/*`, `/uploads/*`, `/tiles/osm/*`, `/admin`, `302` geo-redirects, and `Set-Cookie` responses are never cached across visitors. Cache only `/assets` (`遵循源站`, `public, max-age=31536000, immutable`) and the 9 explicit root static icon/manifest/boot files (`遵循源站`, `public, max-age=86400`, query strings preserved in cache key). Keep `用量封顶配置` enabled to cap unexpected burst traffic.

[Official filing-link guidance](https://cloud.tencent.com/document/product/243/61412).
