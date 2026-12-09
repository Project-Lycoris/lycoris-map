import { request } from '@/shared/api/transport'
import { ApiError } from '@/shared/api/ApiError'
import * as api from './api'
import { deniedAccess } from './useAdminAccess'
afterEach(() => vi.unstubAllGlobals())
const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
it('accepts nullable historical usernames/emails, retaining the real pagination', async () => {
    const fetcher = vi.fn().mockResolvedValue(
        json({
            page: 2,
            size: 10,
            totalPages: 3,
            totalElements: 21,
            items: [
                {
                    id: 1,
                    publicId: 'historical',
                    username: null,
                    email: null,
                    nickname: null,
                    avatarUrl: null,
                    pronouns: null,
                    signature: null,
                    role: 'USER',
                    deleted: true,
                    deletedAt: '2026-01-01T00:00:00Z',
                },
            ],
        }),
    )
    vi.stubGlobal('fetch', fetcher)
    const page = await api.readUsers(2, 'history', new AbortController().signal)
    expect(page.items[0]?.username).toBeNull()
    expect(fetcher).toHaveBeenCalledWith(
        '/api/admin/users?page=2&size=10&q=history',
        expect.objectContaining({ cache: 'no-store', credentials: 'include' }),
    )
})
it('classifies only the exact backend role denial shape, preserving other 403 meanings', async () => {
    for (const [response, kind] of [
        [
            json(
                {
                    timestamp: '2026-01-01T00:00:00Z',
                    status: 403,
                    error: 'Forbidden',
                    path: '/api/admin/users',
                },
                403,
            ),
            'denied',
        ],
        [new Response('需要二级密码', { status: 403 }), 'unavailable'],
        [new Response('二级密码已过期，请重新验证', { status: 403 }), 'unavailable'],
        [json({ status: 403, error: 'Forbidden' }, 403), 'unavailable'],
    ] as const) {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
        const error = await request('/api/admin/users').catch((error) => error)
        expect(error).toBeInstanceOf(ApiError)
        expect(deniedAccess(error)).toBe(kind)
    }
})
it('uses the exact moderation and user action endpoints without inventing password payloads', async () => {
    const fetcher = vi.fn().mockImplementation(async () => json({ message: 'ok' }))
    vi.stubGlobal('fetch', fetcher)
    const signal = new AbortController().signal
    await api.moderate('edits', 7, 'reject', 'en', signal)
    await api.moderate('images', 8, 'approve', 'zh', signal)
    await api.changeUser(9, 'reset-password', signal)
    await api.changeUser(9, 'disable', signal)
    await api.changeUser(9, 'restore', signal)
    await api.deactivateMarker(10, signal)
    await api.restoreMarker(10, signal)
    expect(fetcher.mock.calls.map((call) => [call[0], call[1].method, call[1].body])).toEqual([
        ['/api/admin/markers/edit-proposals/7/reject?lang=en', 'POST', undefined],
        ['/api/admin/markers/image-proposals/8/approve?lang=zh', 'POST', undefined],
        ['/api/admin/users/9/reset-password', 'POST', undefined],
        ['/api/admin/users/9', 'DELETE', undefined],
        ['/api/admin/users/9/restore', 'POST', undefined],
        ['/api/admin/markers/10', 'DELETE', undefined],
        ['/api/admin/markers/10/restore', 'POST', undefined],
    ])
    await expect(api.changeUser(Number.MAX_SAFE_INTEGER + 1, 'disable', signal)).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(7)
})

it('reads pending submissions with submitter statistics', async () => {
    const fetcher = vi.fn().mockResolvedValue(
        json([
            {
                id: 1,
                version: 1,
                lat: 31.2,
                lng: 121.4,
                category: 'accessible_toilet',
                categories: ['accessible_toilet'],
                title: 'Pending',
                description: null,
                sourceLanguage: 'zh',
                contentLanguage: 'zh',
                isPublic: true,
                username: 'alice',
                userPublicId: null,
                clientRequestId: null,
                isActive: true,
                openTimeStart: '08:00',
                openTimeEnd: '22:00',
                reviewStatus: 'PENDING',
                lastEditedBy: null,
                lastEditedByPublicId: null,
                lastEditedByOwner: false,
                markImage: null,
                createdAt: '2026-10-18T06:50:15Z',
                updatedAt: '2026-10-18T06:50:15Z',
                proposerSubmissionStats: { approved: 3, rejected: 1, pending: 2 },
            },
        ]),
    )
    vi.stubGlobal('fetch', fetcher)
    const markers = await api.readPendingMarkers(new AbortController().signal)
    expect(markers[0]!.proposerSubmissionStats).toEqual({
        approved: 3,
        rejected: 1,
        pending: 2,
    })
    expect(fetcher).toHaveBeenCalledWith(
        '/api/admin/markers/pending?lang=zh',
        expect.objectContaining({ credentials: 'include', cache: 'no-store' }),
    )
})

