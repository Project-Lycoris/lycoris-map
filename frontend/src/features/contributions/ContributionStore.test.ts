import { IDBFactory } from 'fake-indexeddb'
import { BrowserDraftJournal, DraftConflict } from './DraftJournal'
import { QueryClient } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { ContributionStore } from './ContributionStore'
import { SessionStore } from '@/features/auth/SessionStore'
import * as sessionApi from '@/shared/api/session'
import { ApiError } from '@/shared/api/ApiError'
import { syntheticPlace } from '@/features/dev/placeFixtures'
import { draftText, emptyContributionDraft } from './draft'
import { checkPhotoFile, checkPhotoSize } from './photo'

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})
async function setup() {
    vi.spyOn(sessionApi, 'fetchMe').mockResolvedValue({
        publicId: 'A',
        username: 'Synthetic',
        nickname: null,
        email: null,
        avatarUrl: null,
        pronouns: null,
        signature: null,
    })
    const client = new QueryClient(),
        session = new SessionStore(client)
    await session.refresh()
    const scope = session.getSnapshot().scope!
    const marker = syntheticPlace({ id: 51, reviewStatus: 'PENDING', isPublic: true })
    const api = {
        createMarker: vi.fn(async (input: import('@/shared/api/markerWrites').MarkerCreate) => ({
            ...marker,
            lat: input.lat,
            lng: input.lng,
            userPublicId: scope.publicId,
            clientRequestId: input.clientRequestId,
        })),
        proposeMarkerEdit: vi.fn().mockResolvedValue(marker),
    }
    const upload = vi.fn().mockResolvedValue(undefined)
    const store = new ContributionStore(client, session, api, async () => undefined, upload)
    store.change({ ...emptyContributionDraft, title: 'Synthetic place', category: 'toilet' })
    store.setPoint({ lat: 30, lng: 120 })
    return { store, api, upload, session, scope, client, marker }
}
it('freezes create UUID, content and point after a lost response, including reopening the draft', async () => {
    const { store, api, scope } = await setup()
    api.createMarker.mockRejectedValueOnce(new ApiError(408, 'response timed out'))
    await store.submit(scope)
    expect(store.getSnapshot().phase).toBe('save-uncertain')
    store.beginCreate('zh')
    store.change({ ...emptyContributionDraft, title: 'different', category: 'medical' })
    store.setPoint({ lat: 1, lng: 2 })
    await store.submit(scope)
    expect(api.createMarker.mock.calls[1]![0]).toEqual(api.createMarker.mock.calls[0]![0])
    expect(store.getSnapshot().phase).toBe('complete')
})
it('deduplicates double submit and invalid drafts never write', async () => {
    const { store, api, scope } = await setup()
    const first = store.submit(scope)
    await store.submit(scope)
    await first
    expect(api.createMarker).toHaveBeenCalledTimes(1)
    store.beginCreate('en')
    await store.submit(scope)
    expect(api.createMarker).toHaveBeenCalledTimes(1)
    expect(store.getSnapshot().error).toMatch(/title/)
})
it('photo-only recovery keeps the marker receipt and photo UUID, without repeating marker creation', async () => {
    const { store, api, upload, scope, client } = await setup()
    await store.photo(new File(['photo'], 'synthetic.png', { type: 'image/png' }))
    upload.mockRejectedValueOnce(ApiError.network('lost'))
    await store.submit(scope)
    expect(store.getSnapshot().phase).toBe('photo-paused')
    await store.submit(scope)
    expect(api.createMarker).toHaveBeenCalledTimes(1)
    expect(upload.mock.calls[0]!.slice(0, 3)).toEqual(upload.mock.calls[1]!.slice(0, 3))
    expect(store.getSnapshot().phase).toBe('complete')
    expect(client.getQueryCache().getAll()).toHaveLength(0)
})
it('edit proposals preserve source language, privacy and fixed coordinates without writing computed active', async () => {
    const { store, api, scope } = await setup()
    const base = syntheticPlace({
        contentLanguage: 'zh',
        isPublic: false,
        isActive: false,
        description: 'Old',
        openTimeStart: '09:00',
        openTimeEnd: '17:00',
    })
    store.beginEdit(base)
    store.setPoint({ lat: 0, lng: 0 })
    store.change({
        ...store.getSnapshot().draft,
        title: '新标题',
        description: '',
        openingHour: '',
        openingMinute: '',
        closingHour: '',
        closingMinute: '',
    })
    await store.submit(scope)
    expect(store.getSnapshot().point).toEqual({ lat: base.lat, lng: base.lng })
    expect(api.proposeMarkerEdit.mock.calls[0]![1]).toEqual({
        title: '新标题',
        category: base.category,
        categories: [base.category],
        openingHoursNote: '',
        venueType: null,
        description: '',
        language: 'zh',
        isPublic: false,
        openTimeStart: '',
        openTimeEnd: '',
    })
    expect(api.createMarker).not.toHaveBeenCalled()
})
it('does not create redundant text proposals for a photo-only edit', async () => {
    const { store, api, scope, upload, marker } = await setup()
    store.beginEdit(marker)
    await store.photo(new File(['photo'], 'photo.png', { type: 'image/png' }))
    await store.submit(scope)
    expect(api.proposeMarkerEdit).not.toHaveBeenCalled()
    expect(upload).toHaveBeenCalledTimes(1)
})
it('requires explicit resend for an uncertain non-idempotent text edit', async () => {
    const { store, api, scope, marker } = await setup()
    store.beginEdit(marker)
    store.change({ ...store.getSnapshot().draft, title: 'Edited' })
    api.proposeMarkerEdit.mockRejectedValueOnce(ApiError.network('lost'))
    await store.submit(scope)
    await store.submit(scope)
    expect(api.proposeMarkerEdit).toHaveBeenCalledTimes(1)
    await store.submit(scope, true)
    expect(api.proposeMarkerEdit).toHaveBeenCalledTimes(2)
})
it('account change cancels background photo work and discards private drafts and late results', async () => {
    const { store, upload, session, scope } = await setup()
    let entered!: () => void, finish!: () => void
    const ready = new Promise<void>((resolve) => {
        entered = resolve
    })
    const pending = new Promise<void>((resolve) => {
        finish = resolve
    })
    upload.mockImplementation(async () => {
        entered()
        await pending
    })
    await store.photo(new File(['photo'], 'photo.png', { type: 'image/png' }))
    const submission = store.submit(scope)
    await ready
    const signal = upload.mock.calls[0]![4] as AbortSignal
    session.externalChange()
    store.clearStale()
    expect(signal.aborted).toBe(true)
    finish()
    await submission
    expect(store.getSnapshot()).toMatchObject({
        phase: 'draft',
        saved: null,
        draft: { title: '', photo: null },
    })
})
it('validates paired times, Unicode title limits and decoded photo dimensions', () => {
    const draft = {
        ...emptyContributionDraft,
        title: '😊'.repeat(120),
        category: 'toilet' as const,
    }
    expect(draftText(draft, 'en').title).toBe(draft.title)
    expect(() => draftText({ ...draft, openingHour: '9' }, 'en')).toThrow(/both/)
    expect(() => draftText({ ...draft, title: draft.title + 'x' }, 'en')).toThrow(/120/)
    expect(() => checkPhotoFile(new File(['a'], 'fake.svg', { type: 'image/svg+xml' }))).toThrow(
        /JPEG/,
    )
    expect(() => checkPhotoSize(10000, 3000)).toThrow(/25 megapixels/)
})
it('keeps an uncertain create frozen even when a later recovery is rejected', async () => {
    const { store, api, scope } = await setup()
    api.createMarker
        .mockRejectedValueOnce(ApiError.network('lost'))
        .mockRejectedValueOnce(new ApiError(403, 'temporarily forbidden'))
    await store.submit(scope)
    await store.submit(scope)
    expect(store.getSnapshot().phase).toBe('save-uncertain')
    store.change({ ...emptyContributionDraft, title: 'New place', category: 'medical' })
    store.setPoint({ lat: 0, lng: 0 })
    await store.submit(scope)
    expect(api.createMarker.mock.calls[2]![0]).toEqual(api.createMarker.mock.calls[0]![0])
})
it('can reopen busy work and dispose cancels it without accepting a late result', async () => {
    const { store, upload, scope } = await setup()
    let entered!: () => void, finish!: () => void
    const ready = new Promise<void>((resolve) => {
        entered = resolve
    })
    const pending = new Promise<void>((resolve) => {
        finish = resolve
    })
    upload.mockImplementation(async () => {
        entered()
        await pending
    })
    await store.photo(new File(['photo'], 'photo.png', { type: 'image/png' }))
    const submission = store.submit(scope)
    await ready
    const before = store.getSnapshot()
    expect(store.beginCreate('zh')).toBe(true)
    expect(store.getSnapshot()).toBe(before)
    store.dispose()
    expect((upload.mock.calls[0]![4] as AbortSignal).aborted).toBe(true)
    finish()
    await submission
    expect(store.getSnapshot()).toMatchObject({ phase: 'photo-saving', uploadedCount: 0 })
})
it('allows discarding a rejected image while preserving the saved place', async () => {
    const { store, scope, upload, api } = await setup()
    await store.photo(new File(['photo'], 'photo.png', { type: 'image/png' }))
    upload.mockRejectedValueOnce(new ApiError(400, 'Invalid image'))
    await store.submit(scope)
    expect(store.getSnapshot().phase).toBe('photo-error')
    await store.photo(null)
    expect(store.getSnapshot().phase).toBe('complete')
    expect(api.createMarker).toHaveBeenCalledTimes(1)
})

