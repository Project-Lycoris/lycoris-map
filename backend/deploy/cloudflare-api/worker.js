// Preserve the API address used by the Web edge and installed native apps.
// Shanghai is the only database/write authority; never cache account responses.
const ORIGIN = 'https://lycoris-map.cn'
// Shanghai trusts X-Forwarded-For only with this secret. Cloudflare's egress
// addresses are shared by every Worker, so the address alone proves nothing.
const EDGE_SECRET_HEADER = 'X-Lycoris-Edge-Secret'
const PUBLIC_VIEWPORT_CACHE_CONTROL = 'public, max-age=30, s-maxage=30, stale-while-revalidate=300'

function isCacheablePublicViewport(request, incoming) {
    // Only edge-cache when explicit `lang` is in the query string, since Cloudflare's
    // default cache key ignores Accept-Language / X-App-Language headers.
    const lang = incoming.searchParams.get('lang')
    return (
        request.method === 'GET' &&
        incoming.pathname === '/api/markers/viewport' &&
        (lang === 'zh' || lang === 'en')
    )
}

function unavailable() {
    return new Response('Service temporarily unavailable', {
        status: 502,
        headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
    })
}

export default {
    async fetch(request, env = {}) {
        const incoming = new URL(request.url)
        if (!/^\/(api|uploads|health)(\/|$)/.test(incoming.pathname)) {
            return new Response(null, { status: 404 })
        }
        // Without the secret every user would share one rate-limit identity: fail closed.
        const secret = typeof env.EDGE_SECRET === 'string' ? env.EDGE_SECRET : ''
        if (secret.length < 32) return unavailable()
        const target = new URL(ORIGIN)
        target.pathname = incoming.pathname
        target.search = incoming.search
        const cacheableViewport = isCacheablePublicViewport(request, incoming)
        const forwarded = new Request(target, request)
        forwarded.headers.delete('Host')
        forwarded.headers.delete('Forwarded')
        if (cacheableViewport) {
            // Public viewport is strictly anonymous; strip credentials before edge caching.
            forwarded.headers.delete('Cookie')
            forwarded.headers.delete('Authorization')
        }
        forwarded.headers.set('X-Forwarded-Host', incoming.host)
        forwarded.headers.set('X-Forwarded-Proto', 'https')
        // Replace, rather than append to, a client-supplied address chain.
        forwarded.headers.set('X-Forwarded-For', request.headers.get('CF-Connecting-IP') || '')
        forwarded.headers.set(EDGE_SECRET_HEADER, secret)
        try {
            const response = await fetch(forwarded, {
                redirect: 'manual',
                signal: AbortSignal.timeout(60000),
                cf: cacheableViewport
                    ? { cacheTtlByStatus: { '200-299': 30, '400-599': 0 }, cacheEverything: true }
                    : { cacheTtl: 0, cacheEverything: false },
            })
            const outgoing = new Response(response.body, response)
            const allowPublicCache =
                cacheableViewport && response.status === 200 && !response.headers.has('Set-Cookie')
            outgoing.headers.set(
                'Cache-Control',
                allowPublicCache ? PUBLIC_VIEWPORT_CACHE_CONTROL : 'private, no-store',
            )
            if (allowPublicCache && !outgoing.headers.has('Vary')) {
                outgoing.headers.set('Vary', 'Accept-Language, X-App-Language')
            }
            outgoing.headers.set('X-Lycoris-Gateway', 'shanghai-edge')
            return outgoing
        } catch {
            return unavailable()
        }
    },
}
