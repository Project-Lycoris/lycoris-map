import {
    act,
    cleanup,
    configure,
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useNavigate } from 'react-router'
import { SessionProvider, useSessionStore } from '@/features/auth/SessionProvider'
import type { SessionStore } from '@/features/auth/SessionStore'
import { AccountFlowProvider } from '@/features/auth/AccountFlow'
import { LanguageProvider } from '@/shared/i18n'
import * as sessionApi from '@/shared/api/session'
import { ApiError } from '@/shared/api/ApiError'
import type { User } from '@/shared/api/users'
import type { Marker } from '@/shared/api/markers'
import { syntheticPlace } from '@/features/dev/placeFixtures'
import * as api from './api'
import { markerItem, type ReviewItem } from './reviewModel'
import { KEEPALIVE_BYTE_BUDGET, KEEPALIVE_RESPONSE_TIMEOUT_MS, useUndoQueue } from './undoQueue'
import * as privatePlaces from '@/shared/api/privatePlaces'
import AdminPage from './AdminPage'

const user: User = {
    publicId: 'A',
    username: 'admin',
    email: null,
    nickname: null,
    avatarUrl: null,
    pronouns: null,
    signature: null,
}

function pendingMarker(overrides: Partial<Marker> = {}): api.ReviewMarker {
    return {
        ...syntheticPlace({
            id: 1,
            title: 'Pending place',
            username: 'alice',
            reviewStatus: 'PENDING',
            createdAt: '2026-10-18T06:50:15Z',
            ...overrides,
        }),
        proposerSubmissionStats: { approved: 4, rejected: 2, pending: 1 },
    }
}

function editProposal(overrides: Partial<api.EditProposal> = {}): api.EditProposal {
    return {
        id: 40,
        markerId: 9,
        markerTitle: 'Current place title',
        lat: 31.2,
        lng: 121.4,
        category: 'accessible_toilet',
        categories: ['accessible_toilet'],
        openingHoursNote: 'Ring the bell.',
        venueType: 'mall',
        title: 'Proposed title',
        description: 'Proposed description',
        language: 'zh',
        isPublic: true,
        isActive: true,
        openTimeStart: '08:00',
        openTimeEnd: '22:00',
        proposerUsername: 'bob',
        proposerPublicId: 'B',
        proposerIsOwner: true,
        status: 'PENDING',
        createdAt: '2026-10-18T07:50:15Z',
        proposerSubmissionStats: { approved: 1, rejected: 0, pending: 2 },
        ...overrides,
    }
}

function imageProposal(overrides: Partial<api.ImageProposal> = {}): api.ImageProposal {
    return {
        id: 5,
        markerId: 9,
        markerTitle: 'Photo place',
        proposerUsername: 'carol',
        proposerPublicId: 'C',
        imageUrl: '/uploads/markers/photo.jpg',
        status: 'PENDING',
        createdAt: '2026-10-18T08:50:15Z',
        ...overrides,
    }
}

let client: QueryClient
let sessionStore: SessionStore | null = null

function StoreProbe() {
    sessionStore = useSessionStore()
    return null
}

function mount(path = '/admin', language: 'en' | 'zh' = 'en') {
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    return render(
        <MemoryRouter initialEntries={[path]}>
            <QueryClientProvider client={client}>
                <LanguageProvider initialPreference={language}>
                    <SessionProvider>
                        <StoreProbe />
                        <AccountFlowProvider>
                            <AdminPage />
                        </AccountFlowProvider>
                    </SessionProvider>
                </LanguageProvider>
            </QueryClientProvider>
        </MemoryRouter>,
    )
}

// These route tests include lazy modules and real Leaflet rendering on shared CI workers.
beforeAll(() => configure({ asyncUtilTimeout: 5000 }))
afterAll(() => configure({ asyncUtilTimeout: 1000 }))

beforeEach(() => {
    vi.spyOn(sessionApi, 'fetchMe').mockResolvedValue(user)
    vi.spyOn(api, 'readUsers').mockResolvedValue({
        page: 0,
        size: 10,
        totalPages: 0,
        totalElements: 0,
        items: [],
    })
    vi.spyOn(api, 'readMarkers').mockResolvedValue([])
    vi.spyOn(api, 'readPendingMarkers').mockResolvedValue([pendingMarker()])
    vi.spyOn(api, 'readEdits').mockResolvedValue([])
    vi.spyOn(api, 'readImages').mockResolvedValue([])
    vi.spyOn(api, 'moderate').mockResolvedValue(undefined)
    vi.spyOn(api, 'batchModerate').mockResolvedValue({ results: [] })
    vi.spyOn(api, 'readModerationEvents').mockResolvedValue({
        page: 0,
        size: 20,
        totalPages: 1,
        totalElements: 0,
        items: [],
    })
    vi.spyOn(privatePlaces, 'readAccountPlace').mockResolvedValue(
        syntheticPlace({ id: 9, title: 'Current place title' }),
    )
})

afterEach(() => {
    cleanup()
    client?.clear()
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
})

async function ready(path = '/admin') {
    const view = mount(path)
    await screen.findByRole('heading', { name: 'Pending place' })
    return view
}

it('removes an approved item immediately, undoes without a request, then sends after five seconds', async () => {
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(screen.queryByRole('heading', { name: 'Pending place' })).not.toBeInTheDocument()
    expect(screen.getByText(/^Approved ·/)).toBeInTheDocument()
    expect(api.moderate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await screen.findByRole('heading', { name: 'Pending place' })
    expect(api.moderate).not.toHaveBeenCalled()

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.moderate).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.moderate).mock.calls[0]!.slice(0, 4)).toEqual([
        'markers',
        1,
        'approve',
        'zh',
    ])
})

it('flushes pending decisions on pagehide with keepalive', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetcher)
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    fireEvent(window, new Event('pagehide'))
    expect(fetcher).toHaveBeenCalledWith(
        '/api/admin/v2/markers/1/approve?lang=zh',
        expect.objectContaining({
            method: 'POST',
            credentials: 'include',
            keepalive: true,
            headers: expect.objectContaining({ 'X-Lycoris-Actor': 'A' }),
            body: JSON.stringify({ expectedVersion: 1 }),
        }),
    )
})

it('never sends a pending decision once another account owns the session', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetcher)
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    // Another tab signed in as a different administrator inside the undo window.
    vi.mocked(sessionApi.fetchMe).mockResolvedValue({ ...user, publicId: 'B', username: 'other' })
    await act(async () => sessionStore!.externalChange())
    await screen.findByRole('heading', { name: 'Pending place' })
    fireEvent(window, new Event('pagehide'))
    vi.useFakeTimers()
    await act(async () => {
        await vi.advanceTimersByTimeAsync(6000)
    })
    expect(api.moderate).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
})

it('sends through the owner-checked path when navigating inside the dashboard', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetcher)
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    fireEvent.click(screen.getByRole('link', { name: 'Users' }))
    await waitFor(() => expect(api.moderate).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.moderate).mock.calls[0]!.slice(0, 3)).toEqual(['markers', 1, 'approve'])
    expect(fetcher).not.toHaveBeenCalledWith(
        expect.stringContaining('/approve'),
        expect.objectContaining({ keepalive: true }),
    )
})

it('preserves the photo rejection reason when leaving before the undo deadline', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetcher)
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readImages).mockResolvedValue([imageProposal()])
    mount()
    await screen.findByRole('heading', { name: 'Photo place' })
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    fireEvent.change(screen.getByLabelText('Reason (optional)'), {
        target: { value: 'Wrong entrance' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reject' }))
    fireEvent(window, new Event('pagehide'))
    expect(fetcher).toHaveBeenCalledWith(
        '/api/admin/v2/markers/image-proposals/5/reject?lang=zh',
        expect.objectContaining({
            headers: expect.objectContaining({ 'X-Lycoris-Actor': 'A' }),
            body: JSON.stringify({ reason: 'Wrong entrance' }),
        }),
    )
})

it('splits a large selection into accepted batch sizes when leaving the page', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetcher)
    vi.mocked(api.readPendingMarkers).mockResolvedValue(
        Array.from({ length: 51 }, (_, index) =>
            pendingMarker({ id: index + 1, title: `Batch ${index}` }),
        ),
    )
    mount()
    await screen.findByRole('heading', { name: 'Batch 0' })
    fireEvent.click(screen.getByRole('checkbox', { name: /Select all filtered/ }))
    fireEvent.click(
        within(screen.getByRole('region', { name: 'Bulk actions' })).getByRole('button', {
            name: 'Approve',
        }),
    )
    fireEvent(window, new Event('pagehide'))
    const bodies = fetcher.mock.calls.map(
        ([, init]) => JSON.parse(init.body).items as api.BatchRequestItem[],
    )
    expect(fetcher.mock.calls.every(([url]) => url === '/api/admin/v2/moderation/batch')).toBe(true)
    expect(bodies.flat()).toHaveLength(51)
    expect(bodies.every((items) => items.length <= 50)).toBe(true)
})

it('does not carry a keyboard-opened rejection form onto the next item', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'One' }),
        pendingMarker({ id: 2, title: 'Two' }),
    ])
    mount()
    await screen.findByRole('heading', { name: 'One' })
    fireEvent.keyDown(window, { key: 'r' })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reject' }))
    await screen.findByRole('heading', { name: 'Two' })
    expect(screen.queryByRole('region', { name: 'Reject reason' })).not.toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'r' })
    expect(screen.getByRole('region', { name: 'Reject reason' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
})

it('counts the quick reason and free text together against the server limit', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }))
    fireEvent.click(screen.getByRole('button', { name: 'Wrong location' }))
    fireEvent.change(screen.getByLabelText('Reason (optional)'), {
        target: { value: '字'.repeat(500) },
    })
    expect(screen.getByRole('button', { name: 'Confirm reject' })).toBeDisabled()
    fireEvent.keyDown(screen.getByLabelText('Reason (optional)'), { key: 'Enter' })
    expect(screen.getByRole('region', { name: 'Reject reason' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Reason (optional)'), {
        target: { value: '入口在另一侧' },
    })
    expect(screen.getByRole('button', { name: 'Confirm reject' })).toBeEnabled()
})

it('does not reject while Enter is confirming Chinese composition', async () => {
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    const reason = screen.getByLabelText('Reason (optional)')
    fireEvent.change(reason, { target: { value: '入口不正确' } })
    fireEvent.keyDown(reason, { key: 'Enter', isComposing: true })
    expect(screen.getByRole('region', { name: 'Reject reason' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Pending place' })).toBeInTheDocument()
    expect(api.moderate).not.toHaveBeenCalled()
})

it('restores an item and explains a failed decision', async () => {
    vi.mocked(api.moderate).mockRejectedValue(new ApiError(409, 'conflict'))
    await ready()
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(screen.getByRole('heading', { name: 'Pending place' })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(
        'The item changed. Review the refreshed list.',
    )
})

it('sends the quick reason and free text when rejecting, and allows no reason', async () => {
    await ready()
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    const panel = screen.getByRole('region', { name: 'Reject reason' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Information is inaccurate' }))
    fireEvent.change(within(panel).getByLabelText('Reason (optional)'), {
        target: { value: 'typo in the address' },
    })
    fireEvent.click(within(panel).getByRole('button', { name: 'Confirm reject' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.moderate).toHaveBeenLastCalledWith(
        'markers',
        1,
        'reject',
        'zh',
        expect.any(AbortSignal),
        { reason: 'Information is inaccurate · typo in the address', expectedVersion: 1 },
    )
})

it('approves with changes and sends the changes payload', async () => {
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Modify and approve' }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Corrected title' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve with changes' }))
    await waitFor(() => expect(api.moderate).toHaveBeenCalledTimes(1))
    expect(api.moderate).toHaveBeenCalledWith(
        'markers',
        1,
        'approve',
        'zh',
        expect.any(AbortSignal),
        expect.objectContaining({
            expectedVersion: 1,
            changes: expect.objectContaining({ title: 'Corrected title' }),
        }),
    )
    await waitFor(() =>
        expect(screen.queryByRole('heading', { name: 'Pending place' })).not.toBeInTheDocument(),
    )
})

it('keeps the captured version when the queue refreshes while Modify and approve is open', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'Version 7 title', version: 7 }),
    ])
    mount()
    await screen.findByRole('heading', { name: 'Version 7 title' })
    fireEvent.click(screen.getByRole('button', { name: 'Modify and approve' }))
    expect(screen.getByLabelText('Title')).toHaveValue('Version 7 title')

    // Another admin edits the marker to version 8 and the queue refreshes while the editor stays open.
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'Version 8 title', version: 8 }),
    ])
    await act(async () => {
        await client.invalidateQueries()
    })
    await screen.findByRole('heading', { name: 'Version 8 title' })

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'My edit on v7' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve with changes' }))
    await waitFor(() => expect(api.moderate).toHaveBeenCalledTimes(1))
    expect(api.moderate).toHaveBeenCalledWith(
        'markers',
        1,
        'approve',
        'zh',
        expect.any(AbortSignal),
        expect.objectContaining({
            expectedVersion: 7,
            changes: expect.objectContaining({ title: 'My edit on v7' }),
        }),
    )
})

it('keeps the captured version when the queue refreshes while Reject is open', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'Version 7 place', version: 7 }),
    ])
    mount()
    await screen.findByRole('heading', { name: 'Version 7 place' })
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    fireEvent.change(screen.getByLabelText('Reason (optional)'), {
        target: { value: 'Written for v7' },
    })

    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'Version 8 place', version: 8 }),
    ])
    await act(async () => {
        await client.invalidateQueries()
    })
    await screen.findByRole('heading', { name: 'Version 8 place' })

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reject' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.moderate).toHaveBeenLastCalledWith(
        'markers',
        1,
        'reject',
        'zh',
        expect.any(AbortSignal),
        { reason: 'Written for v7', expectedVersion: 7 },
    )
})

it('keeps the captured marker version for bulk selection when the queue refreshes', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'Bulk place v7', version: 7 }),
    ])
    vi.mocked(api.batchModerate).mockResolvedValue({
        results: [{ kind: 'marker', id: 1, ok: false, status: 409, message: 'stale' }],
    })
    mount()
    await screen.findByRole('heading', { name: 'Bulk place v7' })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Bulk place v7' }))

    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'Bulk place v8', version: 8 }),
    ])
    await act(async () => {
        await client.invalidateQueries()
    })
    await screen.findByRole('heading', { name: 'Bulk place v8' })

    const bulk = screen.getByRole('region', { name: 'Bulk actions' })
    vi.useFakeTimers()
    fireEvent.click(within(bulk).getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.batchModerate).toHaveBeenCalledWith(
        [{ kind: 'marker', id: 1, decision: 'approve', expectedVersion: 7 }],
        expect.any(AbortSignal),
    )
})

