// Server-side Pages entry point. Never bundle this file into the browser app.
const BACKEND_ORIGIN = 'https://api.lycoris-map.com'
const MEDIA_PATH = /^\/uploads\/(avatars|markers)\/[A-Za-z0-9_.-]+\.(?:jpe?g|png|webp|gif)$/i
const MEDIA_KEY = /^media\/v1\/([a-f0-9]{64})\.(jpg|png|webp|gif)$/
const MAX_IMAGE_BYTES = 16 * 1024 * 1024
const OSM_TILE = /^\/tiles\/osm\/(0|[1-9]\d?)\/(0|[1-9]\d*)\/(0|[1-9]\d*)\.png$/
const APPLE_APP_ID = /^[A-Z0-9]{10}\.[A-Za-z0-9.-]+$/
const ANDROID_PACKAGE_NAME = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/
const ANDROID_SHA256_FINGERPRINT = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/i
const ALLOWED_TILE_HOSTS = new Set([
    'lycoris-map.com',
    'www.lycoris-map.com',
    'lycoris-map.cn',
    'www.lycoris-map.cn',
    'localhost',
    '127.0.0.1',
])
const GLOBAL_CANONICAL_HOSTS = new Set(['lycoris-map.com', 'www.lycoris-map.com'])
const CN_SITE_ORIGIN = 'https://lycoris-map.cn'
const GEO_STAY_COOKIE = 'lycoris_region_stay'
const GEO_STAY_MAX_AGE = 2592000 // 30 days
const GEO_LOOP_GUARD_MAX_AGE = 86400 // 24 hours
const GEO_CRAWLER_UA =
    /bot|crawl|spider|slurp|facebookexternalhit|whatsapp|discordbot|slackbot|telegrambot|applebot|bingpreview|google-inspectiontool|lighthouse|headlesschrome/i
const STATIC_FILE_EXT = /\.[A-Za-z0-9]{1,8}$/
// Pages `_headers` is bypassed for requests handled by `_worker.js`; keep parity here.
const PAGE_SECURITY_HEADERS = [
    ['Strict-Transport-Security', 'max-age=31536000; includeSubDomains'],
    ['X-Content-Type-Options', 'nosniff'],
    ['X-Frame-Options', 'DENY'],
    ['Referrer-Policy', 'strict-origin-when-cross-origin'],
    ['Permissions-Policy', 'geolocation=(self), microphone=(self), camera=(), payment=(), usb=()'],
    ['Content-Security-Policy', "frame-ancestors 'none'"],
]

function getQueryParamCI(searchParams, targetName) {
    const lower = targetName.toLowerCase()
    for (const [key, value] of searchParams.entries()) {
        if (key.toLowerCase() === lower) return value
    }
    return null
}

function deleteQueryParamCI(searchParams, targetName) {
    const lower = targetName.toLowerCase()
    const keys = []
    for (const key of searchParams.keys()) {
        if (key.toLowerCase() === lower) keys.push(key)
    }
    for (const key of keys) searchParams.delete(key)
}

function withPageSecurityHeaders(response, extraSetCookie) {
    const updated = new Response(response.body, response)
    for (const [name, value] of PAGE_SECURITY_HEADERS) {
        if (!updated.headers.has(name)) updated.headers.set(name, value)
    }
    if (extraSetCookie) {
        updated.headers.append('Set-Cookie', extraSetCookie)
        updated.headers.set('Cache-Control', 'private, no-store')
    }
    return updated
}

function getCookieValue(cookieHeader, name) {
    if (!cookieHeader) return null
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=')
        if (idx === -1) continue
        if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim()
    }
    return null
}

function buildCookie(name, value, maxAge) {
    return `${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; SameSite=Lax`
}

function isGeoRedirectCandidatePath(pathname) {
    if (pathname === '/admin' || pathname.startsWith('/admin/')) return false
    if (pathname === '/assets' || pathname.startsWith('/assets/')) return false
    if (pathname.startsWith('/.well-known')) return false
    if (STATIC_FILE_EXT.test(pathname)) return false
    return true
}