it('submits Chinese content from an English UI and an old English draft', async () => {
    const { store, api, scope } = await setup()
    store.beginCreate('en')
    store.change({ ...emptyContributionDraft, title: '中文点位', category: 'toilet' })
    store.setPoint({ lat: 30, lng: 120 })
    await store.submit(scope)
    expect(api.createMarker.mock.calls[0]![0].language).toBe('zh')
    expect(
        draftText({ ...emptyContributionDraft, title: '中文修改', category: 'toilet' }, 'en')
            .language,
    ).toBe('zh')
})

it('restores multiple photos and the saved marker after a reload without repeating completed uploads', async () => {
    const { client, session, api, scope, marker } = await setup()
    const rows = new Map<string, import('./DraftJournal').SavedDraft>()
    const journal: import('./DraftJournal').DraftJournal = {
        list: async (owner) => [...rows.values()].filter((row) => row.owner === owner),
        put: async (row) => {
            rows.set(row.id, row)
        },
        remove: async (id, owner) => {
            if (rows.get(id)?.owner === owner) rows.delete(id)
        },
    }
    const uploader = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(ApiError.network('lost'))
    const first = new ContributionStore(client, session, api, async () => {}, uploader, journal)
    first.change({ ...emptyContributionDraft, title: 'Two photos', category: 'toilet' })
    first.setPoint({ lat: 30, lng: 120 })
    const photos = [
        new File(['a'], 'a.png', { type: 'image/png' }),
        new File(['b'], 'b.png', { type: 'image/png' }),
    ]
    await first.addPhotos(photos)
    await first.submit(scope)
    expect(first.getSnapshot()).toMatchObject({
        phase: 'photo-paused',
        uploadedCount: 1,
        saved: { id: marker.id, clientRequestId: first.getSnapshot().requestId },
    })
    const id = first.getSnapshot().requestId
    await first.newDraft() // Flush pending persistence; the paused receipt remains in the library.
    const upload = vi.fn().mockResolvedValue(undefined)
    const restored = new ContributionStore(client, session, api, async () => {}, upload, journal)
    expect(await restored.resumeDraft(id)).toBe(true)
    await restored.submit(scope)
    expect(api.createMarker).toHaveBeenCalledTimes(1)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(upload.mock.calls[0]!.slice(0, 3)).toEqual(uploader.mock.calls[1]!.slice(0, 3))
    expect(restored.getSnapshot().phase).toBe('complete')
    await restored.newDraft()
    expect(rows.size).toBe(0)
})