it('preserves already-captured marker versions when Select all filtered adds more items', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'Alpha v7', version: 7 }),
        pendingMarker({ id: 2, title: 'Beta v1', version: 1 }),
    ])
    vi.mocked(api.batchModerate).mockResolvedValue({
        results: [
            { kind: 'marker', id: 1, ok: false, status: 409, message: 'stale' },
            { kind: 'marker', id: 2, ok: true },
        ],
    })
    mount()
    await screen.findByRole('heading', { name: 'Alpha v7' })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Alpha v7' }))

    // Marker 1 refreshes from v7 to v8 before the reviewer clicks Select all filtered to add marker 2.
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'Alpha v8', version: 8 }),
        pendingMarker({ id: 2, title: 'Beta v1', version: 1 }),
    ])
    await act(async () => {
        await client.invalidateQueries()
    })
    await screen.findByRole('heading', { name: 'Alpha v8' })

    const bulk = screen.getByRole('region', { name: 'Bulk actions' })
    fireEvent.click(within(bulk).getByRole('checkbox', { name: /Select all filtered/ }))
    vi.useFakeTimers()
    fireEvent.click(within(bulk).getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.batchModerate).toHaveBeenCalledWith(
        [
            { kind: 'marker', id: 1, decision: 'approve', expectedVersion: 7 },
            { kind: 'marker', id: 2, decision: 'approve', expectedVersion: 1 },
        ],
        expect.any(AbortSignal),
    )
})

it('batches three approvals and restores only the failed result', async () => {
    const one = pendingMarker({ id: 1, title: 'One' })
    const two = pendingMarker({ id: 2, title: 'Two' })
    const three = pendingMarker({ id: 3, title: 'Three' })
    vi.mocked(api.readPendingMarkers).mockResolvedValue([one, two, three])
    vi.mocked(api.batchModerate).mockResolvedValue({
        results: [
            { kind: 'marker', id: 1, ok: true },
            { kind: 'marker', id: 2, ok: true },
            { kind: 'marker', id: 3, ok: false, status: 409, message: 'already reviewed' },
        ],
    })
    mount()
    await screen.findByRole('heading', { name: 'One' })
    for (const title of ['One', 'Two', 'Three'])
        fireEvent.click(screen.getByRole('checkbox', { name: `Select ${title}` }))
    const bulk = screen.getByRole('region', { name: 'Bulk actions' })
    vi.useFakeTimers()
    fireEvent.click(within(bulk).getByRole('button', { name: 'Approve' }))
    expect(screen.queryByText('One')).not.toBeInTheDocument()
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.batchModerate).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.batchModerate).mock.calls[0]![0]).toHaveLength(3)
    expect(screen.getAllByText('Three').length).toBeGreaterThan(0)
    expect(screen.getByRole('alert')).toHaveTextContent('Succeeded 2 items, Failed 1 items')
})

it('counts types, filters and searches the queue', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'Alpha place', username: 'alice' }),
    ])
    vi.mocked(api.readEdits).mockResolvedValue([
        editProposal({ id: 40, markerTitle: 'Beta current', title: 'Beta proposal' }),
        editProposal({
            id: 41,
            markerId: 10,
            markerTitle: 'Gamma current',
            proposerUsername: 'dave',
        }),
    ])
    vi.mocked(api.readImages).mockResolvedValue([imageProposal()])
    mount()
    await screen.findByRole('heading', { name: 'Alpha place' })
    expect(screen.getByRole('button', { name: 'All (4)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New place (1)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Content changes (2)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Photo submission (1)' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Content changes (2)' }))
    expect(screen.queryByText('Alpha place')).not.toBeInTheDocument()
    expect(screen.getAllByText('Beta current').length).toBeGreaterThan(0)
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'dave' } })
    expect(screen.queryAllByText('Beta current')).toHaveLength(0)
    expect(screen.getAllByText('Gamma current').length).toBeGreaterThan(0)
})

it('restores the selected item from the URL and shows the current title', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits).mockResolvedValue([editProposal()])
    mount('/admin?item=edit-40')
    await screen.findByRole('heading', { name: 'Current place title' })
    expect(screen.getByRole('button', { name: /Current place title/ })).toHaveAttribute(
        'aria-current',
        'true',
    )
})

it('only highlights changed fields in the comparison table', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits).mockResolvedValue([
        editProposal({
            title: 'Proposed title',
            description: 'Synthetic description.',
            venueType: null,
            openingHoursNote: '',
            language: 'en',
        }),
    ])
    mount('/admin?item=edit-40')
    const table = await screen.findByRole('table', { name: 'Proposed changes' })
    expect(within(table).getByRole('row', { name: /Title/ })).toBeInTheDocument()
    expect(within(table).queryByRole('row', { name: /Description/ })).not.toBeInTheDocument()
    expect(screen.getByText(/other fields unchanged/)).toBeInTheDocument()
    expect(screen.getAllByText('Current place title').length).toBeGreaterThan(0)
})

it('supports J/K/A/Z and ignores shortcuts while typing', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'One' }),
        pendingMarker({ id: 2, title: 'Two' }),
        pendingMarker({ id: 3, title: 'Three' }),
    ])
    mount()
    await screen.findByRole('heading', { name: 'One' })
    fireEvent.keyDown(window, { key: 'j' })
    await screen.findByRole('heading', { name: 'Two' })
    fireEvent.keyDown(window, { key: 'k' })
    await screen.findByRole('heading', { name: 'One' })
    fireEvent.keyDown(window, { key: 'a' })
    expect(screen.queryByRole('heading', { name: 'One' })).not.toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'z' })
    await screen.findByRole('heading', { name: 'One' })

    fireEvent.keyDown(window, { key: 'j' })
    await screen.findByRole('heading', { name: 'Two' })
    const search = screen.getByLabelText('Search')
    act(() => search.focus())
    fireEvent.keyDown(search, { key: 'j' })
    expect(screen.getByRole('heading', { name: 'Two' })).toBeInTheDocument()
})

it('acts once per key press when a decision key is held down', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'One' }),
        pendingMarker({ id: 2, title: 'Two' }),
        pendingMarker({ id: 3, title: 'Three' }),
    ])
    mount()
    await screen.findByRole('heading', { name: 'One' })
    fireEvent.keyDown(window, { key: 'a' })
    await screen.findByRole('heading', { name: 'Two' })
    // Auto-repeat events from the same held key must not approve the next items.
    fireEvent.keyDown(window, { key: 'a', repeat: true })
    fireEvent.keyDown(window, { key: 'a', repeat: true })
    expect(screen.getByRole('heading', { name: 'Two' })).toBeInTheDocument()
    expect(screen.getAllByText(/^Approved ·/)).toHaveLength(1)
})

it('does not scroll the page when acting on a queue item', async () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)
    await ready()
    const before = window.scrollY
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(window.scrollY).toBe(before)
    expect(scrollTo).not.toHaveBeenCalled()
})

it('allows rejecting without a reason', async () => {
    await ready()
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reject' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.moderate).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.moderate).mock.calls[0]![0]).toBe('markers')
    expect(vi.mocked(api.moderate).mock.calls[0]![2]).toBe('reject')
})

it('moves focus into the reject panel and back to its trigger', async () => {
    await ready()
    const trigger = screen.getByRole('button', { name: 'Reject' })
    act(() => trigger.focus())
    fireEvent.click(trigger)
    const panel = screen.getByRole('region', { name: 'Reject reason' })
    expect(within(panel).getByRole('button', { name: 'Information is inaccurate' })).toHaveFocus()
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(screen.queryByRole('region', { name: 'Reject reason' })).not.toBeInTheDocument()
})

it('sends a shared reason for a batch rejection', async () => {
    const one = pendingMarker({ id: 1, title: 'One' })
    const two = pendingMarker({ id: 2, title: 'Two' })
    vi.mocked(api.readPendingMarkers).mockResolvedValue([one, two])
    vi.mocked(api.batchModerate).mockResolvedValue({
        results: [
            { kind: 'marker', id: 1, ok: true },
            { kind: 'marker', id: 2, ok: true },
        ],
    })
    mount()
    await screen.findByRole('heading', { name: 'One' })
    for (const title of ['One', 'Two'])
        fireEvent.click(screen.getByRole('checkbox', { name: `Select ${title}` }))
    const bulk = screen.getByRole('region', { name: 'Bulk actions' })
    fireEvent.click(within(bulk).getByRole('button', { name: 'Reject' }))
    fireEvent.change(within(bulk).getByLabelText('Shared reason (optional)'), {
        target: { value: 'Duplicate place' },
    })
    vi.useFakeTimers()
    fireEvent.click(within(bulk).getByRole('button', { name: 'Confirm reject' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.batchModerate).toHaveBeenCalledWith(
        [
            {
                kind: 'marker',
                id: 1,
                decision: 'reject',
                reason: 'Duplicate place',
                expectedVersion: 1,
            },
            {
                kind: 'marker',
                id: 2,
                decision: 'reject',
                reason: 'Duplicate place',
                expectedVersion: 1,
            },
        ],
        expect.any(AbortSignal),
    )
})

it('loads the whole queue in one list without pagination', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue(
        Array.from({ length: 240 }, (_, index) =>
            pendingMarker({ id: index + 1, title: `Queued ${index}` }),
        ),
    )
    mount()
    await screen.findByRole('heading', { name: 'Queued 0' })
    const list = screen.getByRole('list', { name: 'Review queue' })
    expect(within(list).getAllByRole('listitem', { hidden: true })).toHaveLength(240)
    expect(within(list).getByText('Queued 239')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument()
}, 15000)

it('suspends shortcuts while the reason form is open and restores them after', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'One' }),
        pendingMarker({ id: 2, title: 'Two' }),
    ])
    mount()
    await screen.findByRole('heading', { name: 'One' })
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    screen.getByRole('region', { name: 'Reject reason' })
    fireEvent.keyDown(window, { key: 'a' })
    fireEvent.keyDown(window, { key: 'j' })
    fireEvent.keyDown(window, { key: 'z' })
    expect(screen.getByRole('heading', { name: 'One' })).toBeInTheDocument()
    expect(api.moderate).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
        expect(screen.queryByRole('region', { name: 'Reject reason' })).not.toBeInTheDocument(),
    )
    fireEvent.keyDown(window, { key: 'j' })
    await screen.findByRole('heading', { name: 'Two' })
})

it('flags a stale edit proposal, shows the current title, and blocks approve/modify', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits).mockResolvedValue([editProposal({ baseMarkerVersion: 1 })])
    vi.mocked(privatePlaces.readAccountPlace).mockResolvedValue(
        syntheticPlace({ id: 9, title: 'Fresh title', version: 2 }),
    )
    mount('/admin?item=edit-40')
    await screen.findByRole('heading', { name: 'Fresh title' })
    expect(screen.queryByRole('heading', { name: 'Proposed title' })).not.toBeInTheDocument()
    await screen.findByText(
        'This place changed after the proposal was submitted. The proposal is out of date and can only be rejected.',
    )
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Modify and approve' })).toBeDisabled()
    expect(screen.getAllByText('Out of date').length).toBeGreaterThan(0)
    fireEvent.keyDown(window, { key: 'a' })
    fireEvent.keyDown(window, { key: 'e' })
    expect(screen.getByRole('heading', { name: 'Fresh title' })).toBeInTheDocument()
    expect(api.moderate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    expect(screen.getByRole('button', { name: /Proposal is out of date/ })).toHaveAttribute(
        'aria-pressed',
        'true',
    )
})

it('does not flag proposals when the base version matches or is unknown', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits).mockResolvedValue([
        editProposal({ id: 40, markerId: 9, baseMarkerVersion: 2 }),
        editProposal({
            id: 41,
            markerId: 10,
            markerTitle: 'Legacy proposal',
            baseMarkerVersion: undefined,
        }),
    ])
    vi.mocked(privatePlaces.readAccountPlace).mockImplementation(async (value) =>
        syntheticPlace({ id: Number(value), title: `Place ${value}`, version: 2 }),
    )
    mount('/admin?item=edit-40')
    await screen.findByRole('heading', { name: 'Place 9' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
    expect(screen.queryByText('Out of date')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Legacy proposal/ }))
    await screen.findByRole('heading', { name: 'Place 10' })
    expect(screen.queryByText('Out of date')).not.toBeInTheDocument()
})

it('skips out-of-date proposals during a bulk approval and reports how many', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    const stale = editProposal({
        id: 40,
        markerId: 9,
        markerTitle: 'Stale place',
        baseMarkerVersion: 1,
        createdAt: '2026-10-18T06:00:00Z',
    })
    const fresh = editProposal({
        id: 41,
        markerId: 10,
        markerTitle: 'Fresh place',
        baseMarkerVersion: 2,
        createdAt: '2026-10-18T07:00:00Z',
    })
    vi.mocked(api.readEdits).mockResolvedValue([stale, fresh])
    vi.mocked(privatePlaces.readAccountPlace).mockImplementation(async (value) =>
        syntheticPlace({ id: Number(value), title: `Place ${value}`, version: 2 }),
    )
    vi.mocked(api.batchModerate).mockResolvedValue({
        results: [{ kind: 'edit', id: 41, ok: true }],
    })
    mount()
    await screen.findByRole('heading', { name: 'Place 9' })
    await waitFor(() => expect(screen.getAllByText('Out of date')).toHaveLength(1))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Stale place' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Fresh place' }))
    const bulk = screen.getByRole('region', { name: 'Bulk actions' })
    vi.useFakeTimers()
    fireEvent.click(within(bulk).getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.batchModerate).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.batchModerate).mock.calls[0]![0]).toEqual([
        { kind: 'edit', id: 41, decision: 'approve' },
    ])
    expect(screen.getByText(/Skipped 1/)).toBeInTheDocument()
})

it('allows approving and bulk-approving an edit proposal after a photo-only version bump when server confirms baseContentCurrent', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    const photoBumped = editProposal({
        id: 42,
        markerId: 9,
        markerTitle: 'Photo bumped place',
        baseMarkerVersion: 1,
        currentMarkerVersion: 2,
        baseContentCurrent: true,
        createdAt: '2026-10-18T06:00:00Z',
    })
    const trulyStale = editProposal({
        id: 43,
        markerId: 10,
        markerTitle: 'Truly stale place',
        baseMarkerVersion: 1,
        currentMarkerVersion: 2,
        baseContentCurrent: false,
        createdAt: '2026-10-18T07:00:00Z',
    })
    vi.mocked(api.readEdits).mockResolvedValue([photoBumped, trulyStale])
    vi.mocked(privatePlaces.readAccountPlace).mockImplementation(async (value) =>
        syntheticPlace({ id: Number(value), title: `Place ${value}`, version: 2 }),
    )
    vi.mocked(api.batchModerate).mockResolvedValue({
        results: [{ kind: 'edit', id: 42, ok: true }],
    })
    mount('/admin?item=edit-42')
    await screen.findByRole('heading', { name: 'Place 9' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Modify and approve' })).toBeEnabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    // Only edit-43 (baseContentCurrent=false) should carry the Out of date badge.
    await waitFor(() => expect(screen.getAllByText('Out of date')).toHaveLength(1))

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Photo bumped place' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Truly stale place' }))
    const bulk = screen.getByRole('region', { name: 'Bulk actions' })
    vi.useFakeTimers()
    fireEvent.click(within(bulk).getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.batchModerate).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.batchModerate).mock.calls[0]![0]).toEqual([
        { kind: 'edit', id: 42, decision: 'approve' },
    ])
    expect(screen.getByText(/Skipped 1/)).toBeInTheDocument()
})