function isHtmlBrowserNavigation(request) {
    if (request.method !== 'GET') return false
    const accept = request.headers.get('Accept') || ''
    if (!accept.toLowerCase().includes('text/html')) return false
    const mode = request.headers.get('Sec-Fetch-Mode')?.toLowerCase()
    if (mode && mode !== 'navigate') return false
    const dest = request.headers.get('Sec-Fetch-Dest')?.toLowerCase()
    if (dest && dest !== 'document') return false
    const ua = request.headers.get('User-Agent') || ''
    if (GEO_CRAWLER_UA.test(ua)) return false
    return true
}

/**
 * Evaluate mainland-China geo-routing for `.com` HTML page navigations.
 * Returns either a 302 redirect Response or `{ stayCookie }` to attach to the Pages response.
 */
function evaluateComGeoRouting(request, incoming) {
    if (!GLOBAL_CANONICAL_HOSTS.has(incoming.hostname.toLowerCase())) return null
    if (!isGeoRedirectCandidatePath(incoming.pathname)) return null
    if (!isHtmlBrowserNavigation(request)) return null

    const stayParam = getQueryParamCI(incoming.searchParams, 'stay')
    const geoParam = getQueryParamCI(incoming.searchParams, 'lycoris_geo')
    const cookieHeader = request.headers.get('Cookie') || ''

    // Explicit opt-out or already redirected once from `.cn` (loop guard).
    if (stayParam === '1') {
        return { setCookie: buildCookie(GEO_STAY_COOKIE, '1', GEO_STAY_MAX_AGE) }
    }
    if (geoParam === '1') {
        return { setCookie: buildCookie(GEO_STAY_COOKIE, '1', GEO_LOOP_GUARD_MAX_AGE) }
    }

    // Never redirect an authenticated `.com` session or someone who already opted to stay.
    if (getCookieValue(cookieHeader, 'LYCORIS_SESSION')) return null
    const hasStayCookie = getCookieValue(cookieHeader, GEO_STAY_COOKIE) === '1'
    if (hasStayCookie && stayParam !== '0') return null

    const country = request.cf?.country?.toUpperCase()
    if (country !== 'CN') {
        if (stayParam === '0' && hasStayCookie) {
            return { setCookie: buildCookie(GEO_STAY_COOKIE, '', 0) }
        }
        return null
    }

    // Assign pathname onto a fixed-origin URL so protocol-relative paths like `//evil.com`
    // can never turn into an open redirect.
    const target = new URL(CN_SITE_ORIGIN)
    target.pathname = incoming.pathname
    if (target.origin !== CN_SITE_ORIGIN) return null
    const nextParams = new URLSearchParams(incoming.search)
    deleteQueryParamCI(nextParams, 'stay')
    deleteQueryParamCI(nextParams, 'lycoris_geo')
    nextParams.set('lycoris_geo', '1')
    target.search = nextParams.toString()

    const headers = new Headers({
        Location: target.toString(),
        'Cache-Control': 'private, no-store',
        Vary: 'Accept, Cookie, User-Agent',
        'X-Content-Type-Options': 'nosniff',
        'X-Lycoris-Geo-Redirect': 'com-to-cn',
    })
    if (stayParam === '0' && hasStayCookie) {
        headers.append('Set-Cookie', buildCookie(GEO_STAY_COOKIE, '', 0))
    }
    return { redirect: new Response(null, { status: 302, headers }) }
}

function isAllowedTileCaller(request, incoming) {
    const fetchSite = request.headers.get('Sec-Fetch-Site')?.toLowerCase()
    if (fetchSite === 'cross-site') return false
    const referer = request.headers.get('Referer')
    if (referer) {
        try {
            const host = new URL(referer).hostname.toLowerCase()
            if (host !== incoming.hostname.toLowerCase() && !ALLOWED_TILE_HOSTS.has(host))
                return false
        } catch {
            return false
        }
    }
    return true
}