it('sends reason, changes, and expectedVersion bodies only when supplied', async () => {
    const fetcher = vi.fn().mockImplementation(async () => json({ results: [] }))
    vi.stubGlobal('fetch', fetcher)
    const signal = new AbortController().signal
    await api.moderate('markers', 1, 'approve', 'zh', signal, {
        expectedVersion: 4,
        changes: {
            title: 'Corrected',
            category: 'accessible_toilet',
            categories: ['accessible_toilet'],
            description: '',
            language: 'zh',
            isPublic: true,
            openTimeStart: '08:00',
            openTimeEnd: '22:00',
        },
    })
    await api.moderate('edits', 2, 'reject', 'zh', signal, {
        reason: 'duplicate',
        expectedVersion: 9,
    })
    await api.moderate('images', 3, 'approve', 'zh', signal)
    await api.batchModerate(
        [
            { kind: 'marker', id: 1, decision: 'approve', expectedVersion: 4 },
            { kind: 'edit', id: 2, decision: 'reject', reason: 'duplicate' },
        ],
        signal,
    )
    expect(fetcher.mock.calls.map(([url, init]) => [url, (init as RequestInit).body])).toEqual([
        [
            '/api/admin/v2/markers/1/approve?lang=zh',
            expect.stringMatching(/"changes".*"expectedVersion":4/),
        ],
        ['/api/admin/markers/edit-proposals/2/reject?lang=zh', '{"reason":"duplicate"}'],
        ['/api/admin/markers/image-proposals/3/approve?lang=zh', undefined],
        [
            '/api/admin/v2/moderation/batch',
            '{"items":[{"kind":"marker","id":1,"decision":"approve","expectedVersion":4},{"kind":"edit","id":2,"decision":"reject","reason":"duplicate"}]}',
        ],
    ])
})

it('parses repaired legacy edit proposals with imported markerId 0 and unknown secondary categories without breaking the queue', async () => {
    const fetcher = vi.fn().mockResolvedValue(
        json([
            {
                id: 0,
                markerId: 0,
                markerTitle: 'Imported zero-id legacy place',
                lat: 31.23185,
                lng: 121.47185,
                category: 'baby_room',
                categories: ['baby_room', 'x'.repeat(65)],
                openingHoursNote: null,
                venueType: null,
                title: '0013零下界65字符提案',
                description: null,
                language: 'zh',
                isPublic: true,
                isActive: true,
                openTimeStart: null,
                openTimeEnd: null,
                proposerUsername: 'legacy-u',
                proposerPublicId: 'u-legacy',
                proposerIsOwner: true,
                status: 'PENDING',
                baseMarkerVersion: 1,
                currentMarkerVersion: 1,
                baseContentCurrent: true,
                createdAt: '2026-10-18T06:50:15Z',
                proposerSubmissionStats: { approved: 0, rejected: 0, pending: 1 },
            },
        ]),
    )
    vi.stubGlobal('fetch', fetcher)
    const edits = await api.readEdits(new AbortController().signal)
    expect(edits).toHaveLength(1)
    expect(edits[0]!.id).toBe(0)
    expect(edits[0]!.markerId).toBe(0)
    expect(edits[0]!.category).toBe('baby_room')
    expect(edits[0]!.categories).toEqual(['baby_room', 'self_definition'])
})