it('refetches the snapshot verdict when a second photo bumps the detail version between list and detail reads', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits)
        .mockResolvedValueOnce([
            editProposal({
                id: 50,
                markerId: 9,
                markerTitle: 'Second photo bump place',
                baseMarkerVersion: 1,
                currentMarkerVersion: 2,
                baseContentCurrent: true,
            }),
        ])
        .mockResolvedValue([
            editProposal({
                id: 50,
                markerId: 9,
                markerTitle: 'Second photo bump place',
                baseMarkerVersion: 1,
                currentMarkerVersion: 3,
                baseContentCurrent: true,
            }),
        ])
    vi.mocked(privatePlaces.readAccountPlace).mockResolvedValue(
        syntheticPlace({ id: 9, title: 'Place 9', version: 3, reviewStatus: 'APPROVED' }),
    )
    vi.mocked(api.batchModerate).mockResolvedValue({
        results: [{ kind: 'edit', id: 50, ok: true }],
    })
    mount('/admin?item=edit-50')
    await screen.findByRole('heading', { name: 'Place 9' })
    await waitFor(() => expect(api.readEdits).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Modify and approve' })).toBeEnabled()
    expect(screen.queryByText('Out of date')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Second photo bump place' }))
    const bulk = screen.getByRole('region', { name: 'Bulk actions' })
    vi.useFakeTimers()
    fireEvent.click(within(bulk).getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.batchModerate).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.batchModerate).mock.calls[0]![0]).toEqual([
        { kind: 'edit', id: 50, decision: 'approve' },
    ])
})

it('disables approval and keeps rejection available when the underlying marker is REJECTED', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits).mockResolvedValue([
        editProposal({
            id: 51,
            markerId: 9,
            markerTitle: 'Rejected marker place',
            baseMarkerVersion: 1,
            currentMarkerVersion: 2,
            baseContentCurrent: false,
        }),
    ])
    vi.mocked(privatePlaces.readAccountPlace).mockResolvedValue(
        syntheticPlace({ id: 9, title: 'Rejected place', version: 2, reviewStatus: 'REJECTED' }),
    )
    mount('/admin?item=edit-51')
    await screen.findByRole('heading', { name: 'Rejected place' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Modify and approve' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Reject' })).toBeEnabled()
})

it('refetches the detail baseline when a toolbar refresh advances the list version past the cached detail', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits)
        .mockResolvedValueOnce([
            editProposal({
                id: 52,
                markerId: 9,
                markerTitle: 'Toolbar refresh place',
                baseMarkerVersion: 1,
                currentMarkerVersion: 2,
                baseContentCurrent: true,
            }),
        ])
        .mockResolvedValue([
            editProposal({
                id: 52,
                markerId: 9,
                markerTitle: 'Toolbar refresh place',
                baseMarkerVersion: 1,
                currentMarkerVersion: 3,
                baseContentCurrent: true,
            }),
        ])
    vi.mocked(privatePlaces.readAccountPlace)
        .mockResolvedValueOnce(
            syntheticPlace({ id: 9, title: 'Place v2', version: 2, reviewStatus: 'APPROVED' }),
        )
        .mockResolvedValue(
            syntheticPlace({ id: 9, title: 'Place v3', version: 3, reviewStatus: 'APPROVED' }),
        )
    mount('/admin?item=edit-52')
    await screen.findByRole('heading', { name: 'Place v2' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByRole('heading', { name: 'Place v3' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Modify and approve' })).toBeEnabled()
    expect(screen.queryByText('Out of date')).not.toBeInTheDocument()
})

it('keeps approval blocked without falsely labeling stale when a verdict refetch fails, and retries on Refresh', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits)
        .mockResolvedValueOnce([
            editProposal({
                id: 53,
                markerId: 9,
                markerTitle: 'Transient refetch failure place',
                baseMarkerVersion: 1,
                currentMarkerVersion: 2,
                baseContentCurrent: true,
            }),
        ])
        .mockRejectedValueOnce(new Error('network hiccup'))
        .mockResolvedValue([
            editProposal({
                id: 53,
                markerId: 9,
                markerTitle: 'Transient refetch failure place',
                baseMarkerVersion: 1,
                currentMarkerVersion: 3,
                baseContentCurrent: true,
            }),
        ])
    vi.mocked(privatePlaces.readAccountPlace).mockResolvedValue(
        syntheticPlace({ id: 9, title: 'Place v3', version: 3, reviewStatus: 'APPROVED' }),
    )
    mount('/admin?item=edit-53')
    await screen.findByRole('heading', { name: 'Place v3' })
    await waitFor(() => expect(api.readEdits).toHaveBeenCalledTimes(2))
    // Failed refetch must keep Approve disabled WITHOUT tagging the item Out of date
    // or preselecting the stale-proposal shortcut in the Reject panel.
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    expect(screen.queryByText('Out of date')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    expect(
        screen.queryByRole('button', { name: /Proposal is out of date/ }),
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    // Manual Refresh clears the failed check and retries cleanly, enabling Approve once v3 arrives.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(api.readEdits).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
})

it('does not preselect the stale rejection reason when a detail refetch fails while holding cached v2 data', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits)
        .mockResolvedValueOnce([
            editProposal({
                id: 56,
                markerId: 9,
                markerTitle: 'Detail refetch failure place',
                baseMarkerVersion: 1,
                currentMarkerVersion: 2,
                baseContentCurrent: true,
            }),
        ])
        .mockResolvedValue([
            editProposal({
                id: 56,
                markerId: 9,
                markerTitle: 'Detail refetch failure place',
                baseMarkerVersion: 1,
                currentMarkerVersion: 3,
                baseContentCurrent: true,
            }),
        ])
    vi.mocked(privatePlaces.readAccountPlace)
        .mockResolvedValueOnce(
            syntheticPlace({ id: 9, title: 'Place v2', version: 2, reviewStatus: 'APPROVED' }),
        )
        .mockRejectedValueOnce(new Error('detail network blip'))
        .mockResolvedValue(
            syntheticPlace({ id: 9, title: 'Place v3', version: 3, reviewStatus: 'APPROVED' }),
        )
    mount('/admin?item=edit-56')
    await screen.findByRole('heading', { name: 'Place v2' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())

    // Advance the list query alone to v3 so ReviewQueue triggers a detail refetch, which fails
    // while React Query retains the cached v2 baseline data.
    await act(async () => {
        await client.invalidateQueries({
            queryKey: ['private'],
            predicate: (q) => q.queryKey.includes('review'),
        })
    })
    await waitFor(() => expect(privatePlaces.readAccountPlace).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Modify and approve' })).toBeDisabled()
    expect(screen.queryByText('Out of date')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    expect(
        screen.queryByRole('button', { name: /Proposal is out of date/ }),
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    // Manual Refresh succeeds with v3 detail and re-enables approval cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByRole('heading', { name: 'Place v3' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
})

it('refetches an older negative list verdict when detail observes a newer re-approved version', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits)
        .mockResolvedValueOnce([
            editProposal({
                id: 57,
                markerId: 9,
                markerTitle: 'Reapproved after list read',
                baseMarkerVersion: 1,
                currentMarkerVersion: 2,
                baseContentCurrent: false,
            }),
        ])
        .mockResolvedValue([
            editProposal({
                id: 57,
                markerId: 9,
                markerTitle: 'Reapproved after list read',
                baseMarkerVersion: 1,
                currentMarkerVersion: 3,
                baseContentCurrent: true,
            }),
        ])
    vi.mocked(privatePlaces.readAccountPlace).mockResolvedValue(
        syntheticPlace({ id: 9, title: 'Reapproved v3', version: 3, reviewStatus: 'APPROVED' }),
    )
    mount('/admin?item=edit-57')
    await screen.findByRole('heading', { name: 'Reapproved v3' })
    await waitFor(() => expect(api.readEdits).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
    expect(screen.queryByText('Out of date')).not.toBeInTheDocument()
})

it('refetches a cached rejected detail when the list advances to a newer re-approved version', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits)
        .mockResolvedValueOnce([
            editProposal({
                id: 58,
                markerId: 9,
                markerTitle: 'Reapproved after detail read',
                baseMarkerVersion: 1,
                currentMarkerVersion: 2,
                baseContentCurrent: false,
            }),
        ])
        .mockResolvedValue([
            editProposal({
                id: 58,
                markerId: 9,
                markerTitle: 'Reapproved after detail read',
                baseMarkerVersion: 1,
                currentMarkerVersion: 3,
                baseContentCurrent: true,
            }),
        ])
    vi.mocked(privatePlaces.readAccountPlace)
        .mockResolvedValueOnce(
            syntheticPlace({ id: 9, title: 'Rejected v2', version: 2, reviewStatus: 'REJECTED' }),
        )
        .mockResolvedValue(
            syntheticPlace({ id: 9, title: 'Reapproved v3', version: 3, reviewStatus: 'APPROVED' }),
        )
    mount('/admin?item=edit-58')
    await screen.findByRole('heading', { name: 'Rejected v2' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled())

    // Invalidate only the list query so cached detail v2 (REJECTED) faces newer list v3 (true).
    await act(async () => {
        await client.invalidateQueries({
            predicate: (q) => q.queryKey.includes('review'),
        })
    })
    await screen.findByRole('heading', { name: 'Reapproved v3' })
    await waitFor(() => expect(privatePlaces.readAccountPlace).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
    expect(screen.queryByText('Out of date')).not.toBeInTheDocument()
})

it('clears the hidden stale shortcut in an open Reject panel when refresh confirms the proposal is current while preserving free text', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits)
        .mockResolvedValueOnce([
            editProposal({
                id: 59,
                markerId: 9,
                markerTitle: 'Reject panel refresh place',
                baseMarkerVersion: 1,
                currentMarkerVersion: 2,
                baseContentCurrent: false,
            }),
        ])
        .mockResolvedValue([
            editProposal({
                id: 59,
                markerId: 9,
                markerTitle: 'Reject panel refresh place',
                baseMarkerVersion: 1,
                currentMarkerVersion: 3,
                baseContentCurrent: true,
            }),
        ])
    vi.mocked(privatePlaces.readAccountPlace)
        .mockResolvedValueOnce(
            syntheticPlace({ id: 9, title: 'Rejected v2', version: 2, reviewStatus: 'REJECTED' }),
        )
        .mockResolvedValue(
            syntheticPlace({ id: 9, title: 'Reapproved v3', version: 3, reviewStatus: 'APPROVED' }),
        )
    mount('/admin?item=edit-59')
    await screen.findByRole('heading', { name: 'Rejected v2' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled())

    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    const panel = screen.getByRole('region', { name: 'Reject reason' })
    expect(within(panel).getByRole('button', { name: /Proposal is out of date/ })).toHaveAttribute(
        'aria-pressed',
        'true',
    )
    fireEvent.change(within(panel).getByLabelText('Reason (optional)'), {
        target: { value: 'Needs clearer entrance photo' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByRole('heading', { name: 'Reapproved v3' })
    await waitFor(() =>
        expect(
            within(panel).queryByRole('button', { name: /Proposal is out of date/ }),
        ).not.toBeInTheDocument(),
    )
    expect(within(panel).getByLabelText('Reason (optional)')).toHaveValue(
        'Needs clearer entrance photo',
    )

    vi.useFakeTimers()
    fireEvent.click(within(panel).getByRole('button', { name: 'Confirm reject' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.moderate).toHaveBeenLastCalledWith(
        'edits',
        59,
        'reject',
        'zh',
        expect.any(AbortSignal),
        { reason: 'Needs clearer entrance photo' },
    )
})

it('refreshes moderation data on single-item and all-conflict batch 409 so immediate retries send the latest version', async () => {
    vi.mocked(api.readPendingMarkers)
        .mockResolvedValueOnce([pendingMarker({ id: 1, title: 'Conflict v1', version: 1 })])
        .mockResolvedValue([pendingMarker({ id: 1, title: 'Conflict v2', version: 2 })])
    vi.mocked(api.moderate)
        .mockRejectedValueOnce(new ApiError(409, 'stale'))
        .mockResolvedValueOnce(undefined)
    mount()
    await screen.findByRole('heading', { name: 'Conflict v1' })

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.moderate).toHaveBeenNthCalledWith(
        1,
        'markers',
        1,
        'approve',
        'zh',
        expect.any(AbortSignal),
        { reason: undefined, expectedVersion: 1 },
    )
    vi.useRealTimers()
    await screen.findByRole('heading', { name: 'Conflict v2' })

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.moderate).toHaveBeenNthCalledWith(
        2,
        'markers',
        1,
        'approve',
        'zh',
        expect.any(AbortSignal),
        { reason: undefined, expectedVersion: 2 },
    )
    vi.useRealTimers()
})

it('refreshes moderation data when every item in a batch fails with 409 conflict', async () => {
    vi.mocked(api.readPendingMarkers)
        .mockResolvedValueOnce([
            pendingMarker({ id: 1, title: 'Batch A v1', version: 1 }),
            pendingMarker({ id: 2, title: 'Batch B v1', version: 1 }),
        ])
        .mockResolvedValue([
            pendingMarker({ id: 1, title: 'Batch A v2', version: 2 }),
            pendingMarker({ id: 2, title: 'Batch B v2', version: 2 }),
        ])
    vi.mocked(api.batchModerate)
        .mockResolvedValueOnce({
            results: [
                { kind: 'marker', id: 1, ok: false, status: 409, message: 'stale' },
                { kind: 'marker', id: 2, ok: false, status: 409, message: 'stale' },
            ],
        })
        .mockResolvedValueOnce({
            results: [
                { kind: 'marker', id: 1, ok: true },
                { kind: 'marker', id: 2, ok: true },
            ],
        })
    mount()
    await screen.findByRole('heading', { name: 'Batch A v1' })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Batch A v1' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Batch B v1' }))
    const bulk = screen.getByRole('region', { name: 'Bulk actions' })

    vi.useFakeTimers()
    fireEvent.click(within(bulk).getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    vi.useRealTimers()
    await screen.findByRole('heading', { name: 'Batch A v2' })

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Batch A v2' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Batch B v2' }))
    const bulkRetry = screen.getByRole('region', { name: 'Bulk actions' })
    vi.useFakeTimers()
    fireEvent.click(within(bulkRetry).getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.batchModerate).toHaveBeenNthCalledWith(
        2,
        [
            { kind: 'marker', id: 1, decision: 'approve', expectedVersion: 2 },
            { kind: 'marker', id: 2, decision: 'approve', expectedVersion: 2 },
        ],
        expect.any(AbortSignal),
    )
    vi.useRealTimers()
})

it('waits for the conflict refresh to finish before restoring a 409 row so a retry cannot capture the rejected version', async () => {
    let finishRefresh!: (items: api.ReviewMarker[]) => void
    vi.mocked(api.readPendingMarkers)
        .mockResolvedValueOnce([pendingMarker({ id: 1, title: 'Slow refresh v1', version: 1 })])
        .mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finishRefresh = resolve
                }),
        )
    vi.mocked(api.moderate)
        .mockRejectedValueOnce(new ApiError(409, 'stale'))
        .mockResolvedValueOnce(undefined)
    mount()
    await screen.findByRole('heading', { name: 'Slow refresh v1' })

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(screen.getByRole('alert')).toHaveTextContent(
        'The item changed. Review the refreshed list.',
    )
    // While conflict refresh is still in flight, the stale v1 row must not be restored yet.
    expect(screen.queryByRole('heading', { name: 'Slow refresh v1' })).not.toBeInTheDocument()
    vi.useRealTimers()

    await act(async () => {
        finishRefresh([pendingMarker({ id: 1, title: 'Slow refresh v2', version: 2 })])
    })
    await screen.findByRole('heading', { name: 'Slow refresh v2' })

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.moderate).toHaveBeenNthCalledWith(
        2,
        'markers',
        1,
        'approve',
        'zh',
        expect.any(AbortSignal),
        { reason: undefined, expectedVersion: 2 },
    )
    vi.useRealTimers()
})

