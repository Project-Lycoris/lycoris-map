import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker from './worker.js'

const env = { EDGE_SECRET: 'synthetic-edge-secret-0123456789abcdef' }

test('forwards writes and credentials only to Shanghai without caching or following redirects', async () => {
    const original = globalThis.fetch
    globalThis.fetch = async (request, options) => {
        assert.equal(request.url, 'https://lycoris-map.cn/api/markers?lang=zh')
        assert.equal(request.method, 'POST')
        assert.equal(await request.text(), '{"test":true}')
        assert.equal(request.headers.get('Origin'), 'https://lycoris-map.com')
        assert.equal(request.headers.get('Authorization'), 'Bearer synthetic')
        assert.equal(request.headers.get('Cookie'), 'LYCORIS_SESSION=synthetic')
        assert.equal(request.headers.get('X-Forwarded-For'), '203.0.113.9')
        assert.equal(request.headers.get('X-Lycoris-Edge-Secret'), env.EDGE_SECRET)
        assert.equal(request.headers.get('Forwarded'), null)
        assert.equal(options.redirect, 'manual')
        assert.equal(options.cf.cacheTtl, 0)
        return new Response('ok', { headers: { 'Set-Cookie': 'LYCORIS_SESSION=new; Secure; HttpOnly' } })
    }
    try {
        const response = await worker.fetch(new Request('https://api.lycoris-map.com/api/markers?lang=zh', {
            method: 'POST', body: '{"test":true}', headers: {
                Origin: 'https://lycoris-map.com', Authorization: 'Bearer synthetic',
                Cookie: 'LYCORIS_SESSION=synthetic', 'CF-Connecting-IP': '203.0.113.9',
                'X-Forwarded-For': 'spoofed', Forwarded: 'for=spoofed',
                'X-Lycoris-Edge-Secret': 'caller-chosen',
            },
        }), env)
        assert.equal(response.headers.get('Cache-Control'), 'private, no-store')
        assert.equal(response.headers.get('Set-Cookie'), 'LYCORIS_SESSION=new; Secure; HttpOnly')
    } finally { globalThis.fetch = original }
})

test('retains authorization metadata required by the existing private R2 delivery path', async () => {
    const original = globalThis.fetch
    globalThis.fetch = async (request) => {
        assert.equal(request.method, 'HEAD')
        return new Response(null, { headers: { 'X-Lycoris-Media-Key': 'media/v1/synthetic.jpg' } })
    }
    try {
        const response = await worker.fetch(new Request('https://api.lycoris-map.com/uploads/markers/photo.jpg', { method: 'HEAD' }), env)
        assert.equal(response.headers.get('X-Lycoris-Media-Key'), 'media/v1/synthetic.jpg')
    } finally { globalThis.fetch = original }
})

test('fails closed for non-API paths and an unavailable Shanghai origin', async () => {
    const original = globalThis.fetch
    globalThis.fetch = async () => { throw new Error('offline') }
    try {
        assert.equal((await worker.fetch(new Request('https://api.lycoris-map.com/'), env)).status, 404)
        assert.equal((await worker.fetch(new Request('https://api.lycoris-map.com/api/users/me'), env)).status, 502)
    } finally { globalThis.fetch = original }
})

test('refuses to forward without a configured edge secret', async () => {
    const original = globalThis.fetch
    globalThis.fetch = async () => { throw new Error('must not reach Shanghai') }
    try {
        for (const missing of [undefined, {}, { EDGE_SECRET: '' }, { EDGE_SECRET: 'short' }]) {
            const response = await worker.fetch(new Request('https://api.lycoris-map.com/api/login', { method: 'POST' }), missing)
            assert.equal(response.status, 502)
        }
    } finally { globalThis.fetch = original }
})

test('caches anonymous GET /api/markers/viewport briefly at the edge while stripping credentials', async () => {
    const original = globalThis.fetch
    globalThis.fetch = async (request, options) => {
        assert.equal(request.url, 'https://lycoris-map.cn/api/markers/viewport?minLat=-90&maxLat=90&minLng=-180&maxLng=180&lang=zh')
        assert.equal(request.method, 'GET')
        assert.equal(request.headers.get('Cookie'), null)
        assert.equal(request.headers.get('Authorization'), null)
        assert.equal(options.cf.cacheEverything, true)
        assert.deepEqual(options.cf.cacheTtlByStatus, { '200-299': 30, '400-599': 0 })
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    try {
        const response = await worker.fetch(new Request(
            'https://api.lycoris-map.com/api/markers/viewport?minLat=-90&maxLat=90&minLng=-180&maxLng=180&lang=zh',
            { headers: { Cookie: 'LYCORIS_SESSION=secret', Authorization: 'Bearer secret' } },
        ), env)
        assert.equal(response.status, 200)
        assert.equal(response.headers.get('Cache-Control'), 'public, max-age=30, s-maxage=30, stale-while-revalidate=300')
        assert.equal(response.headers.get('Vary'), 'Accept-Language, X-App-Language')
    } finally { globalThis.fetch = original }
})

test('fails closed to private no-store when viewport omits lang or returns an error or Set-Cookie', async () => {
    const original = globalThis.fetch
    try {
        globalThis.fetch = async (_request, options) => {
            assert.equal(options.cf.cacheEverything, false)
            return new Response('[]', { status: 200 })
        }
        const noLangRes = await worker.fetch(
            new Request('https://api.lycoris-map.com/api/markers/viewport?minLat=0&maxLat=1&minLng=0&maxLng=1'),
            env,
        )
        assert.equal(noLangRes.headers.get('Cache-Control'), 'private, no-store')

        globalThis.fetch = async () => new Response('err', { status: 500 })
        const errorRes = await worker.fetch(
            new Request('https://api.lycoris-map.com/api/markers/viewport?minLat=0&maxLat=1&minLng=0&maxLng=1&lang=zh'),
            env,
        )
        assert.equal(errorRes.headers.get('Cache-Control'), 'private, no-store')

        globalThis.fetch = async () => new Response('[]', {
            status: 200,
            headers: { 'Set-Cookie': 'LYCORIS_SESSION=unexpected' },
        })
        const cookieRes = await worker.fetch(
            new Request('https://api.lycoris-map.com/api/markers/viewport?minLat=0&maxLat=1&minLng=0&maxLng=1&lang=zh'),
            env,
        )
        assert.equal(cookieRes.headers.get('Cache-Control'), 'private, no-store')
    } finally { globalThis.fetch = original }
})