it('sends status-preserving admin edits to the dedicated /content endpoint so 0013 fails closed', async () => {
    const fetcher = vi.fn().mockResolvedValue(
        json({
            id: 7,
            version: 2,
            lat: 31.2,
            lng: 121.4,
            category: 'accessible_toilet',
            categories: ['accessible_toilet'],
            title: 'Fixed rejected place',
            description: null,
            sourceLanguage: 'zh',
            contentLanguage: 'zh',
            isPublic: true,
            username: 'alice',
            userPublicId: null,
            clientRequestId: null,
            isActive: true,
            openTimeStart: '08:00',
            openTimeEnd: '22:00',
            reviewStatus: 'REJECTED',
            lastEditedBy: 'admin',
            lastEditedByPublicId: 'A',
            lastEditedByOwner: false,
            markImage: null,
            createdAt: '2026-10-18T06:50:15Z',
            updatedAt: '2026-10-18T06:55:15Z',
        }),
    )
    vi.stubGlobal('fetch', fetcher)
    const updated = await api.editMarker(
        7,
        {
            title: 'Fixed rejected place',
            category: 'accessible_toilet',
            categories: ['accessible_toilet'],
            openingHoursNote: '',
            venueType: null,
            description: '',
            isPublic: true,
            openTimeStart: '08:00',
            openTimeEnd: '22:00',
            language: 'zh',
        },
        new AbortController().signal,
        { expectedVersion: 1 },
    )
    expect(updated.reviewStatus).toBe('REJECTED')
    expect(fetcher).toHaveBeenCalledWith(
        '/api/admin/markers/7/content?lang=zh',
        expect.objectContaining({
            method: 'PATCH',
            body: expect.stringContaining('"expectedVersion":1'),
        }),
    )
})

it('falls back from v2 moderation endpoints to legacy v1 endpoints when backend returns 404', async () => {
    const fetcher = vi.fn().mockImplementation(async (url: string) => {
        if (url.startsWith('/api/admin/v2/')) {
            return new Response('', { status: 404 })
        }
        return json({ results: [{ kind: 'marker', id: 1, ok: true }] })
    })
    vi.stubGlobal('fetch', fetcher)
    const signal = new AbortController().signal
    await api.moderate('markers', 1, 'approve', 'zh', signal, { expectedVersion: 4 })
    const batch = await api.batchModerate(
        [{ kind: 'marker', id: 1, decision: 'approve', expectedVersion: 4 }],
        signal,
    )
    expect(batch.results).toEqual([{ kind: 'marker', id: 1, ok: true }])
    expect(fetcher.mock.calls.map(([url, init]) => [url, (init as RequestInit).body])).toEqual([
        ['/api/admin/v2/markers/1/approve?lang=zh', '{"expectedVersion":4}'],
        ['/api/admin/markers/1/approve?lang=zh', undefined],
        [
            '/api/admin/v2/moderation/batch',
            '{"items":[{"kind":"marker","id":1,"decision":"approve","expectedVersion":4}]}',
        ],
        [
            '/api/admin/moderation/batch',
            '{"items":[{"kind":"marker","id":1,"decision":"approve"}]}',
        ],
    ])
})

it('parses admin analytics stats and passes the clamped day window', async () => {
    const fetcher = vi.fn().mockResolvedValue(
        json({
            days: 30,
            summary: {
                totalMarkers: 120,
                approvedMarkers: 98,
                pendingMarkers: 5,
                rejectedMarkers: 12,
                deactivatedMarkers: 5,
                pendingEdits: 2,
                pendingImages: 1,
                totalPending: 8,
                totalUsers: 45,
                activeUsers: 42,
                todayViews: 310,
                last7DaysViews: 1940,
                last30DaysViews: 7820,
            },
            categoryBreakdown: [{ category: 'accessible_toilet', count: 60 }],
            dailyTraffic: [
                {
                    date: '2026-12-09',
                    mapViews: 200,
                    placeViews: 60,
                    searches: 30,
                    nearbyQueries: 20,
                    submissions: 4,
                    total: 310,
                },
            ],
            dailyActivity: [
                {
                    date: '2026-12-09',
                    newMarkers: 4,
                    approved: 3,
                    rejected: 1,
                },
            ],
        }),
    )
    vi.stubGlobal('fetch', fetcher)
    const stats = await api.readAdminStats(30, new AbortController().signal)
    expect(stats.summary.todayViews).toBe(310)
    expect(stats.summary.totalPending).toBe(8)
    expect(stats.dailyTraffic[0]?.mapViews).toBe(200)
    expect(fetcher).toHaveBeenCalledWith(
        '/api/admin/stats?days=30',
        expect.objectContaining({ credentials: 'include', cache: 'no-store' }),
    )
})