it('blocks repeat 409 submits in Modify and approve and lets the reviewer reload the refreshed version', async () => {
    vi.mocked(api.readPendingMarkers)
        .mockResolvedValueOnce([pendingMarker({ id: 1, title: 'Original v7', version: 7 })])
        .mockResolvedValue([pendingMarker({ id: 1, title: 'Updated v8', version: 8 })])
    vi.mocked(api.moderate)
        .mockRejectedValueOnce(new ApiError(409, 'stale'))
        .mockResolvedValueOnce(undefined)
    mount()
    await screen.findByRole('heading', { name: 'Original v7' })
    fireEvent.click(screen.getByRole('button', { name: 'Modify and approve' }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Edit based on v7' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve with changes' }))

    await screen.findByText('The item changed. Review the refreshed list.')
    expect(screen.getByRole('button', { name: 'Approve with changes' })).toBeDisabled()
    const reloadButton = screen.getByRole('button', { name: 'Load latest changes' })
    expect(reloadButton).toBeEnabled()

    fireEvent.click(reloadButton)
    expect(screen.getByLabelText('Title')).toHaveValue('Updated v8')
    expect(screen.getByRole('button', { name: 'Approve with changes' })).toBeEnabled()

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Edit based on v8' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve with changes' }))
    await waitFor(() => expect(api.moderate).toHaveBeenCalledTimes(2))
    expect(api.moderate).toHaveBeenNthCalledWith(
        2,
        'markers',
        1,
        'approve',
        'zh',
        expect.any(AbortSignal),
        expect.objectContaining({
            expectedVersion: 8,
            changes: expect.objectContaining({ title: 'Edit based on v8' }),
        }),
    )
})

it('reports unverified edits separately from out-of-date proposals during bulk approval', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits).mockResolvedValue([
        editProposal({
            id: 60,
            markerId: 9,
            markerTitle: 'Failed detail edit',
            baseMarkerVersion: 1,
            currentMarkerVersion: 1,
            baseContentCurrent: true,
        }),
    ])
    vi.mocked(privatePlaces.readAccountPlace).mockRejectedValue(new Error('network blip'))
    mount('/admin?item=edit-60')
    await screen.findByText('This place is unavailable.')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Failed detail edit' }))
    const bulk = screen.getByRole('region', { name: 'Bulk actions' })
    fireEvent.click(within(bulk).getByRole('button', { name: 'Approve' }))

    expect(
        screen.getByText(/Skipped 1 unverified proposals \(refresh to retry\)/),
    ).toBeInTheDocument()
    expect(screen.queryByText(/out-of-date proposals/)).not.toBeInTheDocument()
})

it('keeps the rejected marker version disabled after a failed 409 conflict refresh until a newer version loads', async () => {
    vi.mocked(api.readPendingMarkers)
        .mockResolvedValueOnce([pendingMarker({ id: 1, title: 'Failed refresh v1', version: 1 })])
        .mockRejectedValueOnce(new Error('refresh failed'))
        .mockResolvedValue([pendingMarker({ id: 1, title: 'Refreshed v2', version: 2 })])
    vi.mocked(api.moderate)
        .mockRejectedValueOnce(new ApiError(409, 'stale'))
        .mockResolvedValueOnce(undefined)
    mount()
    await screen.findByRole('heading', { name: 'Failed refresh v1' })

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
    })
    vi.useRealTimers()

    // Cached v1 row is restored after the failed refresh, but all moderation actions stay blocked.
    await screen.findByRole('heading', { name: 'Failed refresh v1' })
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Reject' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Modify and approve' })).toBeDisabled()
    fireEvent.keyDown(window, { key: 'a' })
    fireEvent.keyDown(window, { key: 'r' })
    expect(api.moderate).toHaveBeenCalledTimes(1)

    // Manual Refresh delivers v2, re-enabling actions and submitting expectedVersion: 2.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByRole('heading', { name: 'Refreshed v2' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.moderate).toHaveBeenNthCalledWith(
        2,
        'markers',
        1,
        'approve',
        'zh',
        expect.any(AbortSignal),
        { reason: undefined, expectedVersion: 2 },
    )
    vi.useRealTimers()
})

it('hides Load latest changes in Modify and approve when the 409 refresh fails and retains the rejected version', async () => {
    vi.mocked(api.readPendingMarkers)
        .mockResolvedValueOnce([pendingMarker({ id: 1, title: 'Cached v7', version: 7 })])
        .mockRejectedValueOnce(new Error('refresh failed'))
        .mockResolvedValue([pendingMarker({ id: 1, title: 'Refreshed v8', version: 8 })])
    vi.mocked(api.moderate)
        .mockRejectedValueOnce(new ApiError(409, 'stale'))
        .mockResolvedValueOnce(undefined)
    mount()
    await screen.findByRole('heading', { name: 'Cached v7' })
    fireEvent.click(screen.getByRole('button', { name: 'Modify and approve' }))
    fireEvent.click(screen.getByRole('button', { name: 'Approve with changes' }))

    await screen.findByText('The item changed. Review the refreshed list.')
    expect(screen.getByRole('button', { name: 'Approve with changes' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Load latest changes' })).not.toBeInTheDocument()

    // Once manual Refresh delivers v8, Load latest changes becomes available and updates expectedVersion.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    const reload = await screen.findByRole('button', { name: 'Load latest changes' })
    fireEvent.click(reload)
    expect(screen.getByLabelText('Title')).toHaveValue('Refreshed v8')
    fireEvent.click(screen.getByRole('button', { name: 'Approve with changes' }))
    await waitFor(() => expect(api.moderate).toHaveBeenCalledTimes(2))
    expect(api.moderate).toHaveBeenNthCalledWith(
        2,
        'markers',
        1,
        'approve',
        'zh',
        expect.any(AbortSignal),
        expect.objectContaining({ expectedVersion: 8 }),
    )
})

it('classifies permanently stale proposals (null baseMarkerVersion + baseContentCurrent=false) as out of date even when detail fails', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits).mockResolvedValue([
        editProposal({
            id: 61,
            markerId: 9,
            markerTitle: 'Permanently stale edit',
            baseMarkerVersion: null,
            currentMarkerVersion: 3,
            baseContentCurrent: false,
        }),
    ])
    vi.mocked(privatePlaces.readAccountPlace).mockRejectedValue(new Error('detail unavailable'))
    mount('/admin?item=edit-61')
    await screen.findByText('This place is unavailable.')
    expect(screen.getAllByText('Out of date').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Permanently stale edit' }))
    const bulk = screen.getByRole('region', { name: 'Bulk actions' })
    fireEvent.click(within(bulk).getByRole('button', { name: 'Approve' }))

    expect(screen.getByText(/Skipped 1 out-of-date proposals/)).toBeInTheDocument()
    expect(screen.queryByText(/unverified proposals/)).not.toBeInTheDocument()
})

it('clears a checked v7 marker snapshot on Modify-and-approve 409 so bulk actions cannot resend v7', async () => {
    vi.mocked(api.readPendingMarkers)
        .mockResolvedValueOnce([pendingMarker({ id: 1, title: 'Bulk checked v7', version: 7 })])
        .mockResolvedValue([pendingMarker({ id: 1, title: 'Bulk checked v8', version: 8 })])
    vi.mocked(api.moderate).mockRejectedValueOnce(new ApiError(409, 'stale'))
    mount()
    await screen.findByRole('heading', { name: 'Bulk checked v7' })
    const checkbox = screen.getByRole('checkbox', { name: 'Select Bulk checked v7' })
    fireEvent.click(checkbox)
    expect(checkbox).toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: 'Modify and approve' }))
    fireEvent.click(screen.getByRole('button', { name: 'Approve with changes' }))
    await screen.findByText('The item changed. Review the refreshed list.')
    await screen.findByRole('heading', { name: 'Bulk checked v8' })

    expect(screen.getByRole('checkbox', { name: 'Select Bulk checked v8' })).not.toBeChecked()
    expect(screen.queryByRole('region', { name: 'Bulk actions' })).not.toBeInTheDocument()
})

it('treats an explicit baseMarkerVersion=null 0013 edit as permanently stale immediately and across remount', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits).mockResolvedValue([
        editProposal({
            id: 62,
            markerId: 9,
            markerTitle: 'Legacy null-base 0013 edit',
            baseMarkerVersion: null,
        }),
    ])
    const first = mount('/admin?item=edit-62')
    await screen.findByRole('heading', { name: 'Current place title' }, { timeout: 1000 })
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Modify and approve' })).toBeDisabled()
    expect(screen.getAllByText('Out of date').length).toBeGreaterThan(0)
    first.unmount()

    // Remounting Review (leaving and coming back) must still treat explicit null as permanently stale.
    mount('/admin?item=edit-62')
    await screen.findByRole('heading', { name: 'Current place title' }, { timeout: 1000 })
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Modify and approve' })).toBeDisabled()
    expect(screen.getAllByText('Out of date').length).toBeGreaterThan(0)
    expect(api.moderate).not.toHaveBeenCalled()
})

it('blocks retrying a legacy edit without baseMarkerVersion after a 409 and failed refresh until refresh succeeds', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits)
        .mockResolvedValueOnce([
            editProposal({
                id: 63,
                markerId: 9,
                markerTitle: 'Legacy omitted-base edit',
                baseMarkerVersion: undefined,
            }),
        ])
        .mockRejectedValueOnce(new Error('list refresh failed'))
        .mockResolvedValue([
            editProposal({
                id: 63,
                markerId: 9,
                markerTitle: 'Legacy omitted-base edit refreshed',
                baseMarkerVersion: undefined,
            }),
        ])
    vi.mocked(api.moderate)
        .mockRejectedValueOnce(new ApiError(409, 'stale'))
        .mockResolvedValueOnce(undefined)
    mount('/admin?item=edit-63')
    await screen.findByRole('heading', { name: 'Current place title' }, { timeout: 1000 })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled(), {
        timeout: 1000,
    })

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
    })
    vi.useRealTimers()

    // Conflict refresh failed, so the cached legacy edit must remain blocked from retry/bulk.
    await screen.findByRole('heading', { name: 'Current place title' }, { timeout: 1000 })
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Modify and approve' })).toBeDisabled()
    fireEvent.keyDown(window, { key: 'a' })
    expect(api.moderate).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Legacy omitted-base edit' }))
    const bulk = screen.getByRole('region', { name: 'Bulk actions' })
    fireEvent.click(within(bulk).getByRole('button', { name: 'Approve' }))
    expect(api.batchModerate).not.toHaveBeenCalled()

    // Manual Refresh succeeds, updating listSuccessGeneration and re-enabling approval.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled(), {
        timeout: 1500,
    })
})

it('cancels a queued bulk Approve for v7 if an in-flight Modify and approve returns 409 during the undo window', async () => {
    vi.mocked(api.readPendingMarkers)
        .mockResolvedValueOnce([pendingMarker({ id: 1, title: 'Queued conflict v7', version: 7 })])
        .mockResolvedValue([pendingMarker({ id: 1, title: 'Queued conflict v8', version: 8 })])
    let rejectModify!: (reason: unknown) => void
    vi.mocked(api.moderate).mockImplementationOnce(
        () =>
            new Promise<void>((_, reject) => {
                rejectModify = reject
            }),
    )
    mount()
    await screen.findByRole('heading', { name: 'Queued conflict v7' })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Queued conflict v7' }))

    vi.useFakeTimers()
    try {
        // Start Modify and approve (stays in flight)
        fireEvent.click(screen.getByRole('button', { name: 'Modify and approve' }))
        fireEvent.click(screen.getByRole('button', { name: 'Approve with changes' }))
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0)
        })
        expect(api.moderate).toHaveBeenCalledTimes(1)

        // Schedule bulk Approve while Modify and approve is still in flight
        const bulk = screen.getByRole('region', { name: 'Bulk actions' })
        fireEvent.click(within(bulk).getByRole('button', { name: 'Approve' }))

        // 409 arrives inside the 5s undo window and must cancel the queued v7 bulk entry.
        await act(async () => {
            rejectModify(new ApiError(409, 'stale'))
            await vi.advanceTimersByTimeAsync(0)
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5000)
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0)
        })
    } finally {
        vi.useRealTimers()
    }

    expect(api.batchModerate).not.toHaveBeenCalled()
    await screen.findByRole('heading', { name: 'Queued conflict v8' })
})

it('does not cancel a queued bulk Reject for an edit when an in-flight Modify and approve returns 409', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits).mockResolvedValue([
        editProposal({
            id: 70,
            markerId: 9,
            markerTitle: 'Edit reject survives approve 409',
            baseMarkerVersion: 2,
            currentMarkerVersion: 2,
            baseContentCurrent: true,
        }),
    ])
    vi.mocked(privatePlaces.readAccountPlace).mockResolvedValue(
        syntheticPlace({ id: 9, title: 'Place 9', version: 2 }),
    )
    let rejectModify!: (reason: unknown) => void
    vi.mocked(api.moderate).mockImplementationOnce(
        () =>
            new Promise<void>((_, reject) => {
                rejectModify = reject
            }),
    )
    vi.mocked(api.batchModerate).mockResolvedValue({
        results: [{ kind: 'edit', id: 70, ok: true }],
    })
    mount('/admin?item=edit-70')
    await screen.findByRole('heading', { name: 'Place 9' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
    fireEvent.click(
        screen.getByRole('checkbox', { name: 'Select Edit reject survives approve 409' }),
    )

    vi.useFakeTimers()
    try {
        fireEvent.click(screen.getByRole('button', { name: 'Modify and approve' }))
        fireEvent.click(screen.getByRole('button', { name: 'Approve with changes' }))
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0)
        })
        expect(api.moderate).toHaveBeenCalledTimes(1)

        // Queue a bulk Reject for the same edit while Modify and approve is in flight.
        const bulk = screen.getByRole('region', { name: 'Bulk actions' })
        fireEvent.click(within(bulk).getByRole('button', { name: 'Reject' }))
        fireEvent.change(within(bulk).getByLabelText('Shared reason (optional)'), {
            target: { value: 'Stale proposal' },
        })
        fireEvent.click(within(bulk).getByRole('button', { name: 'Confirm reject' }))

        // Approval 409 must NOT discard the valid queued edit rejection.
        await act(async () => {
            rejectModify(new ApiError(409, 'stale'))
            await vi.advanceTimersByTimeAsync(0)
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5000)
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0)
        })
    } finally {
        vi.useRealTimers()
    }

    expect(api.batchModerate).toHaveBeenCalledWith(
        [{ kind: 'edit', id: 70, decision: 'reject', reason: 'Stale proposal' }],
        expect.any(AbortSignal),
    )
})