it('keeps an interrupted draft private across account changes and restores it for its owner', async () => {
    const { client, session, api, scope } = await setup()
    const rows = new Map<string, import('./DraftJournal').SavedDraft>()
    const journal: import('./DraftJournal').DraftJournal = {
        list: async (owner) => [...rows.values()].filter((row) => row.owner === owner),
        put: async (row) => {
            rows.set(row.id, row)
        },
        remove: async (id, owner) => {
            if (rows.get(id)?.owner === owner) rows.delete(id)
        },
    }
    const store = new ContributionStore(client, session, api, async () => {}, vi.fn(), journal)
    store.change({ ...emptyContributionDraft, title: 'Private draft', category: 'toilet' })
    store.setPoint({ lat: 31, lng: 121 })
    const id = store.getSnapshot().requestId
    await store.newDraft()
    vi.mocked(sessionApi.fetchMe).mockResolvedValue({
        ...session.getSnapshot().user!,
        publicId: 'B',
    })
    await session.refresh()
    store.clearStale()
    await store.refreshDrafts()
    expect(store.getSnapshot().drafts).toEqual([])
    expect(await store.resumeDraft(id)).toBe(false)
    expect(rows.get(id)?.owner).toBe(scope.publicId)
    vi.mocked(sessionApi.fetchMe).mockResolvedValue({
        ...session.getSnapshot().user!,
        publicId: 'A',
    })
    await session.refresh()
    store.clearStale()
    expect(await store.resumeDraft(id)).toBe(true)
    expect(store.getSnapshot().draft.title).toBe('Private draft')
})