async function osmTile(request) {
    const url = new URL(request.url)
    const match = url.pathname.match(OSM_TILE)
    const [z, x, y] = match ? match.slice(1).map(Number) : []
    const fail = (status) =>
        new Response(null, {
            status,
            headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
        })
    if (!match || z > 19 || x >= 2 ** z || y >= 2 ** z || url.search) return fail(404)
    if (!['GET', 'HEAD'].includes(request.method)) {
        const response = fail(405)
        response.headers.set('Allow', 'GET, HEAD')
        return response
    }
    if (!isAllowedTileCaller(request, url)) return fail(403)
    // Fixed provider/path only: never forward cookies, credentials or arbitrary URLs.
    // OSM requires stable application identification and a Referer. Send only the
    // site origin: the page URL carries marker IDs, coordinates and shared titles.
    const headers = new Headers({
        'User-Agent': 'LycorisMaps/1.0 (+https://lycoris-map.com)',
        Accept: 'image/png',
        Referer: 'https://lycoris-map.com/',
    })
    for (const name of ['If-None-Match', 'If-Modified-Since']) {
        const value = request.headers.get(name)
        if (value) headers.set(name, value)
    }
    try {
        const upstream = await fetch(
            new Request(`https://tile.openstreetmap.org/${z}/${x}/${y}.png`, {
                method: request.method,
                headers,
                signal: AbortSignal.timeout(15000),
            }),
            {
                redirect: 'manual',
                // Cloudflare's fetch cache honors the provider's freshness/validators.
                // Do not override its TTL or forward browser reload/cache-bypass headers.
                cf: { cacheEverything: true },
            },
        )
        if (
            upstream.status !== 304 &&
            (upstream.status !== 200 ||
                upstream.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !==
                    'image/png' ||
                upstream.headers.has('x-blocked'))
        ) {
            await upstream.body?.cancel()
            return fail(upstream.status === 404 ? 404 : 502)
        }
        const outgoing = new Headers()
        for (const name of [
            'Content-Type',
            'Content-Length',
            'Cache-Control',
            'Expires',
            'ETag',
            'Last-Modified',
            'Age',
            'Date',
        ]) {
            const value = upstream.headers.get(name)
            if (value) outgoing.set(name, value)
        }
        outgoing.set('X-Content-Type-Options', 'nosniff')
        outgoing.set('X-Lycoris-Tile-Source', 'osm-worker')
        outgoing.set('X-Lycoris-Tile-Cache', upstream.headers.get('CF-Cache-Status') ?? 'UNKNOWN')
        return new Response(upstream.body, { status: upstream.status, headers: outgoing })
    } catch {
        return fail(502)
    }
}

function backendRequest(request, method = request.method) {
    const incoming = new URL(request.url)
    const upstream = new URL(BACKEND_ORIGIN)
    upstream.pathname = incoming.pathname
    upstream.search = incoming.search
    const forwarded = new Request(upstream, request)
    forwarded.headers.set('X-Forwarded-Host', incoming.host)
    forwarded.headers.set('X-Forwarded-Proto', 'https')
    // A same-zone subrequest derives CF-Connecting-IP from X-Real-IP. Pin both to the
    // visitor seen by Cloudflare so callers cannot choose their rate-limit identity.
    const client = request.headers.get('CF-Connecting-IP') || ''
    forwarded.headers.delete('Forwarded')
    if (client) {
        forwarded.headers.set('X-Real-IP', client)
        forwarded.headers.set('X-Forwarded-For', client)
    } else {
        forwarded.headers.delete('X-Real-IP')
        forwarded.headers.delete('X-Forwarded-For')
    }
    return method === request.method ? forwarded : new Request(forwarded, { method, body: null })
}

const originOptions = { redirect: 'manual', cf: { cacheTtl: 0, cacheEverything: false } }

function privateResponse(response) {
    const result = new Response(response.body, response)
    result.headers.set('Cache-Control', 'private, no-store')
    result.headers.set('X-Content-Type-Options', 'nosniff')
    result.headers.delete('x-lycoris-media-key')
    return result
}

function imageHeaders(metadata, source) {
    const headers = new Headers(metadata.headers)
    for (const name of [
        'x-lycoris-media-key',
        'cf-cache-status',
        'age',
        'content-encoding',
        'transfer-encoding',
    ])
        headers.delete(name)
    headers.set('Cache-Control', 'private, no-store')
    headers.set('X-Content-Type-Options', 'nosniff')
    headers.set('X-Lycoris-Media-Source', source)
    return headers
}

function later(context, operation) {
    const safe = operation.catch(() => {
        /* Cache/storage failure must not break a valid image. */
    })
    if (context?.waitUntil) context.waitUntil(safe)
    return safe
}