it('prunes unsent chunks of an already-sending 51-item batch when item 51 conflicts before chunk 2 dispatches', async () => {
    const fiftyOne: ReviewItem[] = Array.from({ length: 51 }, (_, index) =>
        markerItem(
            pendingMarker({
                id: index + 1,
                title: `Chunked item ${index + 1}`,
                version: 7,
            }),
        ),
    )
    const sentBatches: api.BatchRequestItem[][] = []
    let releaseChunk1!: () => void
    vi.mocked(api.batchModerate).mockImplementation(async (items) => {
        sentBatches.push(items)
        if (sentBatches.length === 1) {
            await new Promise<void>((resolve) => {
                releaseChunk1 = resolve
            })
        }
        return {
            results: items.map(({ id, kind }) => ({ id, kind, ok: true })),
        }
    })
    const restored: ReviewItem[] = []
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: (fn) => fn(new AbortController().signal),
            isCurrent: () => true,
            language: 'zh',
            onRestore: (items) => restored.push(...items),
            onCommit: () => undefined,
        })
        return null
    }
    render(<Host />)

    await act(async () => {
        queueApi.schedule({ items: fiftyOne, batch: true, decision: 'approve' })
        queueApi.flush(false)
        await Promise.resolve()
    })
    expect(sentBatches).toHaveLength(1)
    expect(sentBatches[0]).toHaveLength(50)

    // Item 51 conflicts while chunk 1 (items 1..50) is still in flight; chunk 2 must NOT dispatch.
    await act(async () => {
        queueApi.cancelConflicted((item) => item.id === 51)
        releaseChunk1()
        await Promise.resolve()
    })
    await waitFor(() => expect(queueApi.entries[0]?.status).toBe('done'))

    expect(sentBatches).toHaveLength(1)
    expect(restored.map((item) => item.id)).toEqual([51])
    expect(queueApi.entries[0]?.summary?.skippedUnverified).toBe(1)
})

it('prunes items from chunk 1 as well as chunk 2 when cancelConflicted arrives while waiting for the session lock', async () => {
    const fiftyOne: ReviewItem[] = Array.from({ length: 51 }, (_, index) =>
        markerItem(
            pendingMarker({
                id: index + 1,
                title: `Locked item ${index + 1}`,
                version: 7,
            }),
        ),
    )
    const sentIds: number[] = []
    vi.mocked(api.batchModerate).mockImplementation(async (items) => {
        sentIds.push(...items.map((item) => item.id))
        return {
            results: items.map(({ id, kind }) => ({ id, kind, ok: true })),
        }
    })
    let releaseLock!: () => void
    const lock = new Promise<void>((resolve) => {
        releaseLock = resolve
    })
    const restored: ReviewItem[] = []
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: async (fn) => {
                await lock
                return fn(new AbortController().signal)
            },
            isCurrent: () => true,
            language: 'zh',
            onRestore: (items) => restored.push(...items),
            onCommit: () => undefined,
        })
        return null
    }
    render(<Host />)

    await act(async () => {
        queueApi.schedule({ items: fiftyOne, batch: true, decision: 'approve' })
        queueApi.flush(false)
        await Promise.resolve()
    })
    expect(sentIds).toEqual([])

    // Cancel item 1 (chunk 1) and item 51 (chunk 2) before the session lock releases.
    await act(async () => {
        queueApi.cancelConflicted((item) => item.id === 1 || item.id === 51)
        releaseLock()
        await Promise.resolve()
    })
    await waitFor(() => expect(queueApi.entries[0]?.status).toBe('done'))

    expect(sentIds).not.toContain(1)
    expect(sentIds).not.toContain(51)
    expect(sentIds).toHaveLength(49)
    expect(restored.map((item) => item.id)).toEqual([1, 51])
})

it('stays under Fetch keepalive byte budget on pagehide for oversized 50-item Chinese rejections and retains overflow items', async () => {
    const fifty: ReviewItem[] = Array.from({ length: 50 }, (_, index) =>
        markerItem(
            pendingMarker({
                id: index + 1,
                title: `Oversized reject ${index + 1}`,
                version: 7,
            }),
        ),
    )
    const longChineseReason = '不'.repeat(414)
    const fetcher = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        const items = JSON.parse(String(init.body)).items as api.BatchRequestItem[]
        return new Response(
            JSON.stringify({
                results: items.map(({ id, kind }) => ({ id, kind, ok: true })),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
    })
    vi.stubGlobal('fetch', fetcher)
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: (fn) => fn(new AbortController().signal),
            isCurrent: () => true,
            language: 'zh',
            onRestore: () => undefined,
            onCommit: () => undefined,
        })
        return null
    }
    render(<Host />)

    await act(async () => {
        queueApi.schedule({
            items: fifty,
            batch: true,
            decision: 'reject',
            reason: longChineseReason,
        })
    })

    // beforeunload warns when pending keepalive payload exceeds the 60 KB safety budget.
    const unload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)

    // pagehide flushes only what fits within KEEPALIVE_BYTE_BUDGET and holds the reservation
    // through response body completion (not just response headers).
    let finishBody!: () => void
    fetcher.mockImplementationOnce(async (_url: string, init: RequestInit) => {
        const items = JSON.parse(String(init.body)).items as api.BatchRequestItem[]
        const payload = JSON.stringify({
            results: items.map(({ id, kind }) => ({ id, kind, ok: true })),
        })
        return {
            ok: true,
            status: 200,
            text: () =>
                new Promise<string>((resolve) => {
                    finishBody = () => resolve(payload)
                }),
        }
    })
    await act(async () => {
        window.dispatchEvent(new Event('pagehide'))
        await Promise.resolve()
    })
    const encoder = new TextEncoder()
    const byteSizes = fetcher.mock.calls.map(
        ([, init]) => encoder.encode(String(init.body)).byteLength,
    )
    const totalKeepaliveBytes = byteSizes.reduce((sum, n) => sum + n, 0)
    const flushedCount = fetcher.mock.calls
        .map(([, init]) => JSON.parse(String(init.body)).items.length as number)
        .reduce((sum, n) => sum + n, 0)
    expect(flushedCount).toBeGreaterThan(0)
    expect(flushedCount).toBeLessThan(50)
    expect(totalKeepaliveBytes).toBeLessThanOrEqual(KEEPALIVE_BYTE_BUDGET)
    expect(queueApi.entries).toHaveLength(1)
    expect(queueApi.entries[0]!.status).toBe('pending')
    expect(queueApi.entries[0]!.items).toHaveLength(50 - flushedCount)

    // Headers already arrived, but response body is still streaming: a second beforeunload
    // STILL warns and a second pagehide does NOT reset the budget or dispatch over-budget requests.
    const secondUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(secondUnload)
    expect(secondUnload.defaultPrevented).toBe(true)

    const callsBeforeSecondHide = fetcher.mock.calls.length
    await act(async () => {
        window.dispatchEvent(new Event('pagehide'))
    })
    expect(fetcher.mock.calls).toHaveLength(callsBeforeSecondHide)
    expect(queueApi.entries).toHaveLength(1)
    expect(queueApi.entries[0]!.items).toHaveLength(50 - flushedCount)

    // Once the response body finishes, the in-flight bytes are released so a later pagehide
    // can flush the remaining overflow items cleanly.
    await act(async () => {
        finishBody()
        await Promise.resolve()
        await Promise.resolve()
    })
    await act(async () => {
        window.dispatchEvent(new Event('pagehide'))
        await Promise.resolve()
        await Promise.resolve()
    })
    expect(fetcher.mock.calls.length).toBeGreaterThan(callsBeforeSecondHide)
    await waitFor(() => expect(queueApi.entries[0]?.status).toBe('done'))
    expect(queueApi.entries[0]?.summary?.ok).toBe(50)
})

it('warns on beforeunload, flushes lock-waiting sending items on pagehide, and merges keepalive + normal summaries', async () => {
    const fifty: ReviewItem[] = Array.from({ length: 50 }, (_, index) =>
        markerItem(
            pendingMarker({
                id: index + 1,
                title: `Locked unload ${index + 1}`,
                version: 7,
            }),
        ),
    )
    const longChineseReason = '不'.repeat(414)
    const fetcher = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        const items = JSON.parse(String(init.body)).items as api.BatchRequestItem[]
        return new Response(
            JSON.stringify({
                results: items.map(({ id, kind }) => ({ id, kind, ok: true })),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
    })
    vi.stubGlobal('fetch', fetcher)
    const normalSentIds: number[] = []
    const committedIds: number[] = []
    vi.mocked(api.batchModerate).mockImplementation(async (items) => {
        normalSentIds.push(...items.map((item) => item.id))
        return {
            results: items.map(({ id, kind }) => ({ id, kind, ok: true })),
        }
    })
    let releaseLock!: () => void
    const lock = new Promise<void>((resolve) => {
        releaseLock = resolve
    })
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: async (fn) => {
                await lock
                return fn(new AbortController().signal)
            },
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: () => undefined,
            onCommit: (items) => {
                committedIds.push(...items.map((item) => item.id))
            },
        })
        return null
    }
    render(<Host />)

    // Transition the entry to `sending` while waiting behind the held session lock (0 dispatched).
    await act(async () => {
        queueApi.schedule({
            items: fifty,
            batch: true,
            decision: 'reject',
            reason: longChineseReason,
        })
        queueApi.flush(false)
        await Promise.resolve()
    })
    expect(queueApi.entries[0]!.status).toBe('sending')
    expect(normalSentIds).toEqual([])

    const unload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)

    await act(async () => {
        window.dispatchEvent(new Event('pagehide'))
        await Promise.resolve()
        await Promise.resolve()
    })
    const keepaliveIds = fetcher.mock.calls.flatMap(([, init]) =>
        (JSON.parse(String(init.body)).items as api.BatchRequestItem[]).map((item) => item.id),
    )
    expect(keepaliveIds.length).toBeGreaterThan(0)
    expect(keepaliveIds.length).toBeLessThan(50)

    // If the page survives and the session lock releases, only the remaining overflow items
    // dispatch via normal batchModerate, and the merged summary reports all 50 successes.
    await act(async () => {
        releaseLock()
        await Promise.resolve()
    })
    await waitFor(() => expect(queueApi.entries[0]?.status).toBe('done'))
    expect([...keepaliveIds, ...normalSentIds]).toHaveLength(50)
    expect(new Set([...keepaliveIds, ...normalSentIds]).size).toBe(50)
    expect(queueApi.entries[0]?.summary?.ok).toBe(50)
    expect(new Set(committedIds).size).toBe(50)
})

it('keeps beforeunload and pagehide handlers active after unmount until a lock-waiting flush drains', async () => {
    const fifty: ReviewItem[] = Array.from({ length: 50 }, (_, index) =>
        markerItem(
            pendingMarker({
                id: index + 1,
                title: `Unmounted unload ${index + 1}`,
                version: 7,
            }),
        ),
    )
    const longChineseReason = '不'.repeat(414)
    const fetcher = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        const items = JSON.parse(String(init.body)).items as api.BatchRequestItem[]
        return new Response(
            JSON.stringify({
                results: items.map(({ id, kind }) => ({ id, kind, ok: true })),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
    })
    vi.stubGlobal('fetch', fetcher)
    let releaseLock!: () => void
    const lock = new Promise<void>((resolve) => {
        releaseLock = resolve
    })
    vi.mocked(api.batchModerate).mockResolvedValue({ results: [] })
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: async (fn) => {
                await lock
                return fn(new AbortController().signal)
            },
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: () => undefined,
            onCommit: () => undefined,
        })
        return null
    }
    const view = render(<Host />)

    await act(async () => {
        queueApi.schedule({
            items: fifty,
            batch: true,
            decision: 'reject',
            reason: longChineseReason,
        })
    })
    // Unmount (e.g., navigating from Review to Users) starts flush(false), which awaits the lock.
    view.unmount()

    const unload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)

    await act(async () => {
        window.dispatchEvent(new Event('pagehide'))
        await Promise.resolve()
        await Promise.resolve()
    })
    expect(fetcher).toHaveBeenCalled()
    expect(fetcher.mock.calls[0]![1]).toEqual(
        expect.objectContaining({
            headers: expect.objectContaining({ 'X-Lycoris-Actor': 'A' }),
        }),
    )

    // Release the lock so the unmounted flush drains and detaches its window listeners.
    await act(async () => {
        releaseLock()
        await Promise.resolve()
        await Promise.resolve()
    })
})

it('dismisses an open v7 Reject panel when Modify and approve opens and blocks stale v7 rejection after 409', async () => {
    vi.mocked(api.readPendingMarkers)
        .mockResolvedValueOnce([pendingMarker({ id: 1, title: 'Dual panel v7', version: 7 })])
        .mockResolvedValue([pendingMarker({ id: 1, title: 'Dual panel v8', version: 8 })])
    vi.mocked(api.moderate).mockRejectedValueOnce(new ApiError(409, 'stale'))
    mount()
    await screen.findByRole('heading', { name: 'Dual panel v7' })

    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    expect(screen.getByRole('region', { name: 'Reject reason' })).toBeInTheDocument()

    // Opening Modify and approve dismisses the v7 Reject panel so it cannot keep a stale v7 capture.
    fireEvent.click(screen.getByRole('button', { name: 'Modify and approve' }))
    expect(screen.queryByRole('region', { name: 'Reject reason' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Approve with changes' }))
    await screen.findByText('The item changed. Review the refreshed list.')
    await screen.findByRole('heading', { name: 'Dual panel v8' })

    // Reopening Reject now captures v8 cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    vi.useFakeTimers()
    try {
        fireEvent.click(screen.getByRole('button', { name: 'Confirm reject' }))
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5000)
        })
    } finally {
        vi.useRealTimers()
    }
    expect(api.moderate).toHaveBeenLastCalledWith(
        'markers',
        1,
        'reject',
        'zh',
        expect.any(AbortSignal),
        { reason: '', expectedVersion: 8 },
    )
})

it('does not trigger background detail reads for unselected permanently stale edits', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'Selected marker' }),
    ])
    vi.mocked(api.readEdits).mockResolvedValue([
        editProposal({
            id: 80,
            markerId: 801,
            markerTitle: 'Perm stale 1',
            baseMarkerVersion: null,
            baseContentCurrent: false,
        }),
        editProposal({
            id: 81,
            markerId: 802,
            markerTitle: 'Perm stale 2',
            baseMarkerVersion: null,
        }),
    ])
    mount('/admin?item=marker-1')
    await screen.findByRole('heading', { name: 'Selected marker' })
    expect(screen.getAllByText('Out of date')).toHaveLength(2)
    expect(privatePlaces.readAccountPlace).not.toHaveBeenCalled()
})

it('disables an already-open Modify and approve form if a refresh reports the underlying marker REJECTED', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits)
        .mockResolvedValueOnce([
            editProposal({
                id: 54,
                markerId: 9,
                markerTitle: 'Open editor place',
                baseMarkerVersion: 1,
                currentMarkerVersion: 1,
                baseContentCurrent: true,
            }),
        ])
        .mockResolvedValue([
            editProposal({
                id: 54,
                markerId: 9,
                markerTitle: 'Open editor place',
                baseMarkerVersion: 1,
                currentMarkerVersion: 2,
                baseContentCurrent: false,
            }),
        ])
    vi.mocked(privatePlaces.readAccountPlace)
        .mockResolvedValueOnce(
            syntheticPlace({
                id: 9,
                title: 'Open editor place',
                version: 1,
                reviewStatus: 'APPROVED',
            }),
        )
        .mockResolvedValue(
            syntheticPlace({
                id: 9,
                title: 'Open editor place',
                version: 2,
                reviewStatus: 'REJECTED',
            }),
        )
    mount('/admin?item=edit-54')
    await screen.findByRole('heading', { name: 'Open editor place' })
    await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Modify and approve' })).toBeEnabled(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Modify and approve' }))
    const submitButton = await screen.findByRole('button', { name: 'Approve with changes' })
    expect(submitButton).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Approve with changes' })).toBeDisabled(),
    )
})