it('does not submit when the durable checkpoint fails, and reports storage failure', async () => {
    const { client, session, api, scope } = await setup()
    const journal: import('./DraftJournal').DraftJournal = {
        list: async () => [],
        put: async () => {
            throw new Error('quota exceeded')
        },
        remove: async () => {},
    }
    const store = new ContributionStore(client, session, api, async () => {}, vi.fn(), journal)
    store.change({ ...emptyContributionDraft, title: 'Keep my work', category: 'toilet' })
    store.setPoint({ lat: 30, lng: 120 })
    await store.submit(scope)
    expect(api.createMarker).not.toHaveBeenCalled()
    expect(store.getSnapshot().phase).toBe('draft')
    expect(store.getSnapshot().persistenceError).toContain('Could not save')
    expect(store.getSnapshot().draft.title).toBe('Keep my work')
})

it('serializes purgeOwner behind queued draft writes and removes only the deleted owner rows', async () => {
    const { client, session, api, scope } = await setup()
    const rows = new Map<string, import('./DraftJournal').SavedDraft>()
    rows.set('other-draft', {
        id: 'other-draft',
        owner: 'B',
        updatedAt: 1,
        snapshot: {
            ...new ContributionStore(client, session, api).getSnapshot(),
            draft: { ...emptyContributionDraft, title: 'Other owner draft' },
        },
        frozen: null,
        photoIds: [],
        uploadedCount: 0,
    })
    let releasePut!: () => void
    const putBlocked = new Promise<void>((resolve) => {
        releasePut = resolve
    })
    const journal: import('./DraftJournal').DraftJournal = {
        list: async (owner) => [...rows.values()].filter((row) => row.owner === owner),
        put: async (row) => {
            await putBlocked
            rows.set(row.id, row)
        },
        remove: async (id, owner) => {
            if (rows.get(id)?.owner === owner) rows.delete(id)
        },
        clearOwner: async (owner) => {
            for (const [id, row] of rows) {
                if (row.owner === owner) rows.delete(id)
            }
        },
    }
    const store = new ContributionStore(client, session, api, async () => {}, vi.fn(), journal)
    store.change({ ...emptyContributionDraft, title: 'In-flight draft', category: 'toilet' })
    const purgePromise = store.purgeOwner(scope.publicId)
    releasePut()
    await purgePromise
    expect([...rows.values()].map((row) => row.owner)).toEqual(['B'])
    expect(store.getSnapshot().drafts).toEqual([])
    expect(store.getSnapshot().draft.title).toBe('')
})