async function controlledImage(request, env, context) {
    // Never cache the permission response. Even warm R2/edge hits must recheck
    // current visibility and session; fail closed on logout, revocation or outage.
    const permission = backendRequest(request, 'HEAD')
    for (const header of [
        'If-None-Match',
        'If-Modified-Since',
        'If-Match',
        'If-Unmodified-Since',
        'Range',
        'If-Range',
    ])
        permission.headers.delete(header)
    const metadata = await fetch(permission, originOptions)
    if (metadata.status !== 200) {
        const headers = imageHeaders(metadata, 'denied')
        headers.delete('Content-Length')
        return new Response(null, {
            status: metadata.status === 304 ? 503 : metadata.status,
            headers,
        })
    }
    const key = metadata.headers.get('x-lycoris-media-key') ?? ''
    const match = key.match(MEDIA_KEY)
    const etag = metadata.headers.get('ETag')
    const length = Number(metadata.headers.get('Content-Length'))
    const mime = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }
    if (
        !match ||
        etag !== `"${match[1]}"` ||
        metadata.headers.get('Content-Type') !== mime[match[2]] ||
        !Number.isSafeInteger(length) ||
        length <= 0 ||
        length > MAX_IMAGE_BYTES
    ) {
        // Safe rollout against an older backend; never infer a storage key from user input.
        return privateResponse(await fetch(backendRequest(request), originOptions))
    }
    const headers = imageHeaders(metadata, 'authorized')
    const ifMatch = request.headers.get('If-Match')
    if (ifMatch && ifMatch !== '*' && !ifMatch.split(',').some((value) => value.trim() === etag)) {
        headers.delete('Content-Length')
        return new Response(null, { status: 412, headers })
    }
    const unchanged = request.headers
        .get('If-None-Match')
        ?.split(',')
        .some((value) => value.trim() === '*' || value.trim().replace(/^W\//, '') === etag)
    if (unchanged) {
        headers.delete('Content-Length')
        return new Response(null, { status: 304, headers })
    }
    if (request.method === 'HEAD') return new Response(null, { headers })

    // Range is optional for these small still images. Return the full representation
    // with 200 consistently, never put a partial response under the complete key.
    const cache = globalThis.caches?.default
    const cacheKey = new Request(new URL(`/__lycoris_media_cache/${key}`, request.url))
    try {
        const hit = await cache?.match(cacheKey)
        if (
            hit &&
            hit.headers.get('ETag') === etag &&
            Number(hit.headers.get('Content-Length')) === length
        ) {
            headers.set('X-Lycoris-Media-Source', 'edge')
            return new Response(hit.body, { headers })
        }
        if (hit) await hit.body?.cancel()
    } catch {
        /* An unavailable edge cache falls through to R2. */
    }

    let response
    let repairR2 = false
    try {
        const object = await env.MEDIA_BUCKET.get(key)
        if (object?.body && object.size === length && object.customMetadata?.sha256 === match[1]) {
            headers.set('X-Lycoris-Media-Source', 'r2')
            response = new Response(object.body, { headers })
        } else if (object) {
            repairR2 = true
            await object.body?.cancel()
        }
    } catch {
        /* Retain origin fallback when R2 is temporarily unavailable. */
    }
    if (!response) {
        const origin = backendRequest(request)
        for (const header of ['If-None-Match', 'If-Modified-Since', 'Range', 'If-Range'])
            origin.headers.delete(header)
        origin.headers.set('If-Match', etag)
        const fetched = await fetch(origin, originOptions)
        if (fetched.status !== 200) return privateResponse(fetched)
        if (
            fetched.headers.get('ETag') !== etag ||
            Number(fetched.headers.get('Content-Length')) !== length ||
            fetched.headers.get('Content-Type') !== mime[match[2]]
        ) {
            await fetched.body?.cancel()
            return new Response(null, {
                status: 503,
                headers: {
                    'Cache-Control': 'private, no-store',
                    'X-Content-Type-Options': 'nosniff',
                },
            })
        }
        // Originals and renditions are copied lazily. SHA-256 verifies the transfer;
        // objects are immutable and private, and no credentials enter the browser.
        const copy = fetched.clone()
        later(
            context,
            env.MEDIA_BUCKET.put(key, copy.body, {
                sha256: match[1],
                httpMetadata: { contentType: mime[match[2]], cacheControl: 'private, no-store' },
                customMetadata: { sha256: match[1] },
                ...(repairR2 ? {} : { onlyIf: { etagDoesNotMatch: '*' } }),
            }),
        )
        headers.set('X-Lycoris-Media-Source', 'origin')
        response = new Response(fetched.body, { headers })
    }
    if (cache) {
        const copy = response.clone()
        // Only the internal content cache is shared. Browser responses stay no-store,
        // and the internal cache path is never served without the permission check.
        const internal = new Response(copy.body, {
            headers: {
                'Content-Type': mime[match[2]],
                'Content-Length': String(length),
                ETag: etag,
                'Cache-Control': 'public, max-age=86400',
            },
        })
        later(context, cache.put(cacheKey, internal))
    }
    return response
}

function parseCsvList(raw) {
    if (typeof raw !== 'string') return []
    return raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
}

function appAssociationResponse(request, pathname, env) {
    if (!['GET', 'HEAD'].includes(request.method)) {
        return new Response(null, {
            status: 405,
            headers: {
                Allow: 'GET, HEAD',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            },
        })
    }
    let payload = null
    if (pathname === '/.well-known/apple-app-site-association') {
        const appIDs = parseCsvList(env?.IOS_APP_IDS).filter((id) => APPLE_APP_ID.test(id))
        if (appIDs.length > 0) {
            payload = {
                applinks: {
                    details: [
                        {
                            appIDs,
                            components: [
                                { '/': '/maps', '?': { markerId: '?*' } },
                                { '/': '/maps/', '?': { markerId: '?*' } },
                            ],
                        },
                    ],
                },
            }
        }
    } else if (pathname === '/.well-known/assetlinks.json') {
        const fingerprints = parseCsvList(env?.ANDROID_SHA256_CERT_FINGERPRINTS)
            .filter((fp) => ANDROID_SHA256_FINGERPRINT.test(fp))
            .map((fp) => fp.toUpperCase())
        const pkg = (env?.ANDROID_PACKAGE_NAME || 'com.lycoris.maps').trim()
        if (fingerprints.length > 0 && ANDROID_PACKAGE_NAME.test(pkg)) {
            payload = [
                {
                    relation: ['delegate_permission/common.handle_all_urls'],
                    target: {
                        namespace: 'android_app',
                        package_name: pkg,
                        sha256_cert_fingerprints: fingerprints,
                    },
                },
            ]
        }
    }
    if (!payload) {
        return new Response(null, {
            status: 404,
            headers: {
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            },
        })
    }
    const body = JSON.stringify(payload)
    const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
    }
    return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers })
}