it('loads and enables approval for an edit targeting imported marker ID 0 through the real readAccountPlace parser', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits).mockResolvedValue([
        editProposal({
            id: 55,
            markerId: 0,
            markerTitle: 'Imported marker zero',
            baseMarkerVersion: 1,
            currentMarkerVersion: 1,
            baseContentCurrent: true,
        }),
    ])
    vi.mocked(privatePlaces.readAccountPlace).mockRestore()
    const fetcher = vi
        .fn()
        .mockResolvedValue(
            new Response(
                JSON.stringify(
                    syntheticPlace({ id: 0, title: 'Imported marker zero', version: 1 }),
                ),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
        )
    vi.stubGlobal('fetch', fetcher)
    try {
        mount('/admin?item=edit-55')
        await screen.findByRole('heading', { name: 'Imported marker zero' })
        await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
        expect(fetcher).toHaveBeenCalledWith(
            '/api/markers/0?lang=zh',
            expect.objectContaining({ credentials: 'include', cache: 'no-store' }),
        )
    } finally {
        vi.unstubAllGlobals()
    }
})

it('translates stored shortcut reasons in the moderation timeline', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits).mockResolvedValue([editProposal()])
    vi.mocked(api.readModerationEvents).mockResolvedValue({
        page: 0,
        size: 20,
        totalPages: 1,
        totalElements: 1,
        items: [
            {
                id: 1,
                createdAt: '2026-10-18T06:50:15Z',
                actorUsername: 'erin',
                actorPublicId: 'E',
                action: 'reject',
                targetKind: 'edit',
                targetId: 40,
                markerId: 9,
                markerTitle: 'Current place title',
                targetLabel: null,
                note: 'Information is inaccurate · typo',
            },
        ],
    })
    mount('/admin?item=edit-40', 'zh')
    const timeline = await screen.findByRole('region', { name: '审核记录' })
    expect(await within(timeline).findByText('信息不准确 · typo')).toBeInTheDocument()
})

it('treats unreadable or empty HTTP 200 keepalive batch responses as unconfirmed failures instead of success', async () => {
    const twoItems: ReviewItem[] = [
        markerItem(pendingMarker({ id: 1, title: 'Unreadable 1', version: 3 })),
        markerItem(pendingMarker({ id: 2, title: 'Unreadable 2', version: 4 })),
    ]
    const fetcher = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: () => Promise.reject(new Error('stream interrupted')),
    })
    vi.stubGlobal('fetch', fetcher)
    const committed: ReviewItem[] = []
    const restored: ReviewItem[] = []
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: (fn) => fn(new AbortController().signal),
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: (items) => restored.push(...items),
            onCommit: (items) => {
                committed.push(...items)
            },
        })
        return null
    }
    try {
        render(<Host />)
        await act(async () => {
            queueApi.schedule({ items: twoItems, batch: true, decision: 'approve' })
        })
        await act(async () => {
            window.dispatchEvent(new Event('pagehide'))
            await Promise.resolve()
            await Promise.resolve()
        })
        await waitFor(() => expect(queueApi.entries[0]?.status).toBe('done'))
        expect(queueApi.entries[0]?.summary?.ok).toBe(0)
        expect(queueApi.entries[0]?.summary?.failed).toBe(2)
        expect(committed).toEqual([])
        expect(restored.map((item) => item.id)).toEqual([1, 2])
    } finally {
        vi.unstubAllGlobals()
    }
})

it('reconciles prior keepalive outcomes when cancelConflicted prunes the last retained item of a partial batch', async () => {
    const fortySix: ReviewItem[] = Array.from({ length: 46 }, (_, index) =>
        markerItem(
            pendingMarker({
                id: index + 1,
                title: `Partial batch ${index + 1}`,
                version: 7,
            }),
        ),
    )
    const longChineseReason = '不'.repeat(414)
    const fetcher = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        const items = JSON.parse(String(init.body)).items as api.BatchRequestItem[]
        return new Response(
            JSON.stringify({
                results: items.map(({ id, kind }) =>
                    id === 10
                        ? { id, kind, ok: false, status: 409, message: 'stale version' }
                        : { id, kind, ok: true },
                ),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
    })
    vi.stubGlobal('fetch', fetcher)
    const committed: number[] = []
    const conflicted: number[] = []
    const restored: number[] = []
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: (fn) => fn(new AbortController().signal),
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: (items) => restored.push(...items.map((item) => item.id)),
            onCommit: (items) => {
                committed.push(...items.map((item) => item.id))
            },
            onConflict: (items) => {
                conflicted.push(...items.map((item) => item.id))
            },
        })
        return null
    }
    try {
        render(<Host />)
        await act(async () => {
            queueApi.schedule({
                items: fortySix,
                batch: true,
                decision: 'reject',
                reason: longChineseReason,
            })
        })
        await act(async () => {
            window.dispatchEvent(new Event('pagehide'))
            await Promise.resolve()
            await Promise.resolve()
        })
        const retainedIds = queueApi.entries[0]?.items.map((item) => item.id) ?? []
        expect(retainedIds.length).toBeGreaterThan(0)
        expect(retainedIds.length).toBeLessThan(46)
        const keptAliveCount = 46 - retainedIds.length

        // Pruning every remaining unsent item must still reconcile the keepalive batch outcomes.
        await act(async () => {
            queueApi.cancelConflicted((item) => retainedIds.includes(item.id))
            await Promise.resolve()
            await Promise.resolve()
        })
        await waitFor(() => expect(queueApi.entries[0]?.status).toBe('done'))
        expect(queueApi.entries[0]?.summary?.ok).toBe(keptAliveCount - 1)
        expect(queueApi.entries[0]?.summary?.failed).toBe(1)
        expect(queueApi.entries[0]?.summary?.skippedUnverified).toBe(retainedIds.length)
        expect(committed).toHaveLength(keptAliveCount - 1)
        expect(conflicted).toEqual([10])
        expect(restored).toEqual(expect.arrayContaining([...retainedIds, 10]))
    } finally {
        vi.unstubAllGlobals()
    }
})

it('aggregates unsent bytes across overlapping unmounted and mounted queues in beforeunload', async () => {
    const fortyFive: ReviewItem[] = Array.from({ length: 45 }, (_, index) =>
        markerItem(
            pendingMarker({
                id: index + 1,
                title: `Overlap A ${index + 1}`,
                version: 7,
            }),
        ),
    )
    const oneMore: ReviewItem[] = [
        markerItem(pendingMarker({ id: 99, title: 'Overlap B 1', version: 7 })),
    ]
    const longChineseReason = '不'.repeat(414)
    let releaseLock!: () => void
    const lock = new Promise<void>((resolve) => {
        releaseLock = resolve
    })
    vi.mocked(api.batchModerate).mockImplementation(async (items) => ({
        results: items.map(({ id, kind }) => ({ id, kind, ok: true })),
    }))
    let queueA!: ReturnType<typeof useUndoQueue>
    let queueB!: ReturnType<typeof useUndoQueue>
    function HostA() {
        queueA = useUndoQueue({
            run: async (fn) => {
                await lock
                return fn(new AbortController().signal)
            },
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: () => undefined,
            onCommit: () => undefined,
        })
        return null
    }
    function HostB() {
        queueB = useUndoQueue({
            run: (fn) => fn(new AbortController().signal),
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: () => undefined,
            onCommit: () => undefined,
        })
        return null
    }

    const viewA = render(<HostA />)
    await act(async () => {
        queueA.schedule({
            items: fortyFive,
            batch: true,
            decision: 'reject',
            reason: longChineseReason,
        })
    })
    // Queue A alone fits under 60,000 bytes (~58.8 KB).
    const beforeSingle = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(beforeSingle)
    expect(beforeSingle.defaultPrevented).toBe(false)

    // Unmount Queue A while it waits behind the session lock, then mount Queue B with another ~1.5 KB.
    viewA.unmount()
    const viewB = render(<HostB />)
    await act(async () => {
        queueB.schedule({
            items: oneMore,
            batch: true,
            decision: 'reject',
            reason: longChineseReason,
        })
    })
    const combinedUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(combinedUnload)
    expect(combinedUnload.defaultPrevented).toBe(true)

    // Cleanup lock so unmounted Queue A drains and unregisters cleanly.
    viewB.unmount()
    await act(async () => {
        releaseLock()
        await Promise.resolve()
        await Promise.resolve()
    })
})

it('immediately reconciles a failed keepalive for a lock-waiting single decision without waiting for the session lock', async () => {
    const singleItem = markerItem(pendingMarker({ id: 77, title: 'Locked single', version: 5 }))
    const fetcher = vi
        .fn()
        .mockResolvedValueOnce(new Response('service unavailable', { status: 503 }))
    vi.stubGlobal('fetch', fetcher)
    let releaseLock!: () => void
    const lock = new Promise<void>((resolve) => {
        releaseLock = resolve
    })
    const restored: number[] = []
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: async (fn) => {
                await lock
                return fn(new AbortController().signal)
            },
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: (items) => restored.push(...items.map((item) => item.id)),
            onCommit: () => undefined,
        })
        return null
    }
    try {
        render(<Host />)
        await act(async () => {
            queueApi.schedule({ items: [singleItem], decision: 'approve' })
            queueApi.flush(false)
            await Promise.resolve()
        })
        expect(queueApi.entries[0]?.status).toBe('sending')

        // Keepalive receives HTTP 503 while the session lock is STILL held.
        await act(async () => {
            window.dispatchEvent(new Event('pagehide'))
            await Promise.resolve()
            await Promise.resolve()
        })
        await waitFor(() => expect(queueApi.entries[0]?.status).toBe('failed'))
        expect(restored).toEqual([77])

        // Releasing the unrelated session lock later must NOT send a duplicate request or drop the failed entry.
        await act(async () => {
            releaseLock()
            await Promise.resolve()
            await Promise.resolve()
        })
        expect(api.moderate).not.toHaveBeenCalled()
        expect(queueApi.entries[0]?.status).toBe('failed')
        expect(restored).toEqual([77])
    } finally {
        vi.unstubAllGlobals()
    }
})

it('detaches unmounted pagehide and beforeunload listeners as soon as the final normal chunk dispatches', async () => {
    const items: ReviewItem[] = [
        markerItem(pendingMarker({ id: 1, title: 'Early detach 1', version: 2 })),
        markerItem(pendingMarker({ id: 2, title: 'Early detach 2', version: 2 })),
    ]
    let releaseLock!: () => void
    const lock = new Promise<void>((resolve) => {
        releaseLock = resolve
    })
    let resolveHttp!: (value: { results: api.BatchResult[] }) => void
    vi.mocked(api.batchModerate).mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                resolveHttp = resolve
            }),
    )
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: async (fn) => {
                await lock
                return fn(new AbortController().signal)
            },
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: () => undefined,
            onCommit: () => undefined,
        })
        return null
    }
    try {
        const view = render(<Host />)
        await act(async () => {
            queueApi.schedule({ items, batch: true, decision: 'approve' })
        })
        view.unmount()

        // While still waiting for the session lock, neither listener has detached.
        expect(removeSpy.mock.calls.filter(([type]) => type === 'pagehide')).toHaveLength(0)
        expect(removeSpy.mock.calls.filter(([type]) => type === 'beforeunload')).toHaveLength(0)

        // Release the lock so the final normal chunk dispatches, while its HTTP response stays pending.
        await act(async () => {
            releaseLock()
            await Promise.resolve()
            await Promise.resolve()
        })
        expect(api.batchModerate).toHaveBeenCalledTimes(1)
        expect(removeSpy.mock.calls.filter(([type]) => type === 'pagehide')).toHaveLength(1)
        expect(removeSpy.mock.calls.filter(([type]) => type === 'beforeunload')).toHaveLength(1)

        // Resolving the HTTP response later must not detach a second time.
        await act(async () => {
            resolveHttp({
                results: items.map(({ id, kind }) => ({ id, kind, ok: true })),
            })
            await Promise.resolve()
            await Promise.resolve()
        })
        expect(removeSpy.mock.calls.filter(([type]) => type === 'pagehide')).toHaveLength(1)
        expect(removeSpy.mock.calls.filter(([type]) => type === 'beforeunload')).toHaveLength(1)
    } finally {
        removeSpy.mockRestore()
    }
})

it('immediately restores non-conflict failed items in a mixed keepalive batch while onCommit refresh waits behind the session lock', async () => {
    const items: ReviewItem[] = [
        markerItem(pendingMarker({ id: 1, title: 'Mixed ok', version: 3 })),
        markerItem(pendingMarker({ id: 2, title: 'Mixed 503', version: 3 })),
    ]
    const fetcher = vi.fn().mockResolvedValueOnce(
        new Response(
            JSON.stringify({
                results: [
                    { id: 1, kind: 'marker', ok: true },
                    { id: 2, kind: 'marker', ok: false, status: 503, message: 'unavailable' },
                ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    )
    vi.stubGlobal('fetch', fetcher)
    let releaseCommitRefresh!: () => void
    const restored: number[] = []
    const committed: number[] = []
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: (fn) => fn(new AbortController().signal),
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: (list) => restored.push(...list.map((item) => item.id)),
            onCommit: (list) => {
                committed.push(...list.map((item) => item.id))
                return new Promise<void>((resolve) => {
                    releaseCommitRefresh = resolve
                })
            },
        })
        return null
    }
    try {
        render(<Host />)
        await act(async () => {
            queueApi.schedule({ items, batch: true, decision: 'approve' })
        })
        await act(async () => {
            window.dispatchEvent(new Event('pagehide'))
            await Promise.resolve()
            await Promise.resolve()
        })
        await waitFor(() => expect(queueApi.entries[0]?.status).toBe('done'))
        expect(queueApi.entries[0]?.summary?.ok).toBe(1)
        expect(queueApi.entries[0]?.summary?.failed).toBe(1)
        // Item 2 (ordinary 503) is restored immediately even though onCommit refresh is still blocked.
        expect(restored).toEqual([2])
        expect(committed).toEqual([1])

        await act(async () => {
            releaseCommitRefresh()
            await Promise.resolve()
        })
    } finally {
        vi.unstubAllGlobals()
    }
})

it('aborts a stalled keepalive body stream after timeout, releases the shared byte budget, and reports an unconfirmed outcome', async () => {
    vi.useFakeTimers()
    const fortyFive: ReviewItem[] = Array.from({ length: 45 }, (_, index) =>
        markerItem(
            pendingMarker({
                id: index + 1,
                title: `Stalled body ${index + 1}`,
                version: 7,
            }),
        ),
    )
    const followUp: ReviewItem[] = [
        markerItem(pendingMarker({ id: 99, title: 'After release', version: 7 })),
    ]
    const longChineseReason = '不'.repeat(414)
    const cancelSpy = vi.fn().mockResolvedValue(undefined)
    const fetcher = vi
        .fn()
        .mockResolvedValueOnce({
            ok: true,
            status: 200,
            body: { cancel: cancelSpy },
            text: () => new Promise<string>(() => {}),
        })
        .mockImplementation(async (_url: string, init: RequestInit) => {
            const sent = JSON.parse(String(init.body)).items as api.BatchRequestItem[]
            return new Response(
                JSON.stringify({
                    results: sent.map(({ id, kind }) => ({ id, kind, ok: true })),
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
        })
    vi.stubGlobal('fetch', fetcher)
    const committed: number[] = []
    const restored: number[] = []
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: (fn) => fn(new AbortController().signal),
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: (list) => restored.push(...list.map((item) => item.id)),
            onCommit: (list) => {
                committed.push(...list.map((item) => item.id))
            },
        })
        return null
    }
    try {
        render(<Host />)
        await act(async () => {
            queueApi.schedule({
                items: fortyFive,
                batch: true,
                decision: 'reject',
                reason: longChineseReason,
            })
        })
        await act(async () => {
            window.dispatchEvent(new Event('pagehide'))
            await Promise.resolve()
        })
        expect(fetcher).toHaveBeenCalledTimes(1)

        // Advance to 1s before timeout, then schedule followUp (~1.5 KB) so its 5s undo window
        // stays open across the keepalive timeout. Combined (~60.3 KB) exceeds the 60 KB budget.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(KEEPALIVE_RESPONSE_TIMEOUT_MS - 1000)
        })
        await act(async () => {
            queueApi.schedule({
                items: followUp,
                batch: true,
                decision: 'reject',
                reason: longChineseReason,
            })
        })
        const beforeTimeoutUnload = new Event('beforeunload', { cancelable: true })
        window.dispatchEvent(beforeTimeoutUnload)
        expect(beforeTimeoutUnload.defaultPrevented).toBe(true)

        // Advancing the final 1s past KEEPALIVE_RESPONSE_TIMEOUT_MS aborts the stalled read,
        // releases bytes, and reports an unconfirmed failure for the 45 items.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1000)
            await Promise.resolve()
            await Promise.resolve()
        })
        expect(cancelSpy).toHaveBeenCalledTimes(1)
        expect(committed).toEqual([])
        expect(restored).toHaveLength(45)
        const stalledSummary = queueApi.entries.find((e) => e.status === 'done')?.summary
        expect(stalledSummary?.ok).toBe(0)
        expect(stalledSummary?.failed).toBe(45)

        // Shared byte budget is released: a fresh pagehide can now flush followUp cleanly.
        await act(async () => {
            window.dispatchEvent(new Event('pagehide'))
            await Promise.resolve()
            await Promise.resolve()
        })
        expect(fetcher).toHaveBeenCalledTimes(2)
        expect(committed).toEqual([99])
    } finally {
        vi.useRealTimers()
        vi.unstubAllGlobals()
    }
})