async function sharedDraft() {
    vi.stubGlobal('indexedDB', new IDBFactory())
    const context = await setup()
    const { client, session, api, upload, scope } = context
    const journal = new BrowserDraftJournal()
    const make = () =>
        new ContributionStore(
            client,
            session,
            api,
            async () => {},
            upload,
            new BrowserDraftJournal(),
        )
    const a = make(),
        b = make()
    a.change({ ...emptyContributionDraft, title: 'First', category: 'medical' })
    a.setPoint({ lat: 31, lng: 121 })
    const id = a.getSnapshot().requestId
    const list = () => journal.list(scope.publicId)
    await vi.waitFor(async () => expect((await list())[0]?.snapshot.point?.lat).toBe(31))
    expect(await b.resumeDraft(id)).toBe(true)
    return { ...context, a, b, id, list, journal, make }
}

it('does not resurrect a completed draft on dispose, edit, or a late submission', async () => {
    const { a, b, scope, id, make, list, upload, api } = await sharedDraft()
    const closing = make()
    expect(await closing.resumeDraft(id)).toBe(true)
    await a.submit(scope)
    await vi.waitFor(async () => expect(await list()).toHaveLength(0))
    const put = vi.spyOn(BrowserDraftJournal.prototype, 'put')
    closing.dispose()
    expect(put).not.toHaveBeenCalled()
    b.setPoint({ lat: 39, lng: 116 })
    b.change({ ...b.getSnapshot().draft, title: 'Second' })
    await b.photo(new File(['other'], 'other.png', { type: 'image/png' }))
    await b.submit(scope)
    await vi.waitFor(() => expect(b.getSnapshot().phase).toBe('conflict'))
    expect(await list()).toHaveLength(0)
    expect(api.createMarker).toHaveBeenCalledTimes(1)
    expect(upload).not.toHaveBeenCalled()
    b.copyConflictedDraft()
    await vi.waitFor(async () => expect(await list()).toHaveLength(1))
    expect((await list())[0]?.id).not.toBe(id)
    expect(b.getSnapshot()).toMatchObject({
        draft: { title: 'Second' },
        point: { lat: 39, lng: 116 },
        phase: 'draft',
    })
    expect(api.createMarker).toHaveBeenCalledTimes(1)
})

it('allows just one editor to advance the same revision and lets the other reopen it', async () => {
    const { a, b, id, list, scope, api, journal } = await sharedDraft()
    const initial = (await list())[0]!
    b.change({ ...b.getSnapshot().draft, title: 'Newer' })
    await vi.waitFor(async () => expect((await list())[0]?.snapshot.draft.title).toBe('Newer'))
    await expect(journal.remove(id, scope.publicId, initial.revision)).rejects.toBeInstanceOf(
        DraftConflict,
    )
    await a.submit(scope)
    expect(api.createMarker).not.toHaveBeenCalled()
    expect(a.getSnapshot().phase).toBe('conflict')
    expect(await a.resumeDraft(id)).toBe(true)
    expect(a.getSnapshot().draft.title).toBe('Newer')
    await a.submit(scope)
    expect(a.getSnapshot().phase).toBe('complete')
    expect(api.createMarker).toHaveBeenCalledTimes(1)
})

it('serializes simultaneous IndexedDB writes and rejects stale changes after owner cleanup', async () => {
    const { list, journal, scope } = await sharedDraft()
    const initial = (await list())[0]!
    const results = await Promise.allSettled([
        journal.put(initial, initial.revision!),
        new BrowserDraftJournal().put(initial, initial.revision!),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
        reason: expect.any(DraftConflict),
    })
    await journal.clearOwner(scope.publicId)
    await expect(journal.put(initial, 0)).rejects.toBeInstanceOf(DraftConflict)
    expect(await list()).toHaveLength(0)
})