export default {
    async fetch(request, env, context) {
        const incoming = new URL(request.url)
        if (
            incoming.pathname === '/.well-known/apple-app-site-association' ||
            incoming.pathname === '/.well-known/assetlinks.json'
        ) {
            return appAssociationResponse(request, incoming.pathname, env)
        }
        if (incoming.pathname === '/tiles/osm' || incoming.pathname.startsWith('/tiles/osm/'))
            return osmTile(request)
        if (incoming.pathname.startsWith('/__lycoris_media_cache/'))
            return new Response(null, {
                status: 404,
                headers: { 'X-Content-Type-Options': 'nosniff' },
            })
        const isBackend = ['/api', '/uploads', '/health'].some(
            (prefix) => incoming.pathname === prefix || incoming.pathname.startsWith(`${prefix}/`),
        )
        if (!isBackend) {
            const geo = evaluateComGeoRouting(request, incoming)
            if (geo?.redirect) return geo.redirect
            const assetResponse = await env.ASSETS.fetch(request)
            return withPageSecurityHeaders(assetResponse, geo?.setCookie)
        }

        // Preserve Origin, cookies, methods and streaming bodies. The Rust server
        // validates the real browser Origin; redirects must not forward credentials.
        try {
            if (
                env.MEDIA_BUCKET &&
                ['GET', 'HEAD'].includes(request.method) &&
                MEDIA_PATH.test(incoming.pathname)
            ) {
                return await controlledImage(request, env, context)
            }
            return privateResponse(await fetch(backendRequest(request), originOptions))
        } catch {
            return Response.json(
                { message: 'Service temporarily unavailable' },
                {
                    status: 503,
                    headers: {
                        'Cache-Control': 'private, no-store',
                        'X-Content-Type-Options': 'nosniff',
                    },
                },
            )
        }
    },
}