it('blocks the A keyboard shortcut and bulk approval for a legacy edit whose underlying marker is REJECTED', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([])
    vi.mocked(api.readEdits).mockResolvedValue([
        // Legacy edit with omitted baseMarkerVersion and baseContentCurrent.
        editProposal({ id: 66, markerId: 606, markerTitle: 'Rejected legacy place' }),
    ])
    vi.mocked(privatePlaces.readAccountPlace).mockResolvedValue(
        syntheticPlace({
            id: 606,
            title: 'Rejected legacy place',
            version: 3,
            reviewStatus: 'REJECTED',
        }),
    )
    mount('/admin?item=edit-66')
    await screen.findByRole('heading', { name: 'Rejected legacy place' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled())

    // Pressing A must NOT schedule approval for the disabled legacy edit.
    fireEvent.keyDown(window, { key: 'a' })
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
    expect(api.moderate).not.toHaveBeenCalled()
})

it('still reconciles already-confirmed partial keepalive outcomes when an account change discards the unsent remainder', async () => {
    const fortySix: ReviewItem[] = Array.from({ length: 46 }, (_, index) =>
        markerItem(
            pendingMarker({
                id: index + 1,
                title: `Switch account ${index + 1}`,
                version: 7,
            }),
        ),
    )
    const longChineseReason = '不'.repeat(414)
    const fetcher = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        const items = JSON.parse(String(init.body)).items as api.BatchRequestItem[]
        return new Response(
            JSON.stringify({
                results: items.map(({ id, kind }) => ({ id, kind, ok: true })),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
    })
    vi.stubGlobal('fetch', fetcher)
    let isCurrent = true
    const committed: number[] = []
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: (fn) => fn(new AbortController().signal),
            isCurrent: () => isCurrent,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: () => undefined,
            onCommit: (items) => {
                committed.push(...items.map((item) => item.id))
            },
        })
        return null
    }
    try {
        const view = render(<Host />)
        await act(async () => {
            queueApi.schedule({
                items: fortySix,
                batch: true,
                decision: 'reject',
                reason: longChineseReason,
            })
        })
        await act(async () => {
            window.dispatchEvent(new Event('pagehide'))
            await Promise.resolve()
            await Promise.resolve()
        })
        const retainedCount = queueApi.entries[0]?.items.length ?? 0
        expect(retainedCount).toBeGreaterThan(0)
        const keepaliveSentCount = 46 - retainedCount

        // Account changes before unmount: unsent remainder must be discarded, while confirmed
        // keepalive writes still invoke onCommit so public caches invalidate.
        isCurrent = false
        view.unmount()
        await waitFor(() => expect(committed).toHaveLength(keepaliveSentCount))
        expect(api.batchModerate).not.toHaveBeenCalled()
    } finally {
        vi.unstubAllGlobals()
    }
})

it('preserves skipped and skippedUnverified summary counts when cancelConflicted prunes the last eligible item of a pending batch', async () => {
    const item = markerItem(pendingMarker({ id: 50, title: 'Last eligible', version: 2 }))
    const restored: number[] = []
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: (fn) => fn(new AbortController().signal),
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: (list) => restored.push(...list.map((entry) => entry.id)),
            onCommit: () => undefined,
        })
        return null
    }
    render(<Host />)
    await act(async () => {
        queueApi.schedule({ items: [item], batch: true, decision: 'approve', skipped: 1 })
    })
    await act(async () => {
        queueApi.cancelConflicted((queued) => queued.id === 50)
    })
    expect(restored).toEqual([50])
    expect(queueApi.entries).toHaveLength(1)
    expect(queueApi.entries[0]?.status).toBe('done')
    expect(queueApi.entries[0]?.summary).toEqual({
        ok: 0,
        failed: 0,
        failures: [],
        skipped: 1,
        skippedUnverified: 1,
    })
})

it('ignores unrelated response item IDs in both keepalive and normal batch moderation responses', async () => {
    const items: ReviewItem[] = [
        markerItem(pendingMarker({ id: 1, title: 'Requested 1', version: 3 })),
        markerItem(pendingMarker({ id: 2, title: 'Requested 2', version: 3 })),
    ]
    const payload = {
        results: [
            { id: 1, kind: 'marker' as const, ok: true },
            { id: 2, kind: 'marker' as const, ok: true },
            {
                id: 999,
                kind: 'marker' as const,
                ok: false,
                status: 500,
                message: 'unrelated server item',
            },
        ],
    }
    vi.mocked(api.batchModerate).mockResolvedValueOnce(payload)
    const fetcher = vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', fetcher)
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: (fn) => fn(new AbortController().signal),
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: () => undefined,
            onCommit: () => undefined,
        })
        return null
    }
    try {
        render(<Host />)
        // Normal batch path
        await act(async () => {
            queueApi.schedule({ items, batch: true, decision: 'approve' })
            queueApi.flush(false)
        })
        await waitFor(() => expect(queueApi.entries[0]?.status).toBe('done'))
        expect(queueApi.entries[0]?.summary).toEqual({
            ok: 2,
            failed: 0,
            failures: [],
            skipped: 0,
            skippedUnverified: 0,
        })

        // Keepalive batch path
        await act(async () => {
            queueApi.schedule({ items, batch: true, decision: 'approve' })
        })
        await act(async () => {
            window.dispatchEvent(new Event('pagehide'))
            await Promise.resolve()
            await Promise.resolve()
        })
        await waitFor(() => expect(queueApi.entries).toHaveLength(2))
        await waitFor(() => expect(queueApi.entries[1]?.status).toBe('done'))
        expect(queueApi.entries[1]?.summary).toEqual({
            ok: 2,
            failed: 0,
            failures: [],
            skipped: 0,
            skippedUnverified: 0,
        })
    } finally {
        vi.unstubAllGlobals()
    }
})

it('reconciles confirmed keepalive writes immediately on account-switch unmount even when a sending remainder waits on the session lock', async () => {
    const fortySix: ReviewItem[] = Array.from({ length: 46 }, (_, index) =>
        markerItem(
            pendingMarker({
                id: index + 1,
                title: `Locked switch ${index + 1}`,
                version: 7,
            }),
        ),
    )
    const longChineseReason = '不'.repeat(414)
    const fetcher = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        const items = JSON.parse(String(init.body)).items as api.BatchRequestItem[]
        return new Response(
            JSON.stringify({
                results: items.map(({ id, kind }) => ({ id, kind, ok: true })),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
    })
    vi.stubGlobal('fetch', fetcher)
    let releaseLock!: () => void
    const lock = new Promise<void>((resolve) => {
        releaseLock = resolve
    })
    let isCurrent = true
    const committed: number[] = []
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: async (fn) => {
                await lock
                return fn(new AbortController().signal)
            },
            isCurrent: () => isCurrent,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: () => undefined,
            onCommit: (items) => {
                committed.push(...items.map((item) => item.id))
            },
        })
        return null
    }
    try {
        const view = render(<Host />)
        await act(async () => {
            queueApi.schedule({
                items: fortySix,
                batch: true,
                decision: 'reject',
                reason: longChineseReason,
            })
            queueApi.flush(false)
            await Promise.resolve()
        })
        expect(queueApi.entries[0]?.status).toBe('sending')

        // pagehide sends 45 via keepalive while 1 remains behind the held session lock.
        await act(async () => {
            window.dispatchEvent(new Event('pagehide'))
            await Promise.resolve()
            await Promise.resolve()
        })
        const remainingCount = queueApi.entries[0]?.items.length ?? 0
        expect(remainingCount).toBeGreaterThan(0)
        const keepaliveSentCount = 46 - remainingCount

        // Account switches and component unmounts while session lock is STILL held:
        // all 45 confirmed writes must reach onCommit immediately without waiting for lock release.
        isCurrent = false
        view.unmount()
        await waitFor(() => expect(committed).toHaveLength(keepaliveSentCount))
        expect(api.batchModerate).not.toHaveBeenCalled()

        await act(async () => {
            releaseLock()
            await Promise.resolve()
            await Promise.resolve()
        })
        expect(api.batchModerate).not.toHaveBeenCalled()
        expect(committed).toHaveLength(keepaliveSentCount)
    } finally {
        vi.unstubAllGlobals()
    }
})

it('reports an unconfirmed outcome when a 403 or 409 keepalive body stream stalls until timeout', async () => {
    vi.useFakeTimers()
    const itemA = markerItem(pendingMarker({ id: 1, title: 'Stalled 403', version: 2 }))
    const itemB = markerItem(pendingMarker({ id: 2, title: 'Stalled 409', version: 2 }))
    const fetcher = vi
        .fn()
        .mockResolvedValueOnce({
            ok: false,
            status: 403,
            text: () => new Promise<string>(() => {}),
        })
        .mockResolvedValueOnce({
            ok: false,
            status: 409,
            text: () => new Promise<string>(() => {}),
        })
    vi.stubGlobal('fetch', fetcher)
    const conflicted: number[] = []
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: (fn) => fn(new AbortController().signal),
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: () => undefined,
            onCommit: () => undefined,
            onConflict: (items) => {
                conflicted.push(...items.map((item) => item.id))
            },
        })
        return null
    }
    try {
        render(<Host />)
        await act(async () => {
            queueApi.schedule({ items: [itemA], decision: 'approve' })
            queueApi.schedule({ items: [itemB], batch: true, decision: 'approve' })
        })
        await act(async () => {
            window.dispatchEvent(new Event('pagehide'))
            await Promise.resolve()
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(KEEPALIVE_RESPONSE_TIMEOUT_MS)
            await Promise.resolve()
            await Promise.resolve()
        })
        expect(conflicted).toEqual([])
        const singleEntry = queueApi.entries.find((entry) => !entry.batch)
        const batchEntry = queueApi.entries.find((entry) => entry.batch)
        expect(singleEntry?.status).toBe('failed')
        expect(singleEntry?.error).toBe(
            'The outcome could not be confirmed. Refresh and inspect the item before trying again.',
        )
        expect(batchEntry?.status).toBe('done')
        expect(batchEntry?.summary?.failed).toBe(1)
        expect(batchEntry?.summary?.failures).toEqual([
            'The outcome could not be confirmed. Refresh and inspect the item before trying again.',
        ])
    } finally {
        vi.useRealTimers()
        vi.unstubAllGlobals()
    }
})

it('immediately reconciles both completed normal chunks and keepalive chunks on account-switch unmount before lock release', async () => {
    const ninetySix: ReviewItem[] = Array.from({ length: 96 }, (_, index) =>
        markerItem(
            pendingMarker({
                id: index + 1,
                title: `Mixed switch ${index + 1}`,
                version: 7,
            }),
        ),
    )
    const longChineseReason = '不'.repeat(414)
    const fetcher = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        const items = JSON.parse(String(init.body)).items as api.BatchRequestItem[]
        return new Response(
            JSON.stringify({
                results: items.map(({ id, kind }) => ({ id, kind, ok: true })),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
    })
    vi.stubGlobal('fetch', fetcher)
    vi.mocked(api.batchModerate).mockImplementation(async (items) => ({
        results: items.map(({ id, kind }) => ({ id, kind, ok: true })),
    }))
    let normalAttempts = 0
    let releaseLock!: () => void
    const lock = new Promise<void>((resolve) => {
        releaseLock = resolve
    })
    let isCurrent = true
    const committed: number[] = []
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: async (fn) => {
                // Chunk 1 (items 1..50) completes normally; chunk 2 blocks on the session lock.
                if (++normalAttempts === 2) await lock
                return fn(new AbortController().signal)
            },
            isCurrent: () => isCurrent,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: () => undefined,
            onCommit: (items) => {
                committed.push(...items.map((item) => item.id))
            },
        })
        return null
    }
    try {
        const view = render(<Host />)
        await act(async () => {
            queueApi.schedule({
                items: ninetySix,
                batch: true,
                decision: 'reject',
                reason: longChineseReason,
            })
            queueApi.flush(false)
            await Promise.resolve()
            await Promise.resolve()
        })
        await waitFor(() => expect(normalAttempts).toBe(2))
        expect(api.batchModerate).toHaveBeenCalledTimes(1)

        // pagehide sends 45 of the remaining 46 items via keepalive, leaving 1 behind the lock.
        await act(async () => {
            window.dispatchEvent(new Event('pagehide'))
            await Promise.resolve()
            await Promise.resolve()
        })
        const keepaliveSentCount = fetcher.mock.calls.flatMap(([, init]) =>
            (JSON.parse(String(init.body)).items as api.BatchRequestItem[]).map((item) => item.id),
        ).length
        expect(keepaliveSentCount).toBe(45)

        // Account switch + unmount while chunk 2 is still blocked on the lock must immediately
        // commit all 95 confirmed writes (50 normal + 45 keepalive) without waiting for unlock.
        isCurrent = false
        view.unmount()
        await waitFor(() => expect(committed).toHaveLength(50 + keepaliveSentCount))
        expect(api.batchModerate).toHaveBeenCalledTimes(1)

        // Unlocking later must not dispatch the discarded 96th item or double-commit the 95.
        await act(async () => {
            releaseLock()
            await Promise.resolve()
            await Promise.resolve()
        })
        expect(api.batchModerate).toHaveBeenCalledTimes(1)
        expect(committed).toHaveLength(50 + keepaliveSentCount)
    } finally {
        vi.unstubAllGlobals()
    }
})