it.each(['location', 'owner', 'request', 'conflict'])(
    'rejects a mismatched %s receipt before saving or uploading',
    async (fault) => {
        const { store, scope, api, upload, marker } = await setup()
        const id = store.getSnapshot().requestId
        await store.photo(new File(['p'], 'b.png', { type: 'image/png' }))
        if (fault === 'conflict')
            api.createMarker.mockRejectedValueOnce(new ApiError(409, 'conflict'))
        else
            api.createMarker.mockResolvedValueOnce({
                ...marker,
                lat: fault === 'location' ? 39 : 30,
                lng: 120,
                clientRequestId: fault === 'request' ? 'different' : id,
                userPublicId: fault === 'owner' ? 'B' : scope.publicId,
            })
        await store.submit(scope)
        await store.submit(scope)
        expect(store.getSnapshot()).toMatchObject({
            phase: 'conflict',
            saved: null,
            uploadedCount: 0,
            requestId: id,
        })
        expect(upload).not.toHaveBeenCalled()
        expect(api.createMarker).toHaveBeenCalledTimes(1)
    },
)

it('keeps a stored draft on a preflight 401 even with the actual session cleanup callback', async () => {
    const { session, list, a } = await sharedDraft()
    const stop = session.subscribe(a.clearStale)
    try {
        const post = vi.spyOn(sessionApi, 'deleteAccount').mockResolvedValue(undefined)
        vi.mocked(sessionApi.fetchMe).mockRejectedValueOnce(new ApiError(401, 'expired'))
        await expect(session.deleteAccount({ password: 'fixture' }, a.purgeOwner)).rejects.toThrow(
            'Your session changed',
        )
        expect(post).not.toHaveBeenCalled()
        expect(await list()).toHaveLength(1)
    } finally {
        stop()
    }
})

it('does not report a stale draft after a second update to a completed submission', async () => {
    const { a, scope, list } = await sharedDraft()
    const remove = vi.spyOn(BrowserDraftJournal.prototype, 'remove')
    await a.submit(scope)
    await vi.waitFor(async () => expect(await list()).toHaveLength(0))
    a.report('Already saved')
    await a.refreshDrafts()
    expect(a.getSnapshot().phase).toBe('complete')
    expect(remove).toHaveBeenCalledTimes(1)
    expect(await list()).toHaveLength(0)
})

it('upgrades v1 in place, preserves legacy drafts and blocks old unversioned writers', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    const { store, scope, client, session, api, upload } = await setup()
    const snapshot = store.getSnapshot()
    const id = snapshot.requestId
    const openOld = () =>
        new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open('lycoris-contributions', 1)
            request.onupgradeneeded = () =>
                request.result.createObjectStore('drafts', { keyPath: 'id' })
            request.onerror = () => reject(request.error)
            request.onsuccess = () => resolve(request.result)
        })
    const db = await openOld()
    await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('drafts', 'readwrite')
        tx.objectStore('drafts').put({
            id,
            owner: scope.publicId,
            updatedAt: 1,
            snapshot,
            frozen: null,
            photoIds: [],
            uploadedCount: 0,
        })
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
    })
    db.close()
    const journal = new BrowserDraftJournal()
    const restored = new ContributionStore(client, session, api, async () => {}, upload, journal)
    expect(await restored.resumeDraft(id)).toBe(true)
    expect(restored.getSnapshot().draft.title).toBe(snapshot.draft.title)
    await restored.submit(scope)
    await vi.waitFor(async () => expect(await journal.list(scope.publicId)).toHaveLength(0))
    await expect(openOld()).rejects.toMatchObject({ name: 'VersionError' })
    expect(restored.getSnapshot().phase).toBe('complete')
})