it('preserves settled normal chunk outcomes when cancelConflicted prunes the final unsent item on the chunk settlement microtask', async () => {
    const fiftyOne: ReviewItem[] = Array.from({ length: 51 }, (_, index) =>
        markerItem(
            pendingMarker({
                id: index + 1,
                title: `Microtask prune ${index + 1}`,
                version: 7,
            }),
        ),
    )
    let resolveChunk!: (value: { results: api.BatchResult[] }) => void
    const chunkPromise = new Promise<{ results: api.BatchResult[] }>((resolve) => {
        resolveChunk = resolve
    })
    vi.mocked(api.batchModerate).mockImplementationOnce(() => chunkPromise)
    const committed: number[] = []
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: async (fn) => await fn(new AbortController().signal),
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: () => undefined,
            onCommit: (items) => {
                committed.push(...items.map((item) => item.id))
            },
        })
        return null
    }
    render(<Host />)

    await act(async () => {
        queueApi.schedule({ items: fiftyOne, batch: true, decision: 'approve' })
        queueApi.flush(false)
        await Promise.resolve()
    })
    expect(api.batchModerate).toHaveBeenCalledTimes(1)

    // Schedule cancelConflicted on the exact microtask when chunk 1 settles, before async run() resumes execute().
    await act(async () => {
        void chunkPromise.then(() => {
            queueApi.cancelConflicted((item) => item.id === 51)
        })
        resolveChunk({
            results: fiftyOne.slice(0, 50).map(({ id, kind }) => ({ id, kind, ok: true })),
        })
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
    })
    await waitFor(() => expect(queueApi.entries[0]?.status).toBe('done'))
    expect(api.batchModerate).toHaveBeenCalledTimes(1)
    expect(committed).toHaveLength(50)
    expect(queueApi.entries[0]?.summary).toEqual({
        ok: 50,
        failed: 0,
        failures: [],
        skipped: 0,
        skippedUnverified: 1,
    })
})

it('acts on all checked items across filters during bulk approval instead of silently dropping hidden checked items', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'Marker one', version: 2 }),
        pendingMarker({ id: 2, title: 'Marker two', version: 3 }),
    ])
    vi.mocked(api.readImages).mockResolvedValue([
        imageProposal({ id: 5, markerTitle: 'Photo five' }),
    ])
    vi.mocked(api.batchModerate).mockImplementation(async (items) => ({
        results: items.map(({ id, kind }) => ({ id, kind, ok: true })),
    }))
    mount()
    await screen.findByRole('heading', { name: 'Marker one' })

    // Filter to New place and check both markers.
    fireEvent.click(screen.getByRole('button', { name: /^New place \(2\)$/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Select all filtered/ }))

    // Switch filter to Photo submission and check the image; banner reports all 3 selected items.
    fireEvent.click(screen.getByRole('button', { name: /^Photo submission \(1\)$/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Select all filtered/ }))
    const bulk = screen.getByRole('region', { name: 'Bulk actions' })
    expect(within(bulk).getByText('3 selected')).toBeInTheDocument()

    vi.useFakeTimers()
    try {
        fireEvent.click(within(bulk).getByRole('button', { name: 'Approve' }))
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5000)
        })
    } finally {
        vi.useRealTimers()
    }
    expect(api.batchModerate).toHaveBeenCalledTimes(1)
    const sent = vi.mocked(api.batchModerate).mock.calls[0]![0]
    expect(sent).toHaveLength(3)
    expect(sent.map((item) => `${item.kind}-${item.id}`).sort()).toEqual([
        'image-5',
        'marker-1',
        'marker-2',
    ])
})

it('does not steal selection or wipe an active reject draft when an earlier background decision fails', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'Place A', version: 1 }),
        pendingMarker({ id: 2, title: 'Place B', version: 1 }),
    ])
    vi.mocked(api.moderate).mockRejectedValueOnce(new ApiError(503, 'unavailable'))
    mount()
    await screen.findByRole('heading', { name: 'Place A' })

    vi.useFakeTimers()
    try {
        // Approve Place A; selection automatically advances to Place B.
        fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
        expect(screen.getByRole('heading', { name: 'Place B' })).toBeInTheDocument()

        // Start typing a Reject reason on Place B during Place A's 5s undo window.
        fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
        const textarea = screen.getByLabelText('Reason (optional)')
        fireEvent.change(textarea, { target: { value: 'Draft reason for B' } })

        // Place A's background approval fires and fails with 503.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5000)
            await Promise.resolve()
            await Promise.resolve()
        })

        // Place A reappears in the queue list, while selection and typed draft stay on Place B.
        expect(screen.getByRole('button', { name: /Place A/ })).toBeInTheDocument()
        expect(screen.getByRole('heading', { name: 'Place B' })).toBeInTheDocument()
        expect(screen.getByLabelText('Reason (optional)')).toHaveValue('Draft reason for B')
    } finally {
        vi.useRealTimers()
    }
})

it('confirms a single keepalive moderation on 2xx headers even if the response body stalls until timeout', async () => {
    vi.useFakeTimers()
    const item = markerItem(pendingMarker({ id: 88, title: 'Stalled 2xx single', version: 2 }))
    const cancelSpy = vi.fn().mockResolvedValue(undefined)
    const fetcher = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: { cancel: cancelSpy },
        text: () => new Promise<string>(() => {}),
    })
    vi.stubGlobal('fetch', fetcher)
    const committed: number[] = []
    const restored: number[] = []
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: (fn) => fn(new AbortController().signal),
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: (items) => restored.push(...items.map((entry) => entry.id)),
            onCommit: (items) => {
                committed.push(...items.map((entry) => entry.id))
            },
        })
        return null
    }
    try {
        render(<Host />)
        await act(async () => {
            queueApi.schedule({ items: [item], decision: 'approve' })
        })
        await act(async () => {
            window.dispatchEvent(new Event('pagehide'))
            await Promise.resolve()
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(KEEPALIVE_RESPONSE_TIMEOUT_MS)
            await Promise.resolve()
            await Promise.resolve()
        })
        expect(cancelSpy).toHaveBeenCalledTimes(1)
        expect(committed).toEqual([88])
        expect(restored).toEqual([])
        expect(queueApi.entries).toHaveLength(0)
    } finally {
        vi.useRealTimers()
        vi.unstubAllGlobals()
    }
})

it('flushes pending decisions via keepalive when document visibilitychange transitions to hidden', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetcher)
    const item = markerItem(pendingMarker({ id: 91, title: 'Mobile background', version: 4 }))
    let queueApi!: ReturnType<typeof useUndoQueue>
    function Host() {
        queueApi = useUndoQueue({
            run: (fn) => fn(new AbortController().signal),
            isCurrent: () => true,
            language: 'zh',
            actorPublicId: 'A',
            onRestore: () => undefined,
            onCommit: () => undefined,
        })
        return null
    }
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    try {
        render(<Host />)
        await act(async () => {
            queueApi.schedule({ items: [item], decision: 'approve' })
        })
        Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'hidden',
        })
        await act(async () => {
            document.dispatchEvent(new Event('visibilitychange'))
            await Promise.resolve()
            await Promise.resolve()
        })
        expect(fetcher).toHaveBeenCalledTimes(1)
        expect(fetcher).toHaveBeenCalledWith(
            '/api/admin/v2/markers/91/approve?lang=zh',
            expect.objectContaining({ keepalive: true }),
        )
    } finally {
        if (originalVisibility) {
            Object.defineProperty(document, 'visibilityState', originalVisibility)
        } else {
            delete (document as unknown as Record<string, unknown>).visibilityState
        }
        vi.unstubAllGlobals()
    }
})

it('preserves user selection if the reviewer navigates to another row while approveWithChanges is in flight', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        pendingMarker({ id: 1, title: 'Mod A', version: 1 }),
        pendingMarker({ id: 2, title: 'Mod B', version: 1 }),
        pendingMarker({ id: 3, title: 'Mod C', version: 1 }),
    ])
    let resolveModerate!: () => void
    vi.mocked(api.moderate).mockImplementationOnce(
        () =>
            new Promise<void>((resolve) => {
                resolveModerate = resolve
            }),
    )
    mount()
    await screen.findByRole('heading', { name: 'Mod A' })

    fireEvent.click(screen.getByRole('button', { name: 'Modify and approve' }))
    fireEvent.click(screen.getByRole('button', { name: 'Approve with changes' }))
    await waitFor(() => expect(api.moderate).toHaveBeenCalledTimes(1))

    // Reviewer clicks Mod C while Mod A's request is still in flight.
    fireEvent.click(screen.getByRole('button', { name: /Mod C/ }))
    await screen.findByRole('heading', { name: 'Mod C' })

    // When Mod A finishes, selection must remain on Mod C instead of jumping to Mod B.
    await act(async () => {
        resolveModerate()
        await Promise.resolve()
        await Promise.resolve()
    })
    expect(screen.getByRole('heading', { name: 'Mod C' })).toBeInTheDocument()
})

it('accepts nullable baseContentCurrent in editSchema', () => {
    const parsed = api.editSchema.parse(
        editProposal({ id: 99, baseMarkerVersion: null, baseContentCurrent: null }),
    )
    expect(parsed.baseContentCurrent).toBeNull()
})

it('returns cleanly to the list on narrow viewports when Back to list is clicked', async () => {
    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: vi.fn((query: string) => ({
            matches: false,
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        })),
    })
    try {
        vi.mocked(api.readPendingMarkers).mockResolvedValue([
            syntheticPlace({ id: 901, title: 'Mobile place A', reviewStatus: 'PENDING' }),
        ])
        mount()
        const row = await screen.findByRole('button', { name: /Mobile place A/ })
        expect(screen.queryByRole('heading', { name: 'Mobile place A' })).not.toBeInTheDocument()
        fireEvent.click(row)
        await screen.findByRole('heading', { name: 'Mobile place A' })
        fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
        await waitFor(() =>
            expect(
                screen.queryByRole('heading', { name: 'Mobile place A' }),
            ).not.toBeInTheDocument(),
        )
        // Re-selecting the same item opens its detail again.
        fireEvent.click(screen.getByRole('button', { name: /Mobile place A/ }))
        await screen.findByRole('heading', { name: 'Mobile place A' })
    } finally {
        Object.defineProperty(window, 'matchMedia', {
            configurable: true,
            writable: true,
            value: originalMatchMedia,
        })
    }
})

it('does not trigger review shortcuts while the quick-search dialog is open', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        syntheticPlace({ id: 910, title: 'Protected place', reviewStatus: 'PENDING' }),
    ])
    mount('/admin/review')
    await screen.findByRole('heading', { name: 'Protected place' })

    fireEvent.click(screen.getByRole('button', { name: 'Quick search' }))
    const dialog = await screen.findByRole('dialog', { name: 'Quick search' })
    // Move focus onto a button inside the dialog (not the search input) and press 'a'.
    const closeBtn = within(dialog).getByRole('button', { name: 'Close' })
    closeBtn.focus()
    fireEvent.keyDown(closeBtn, { key: 'a' })

    expect(screen.queryByText(/Approved/)).not.toBeInTheDocument()
    fireEvent.click(closeBtn)
    await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Quick search' })).not.toBeInTheDocument(),
    )
    expect(screen.getByRole('heading', { name: 'Protected place' })).toBeInTheDocument()
})

it('does not overwrite URL navigation to a different review item', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        syntheticPlace({ id: 950, title: 'Nav place A', reviewStatus: 'PENDING' }),
        syntheticPlace({ id: 951, title: 'Nav place B', reviewStatus: 'PENDING' }),
    ])
    let navigateFn: ReturnType<typeof useNavigate> | null = null
    function NavProbe() {
        navigateFn = useNavigate()
        return null
    }
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    render(
        <MemoryRouter initialEntries={['/admin/review?item=marker-950']}>
            <QueryClientProvider client={client}>
                <LanguageProvider initialPreference="en">
                    <SessionProvider>
                        <StoreProbe />
                        <NavProbe />
                        <AccountFlowProvider>
                            <AdminPage />
                        </AccountFlowProvider>
                    </SessionProvider>
                </LanguageProvider>
            </QueryClientProvider>
        </MemoryRouter>,
    )
    await screen.findByRole('heading', { name: 'Nav place A' })

    act(() => {
        void navigateFn?.('/admin/review?item=marker-951')
    })
    await screen.findByRole('heading', { name: 'Nav place B' })
})

it('clears stale batch rejection reason when selection is cleared', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        syntheticPlace({ id: 920, title: 'Batch A', reviewStatus: 'PENDING' }),
        syntheticPlace({ id: 921, title: 'Batch B', reviewStatus: 'PENDING' }),
    ])
    mount('/admin/review')
    await screen.findByRole('heading', { name: 'Batch A' })

    fireEvent.click(screen.getByLabelText('Select Batch A'))
    const bulk = screen.getByRole('region', { name: 'Bulk actions' })
    fireEvent.click(within(bulk).getByRole('button', { name: 'Reject' }))
    fireEvent.change(within(bulk).getByLabelText('Shared reason (optional)'), {
        target: { value: 'Old stale reason' },
    })
    fireEvent.click(within(bulk).getByRole('button', { name: 'Clear selection' }))

    // Re-selecting a different item should not reopen the reject panel with the old reason.
    fireEvent.click(screen.getByLabelText('Select Batch B'))
    const bulkAgain = screen.getByRole('region', { name: 'Bulk actions' })
    expect(within(bulkAgain).queryByLabelText('Shared reason (optional)')).not.toBeInTheDocument()
    fireEvent.click(within(bulkAgain).getByRole('button', { name: 'Reject' }))
    expect(within(bulkAgain).getByLabelText('Shared reason (optional)')).toHaveValue('')
})

it('respects Back to list without immediately reopening on wide viewports', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        syntheticPlace({ id: 930, title: 'Wide place A', reviewStatus: 'PENDING' }),
    ])
    mount('/admin/review')
    await screen.findByRole('heading', { name: 'Wide place A' })

    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
    await waitFor(() =>
        expect(screen.queryByRole('heading', { name: 'Wide place A' })).not.toBeInTheDocument(),
    )
})

it('opens keyboard shortcuts in a modal dialog and closes via Escape or Close', async () => {
    vi.mocked(api.readPendingMarkers).mockResolvedValue([
        syntheticPlace({ id: 940, title: 'Dialog place', reviewStatus: 'PENDING' }),
    ])
    mount('/admin/review')
    await screen.findByRole('heading', { name: 'Dialog place' })

    fireEvent.click(screen.getByRole('button', { name: 'Keyboard shortcuts' }))
    const dialog = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })
    expect(dialog).toBeInTheDocument()

    // Pressing 'a' while shortcuts dialog is open must not approve the item behind it.
    const closeButtons = within(dialog).getAllByRole('button', { name: 'Close' })
    fireEvent.keyDown(closeButtons[0]!, { key: 'a' })
    expect(screen.queryByText(/Approved/)).not.toBeInTheDocument()

    fireEvent.click(closeButtons[0]!)
    await waitFor(() =>
        expect(
            screen.queryByRole('dialog', { name: 'Keyboard shortcuts' }),
        ).not.toBeInTheDocument(),
    )
})
