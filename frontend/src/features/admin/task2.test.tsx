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
import { MemoryRouter, useLocation } from 'react-router'
import { SessionProvider } from '@/features/auth/SessionProvider'
import { AccountFlowProvider } from '@/features/auth/AccountFlow'
import { LanguageProvider } from '@/shared/i18n'
import * as sessionApi from '@/shared/api/session'
import { ApiError } from '@/shared/api/ApiError'
import type { User } from '@/shared/api/users'
import { syntheticPlace } from '@/features/dev/placeFixtures'
import * as api from './api'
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

function adminMarker(overrides: Partial<api.AdminMarker> = {}): api.AdminMarker {
    return {
        ...syntheticPlace({ id: 1, title: 'Place one', reviewStatus: 'APPROVED' }),
        reviewNote: null,
        ...overrides,
    }
}

function page(items: api.AdminMarker[], overrides: Partial<api.AdminMarkerPage> = {}) {
    return {
        page: overrides.page ?? 0,
        size: 20,
        totalPages: overrides.totalPages ?? 1,
        totalElements: overrides.totalElements ?? items.length,
        items,
    }
}

const events: api.ModerationEvent[] = [
    {
        id: 5,
        createdAt: '2026-10-18T06:50:15Z',
        actorUsername: 'erin',
        actorPublicId: 'E',
        action: 'approve_with_changes',
        targetKind: 'edit',
        targetId: 4,
        markerId: 1,
        markerTitle: 'Reviewed place',
        targetLabel: null,
        note: 'Information is inaccurate · fixed a typo',
    },
    {
        id: 4,
        createdAt: '2026-10-17T06:50:15Z',
        actorUsername: 'erin',
        actorPublicId: 'E',
        action: 'user_disable',
        targetKind: 'user',
        targetId: 9,
        markerId: null,
        markerTitle: null,
        targetLabel: 'bob',
        note: null,
    },
]

let client: QueryClient

function LocationProbe() {
    const location = useLocation()
    return <output data-testid="location">{location.pathname + location.search}</output>
}

function mount(path: string, language: 'en' | 'zh' = 'en') {
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    return render(
        <MemoryRouter initialEntries={[path]}>
            <QueryClientProvider client={client}>
                <LanguageProvider initialPreference={language}>
                    <SessionProvider>
                        <AccountFlowProvider>
                            <AdminPage />
                            <LocationProbe />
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
    vi.spyOn(api, 'readPendingMarkers').mockResolvedValue([])
    vi.spyOn(api, 'readEdits').mockResolvedValue([])
    vi.spyOn(api, 'readImages').mockResolvedValue([])
    vi.spyOn(api, 'searchMarkers').mockResolvedValue(page([adminMarker()]))
    vi.spyOn(api, 'readModerationEvents').mockResolvedValue({
        page: 0,
        size: 20,
        totalPages: 1,
        totalElements: 0,
        items: [],
    })
    vi.spyOn(api, 'moderate').mockResolvedValue(undefined)
    vi.spyOn(api, 'deactivateMarker').mockResolvedValue(undefined)
    vi.spyOn(api, 'restoreMarker').mockResolvedValue(undefined)
    vi.spyOn(api, 'editMarker').mockResolvedValue(syntheticPlace())
})

afterEach(() => {
    cleanup()
    client?.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
})

it('requests fresh results whenever only the search text changes', async () => {
    vi.mocked(api.searchMarkers).mockImplementation(async ({ q }) =>
        page([adminMarker({ title: q ? `Result for ${q}` : 'Place one' })]),
    )
    mount('/admin/all')
    await screen.findByRole('button', { name: /Place one/ })
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'airport' } })
    await screen.findByRole('button', { name: /Result for airport/ })
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'park' } })
    await screen.findByRole('button', { name: /Result for park/ })
    expect(vi.mocked(api.searchMarkers).mock.calls.at(-1)![0].q).toBe('park')
})

it('refreshes disable and restore state after each successful action', async () => {
    let disabled = false
    vi.mocked(api.searchMarkers).mockImplementation(async () =>
        page([adminMarker({ deactivated: disabled })]),
    )
    vi.mocked(api.deactivateMarker).mockImplementation(async () => {
        disabled = true
    })
    vi.mocked(api.restoreMarker).mockImplementation(async () => {
        disabled = false
    })
    mount('/admin/all?markerId=1&q=1')
    fireEvent.click(await screen.findByRole('button', { name: 'Disable' }))
    fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }),
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }))
    fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }),
    )
    await screen.findByRole('button', { name: 'Disable' })
    expect(api.restoreMarker).toHaveBeenCalledTimes(1)
})

it('keeps a reviewed place visible with its updated status in the all-places list', async () => {
    let approved = false
    vi.mocked(api.searchMarkers).mockImplementation(async () =>
        page([adminMarker({ reviewStatus: approved ? 'APPROVED' : 'PENDING' })]),
    )
    vi.mocked(api.moderate).mockImplementation(async () => {
        approved = true
    })
    mount('/admin/all?markerId=1&q=1')
    await screen.findByRole('button', { name: 'Approve' })
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    vi.useRealTimers()
    await screen.findByRole('heading', { name: 'Place one' })
    expect(screen.getByRole('button', { name: /Place one.*Approved/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument()
})

it('sends the URL filters to the server and updates them from the controls', async () => {
    vi.mocked(api.searchMarkers).mockResolvedValue(page([adminMarker()]))
    mount('/admin/all?status=PENDING&category=baby_room&deactivated=false&sort=created_asc&page=1')
    await waitFor(() => expect(api.searchMarkers).toHaveBeenCalled())
    expect(vi.mocked(api.searchMarkers).mock.calls[0]![0]).toEqual(
        expect.objectContaining({
            page: 1,
            status: 'PENDING',
            category: 'baby_room',
            deactivated: false,
            sort: 'created_asc',
        }),
    )
    fireEvent.change(screen.getByLabelText('Review status'), { target: { value: 'APPROVED' } })
    await waitFor(() =>
        expect(vi.mocked(api.searchMarkers).mock.calls.at(-1)![0]).toEqual(
            expect.objectContaining({ page: 0, status: 'APPROVED' }),
        ),
    )
    expect(screen.getByTestId('location')).toHaveTextContent('status=APPROVED')
})

it('shows approve and reject only for pending places', async () => {
    const pending = adminMarker({ id: 1, title: 'Waiting', reviewStatus: 'PENDING' })
    const approved = adminMarker({ id: 2, title: 'Live', reviewStatus: 'APPROVED' })
    vi.mocked(api.searchMarkers).mockResolvedValue(page([pending, approved]))
    mount('/admin/all?markerId=1')
    await screen.findByRole('heading', { name: 'Waiting' })
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reject' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Live/ }))
    await screen.findByRole('heading', { name: 'Live' })
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument()
})

it('edits in place and keeps the same place selected after saving', async () => {
    vi.mocked(api.searchMarkers).mockResolvedValue(
        page([adminMarker({ id: 2, title: 'Editable' })]),
    )
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)
    mount('/admin/all?markerId=2')
    await screen.findByRole('heading', { name: 'Editable' })
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Fixed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const confirm = screen.getByRole('alertdialog')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(api.editMarker).toHaveBeenCalledTimes(1))
    await screen.findByRole('heading', { name: 'Editable' })
    expect(scrollTo).not.toHaveBeenCalled()
})

it('confirms disabling in place instead of at the top of the page', async () => {
    vi.mocked(api.searchMarkers).mockResolvedValue(
        page([adminMarker({ id: 2, title: 'Toggle', deactivated: false })]),
    )
    mount('/admin/all?markerId=2')
    await screen.findByRole('heading', { name: 'Toggle' })
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }))
    const dialog = screen.getByRole('alertdialog')
    expect(dialog.closest('.review-detail')).not.toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(api.deactivateMarker).toHaveBeenCalledWith(2, expect.anything()))
})

it('renders the moderation timeline in the detail panel', async () => {
    vi.mocked(api.searchMarkers).mockResolvedValue(
        page([adminMarker({ id: 1, title: 'Timeline' })]),
    )
    vi.mocked(api.readModerationEvents).mockResolvedValue({
        page: 0,
        size: 20,
        totalPages: 1,
        totalElements: 1,
        items: [events[0]!],
    })
    mount('/admin/all?markerId=1')
    await screen.findByRole('heading', { name: 'Timeline' })
    const timeline = await screen.findByRole('region', { name: 'Moderation history' })
    expect(within(timeline).getByText(/erin/)).toBeInTheDocument()
    expect(within(timeline).getByText(/Approved with changes/)).toBeInTheDocument()
    expect(within(timeline).getByText(/fixed a typo/)).toBeInTheDocument()
})

it('degrades the timeline and the all-places list when the routes are missing', async () => {
    vi.mocked(api.readModerationEvents).mockRejectedValue(new ApiError(404, 'not found'))
    vi.mocked(api.searchMarkers).mockRejectedValue(new ApiError(405, 'method not allowed'))
    mount('/admin/all?markerId=1')
    expect(
        await screen.findByText('Server update required to browse all places'),
    ).toBeInTheDocument()
})

it('renders readable event rows instead of raw target ids', async () => {
    vi.mocked(api.readModerationEvents).mockResolvedValue({
        page: 0,
        size: 50,
        totalPages: 1,
        totalElements: 2,
        items: events,
    })
    mount('/admin/log', 'zh')
    await screen.findByText('内容修改 · Reviewed place')
    expect(screen.getByText('账号 · bob')).toBeInTheDocument()
    expect(screen.getByText('信息不准确 · fixed a typo')).toBeInTheDocument()
    expect(screen.queryByText('edit #4')).not.toBeInTheDocument()
    expect(screen.queryByText('user #9')).not.toBeInTheDocument()
})

it('paginates the audit log and links events to their target', async () => {
    vi.mocked(api.readModerationEvents).mockResolvedValue({
        page: 0,
        size: 50,
        totalPages: 2,
        totalElements: 60,
        items: events,
    })
    mount('/admin/log')
    await screen.findByText('Approved with changes')
    expect(screen.getAllByRole('button', { name: /erin/ })).toHaveLength(2)
    expect(screen.getByText('Account disabled')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /erin.*Approved with changes/s }))
    await waitFor(() =>
        expect(screen.getByTestId('location')).toHaveTextContent('/admin/all?markerId=1'),
    )
})

it('links user events to the user page search and tolerates a missing log route', async () => {
    vi.mocked(api.readModerationEvents).mockResolvedValue({
        page: 0,
        size: 50,
        totalPages: 1,
        totalElements: 1,
        items: [events[1]!],
    })
    mount('/admin/log')
    fireEvent.click(await screen.findByRole('button', { name: /erin/ }))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/admin/usr?q=9'))

    cleanup()
    client.clear()
    vi.mocked(api.readModerationEvents).mockRejectedValue(new ApiError(404, 'not found'))
    mount('/admin/log')
    expect(
        await screen.findByText('Server update required to view moderation history'),
    ).toBeInTheDocument()
})

it('jumps from the audit log to a place search in all places', async () => {
    vi.mocked(api.readModerationEvents).mockResolvedValue({
        page: 0,
        size: 50,
        totalPages: 1,
        totalElements: 1,
        items: [events[0]!],
    })
    mount('/admin/log')
    fireEvent.click(await screen.findByRole('button', { name: /erin/ }))
    await waitFor(() => expect(api.searchMarkers).toHaveBeenCalled())
    expect(screen.getByTestId('location')).toHaveTextContent('/admin/all?markerId=1')
    expect(vi.mocked(api.searchMarkers).mock.calls.every(([filters]) => filters.q === '1')).toBe(
        true,
    )
})

it('keeps the current page when using pagination', async () => {
    vi.mocked(api.searchMarkers).mockResolvedValue(
        page([adminMarker({ id: 1, title: 'Paged' })], {
            page: 0,
            totalPages: 2,
            totalElements: 40,
        }),
    )
    mount('/admin/all')
    fireEvent.click(await screen.findByRole('button', { name: /Paged/ }))
    await screen.findByRole('heading', { name: 'Paged' })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() =>
        expect(vi.mocked(api.searchMarkers).mock.calls.at(-1)![0]).toEqual(
            expect.objectContaining({ page: 1 }),
        ),
    )
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(vi.mocked(api.searchMarkers).mock.calls.at(-1)![0]).toEqual(
        expect.objectContaining({ page: 1 }),
    )
})

it('does not offer deactivation when the server does not report that state', async () => {
    vi.mocked(api.searchMarkers).mockResolvedValue(
        page([adminMarker({ id: 2, title: 'Legacy', deactivated: undefined })]),
    )
    mount('/admin/all?markerId=2')
    await screen.findByRole('heading', { name: 'Legacy' })
    const waiting = screen.getByRole('button', { name: 'Server update required' })
    expect(waiting).toBeDisabled()
    fireEvent.click(waiting)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(api.deactivateMarker).not.toHaveBeenCalled()
})

it('has no bulk image-cleanup action in all places', async () => {
    mount('/admin/all')
    await screen.findByRole('button', { name: /Place one/ })
    expect(screen.queryByRole('button', { name: /clean|clear missing/i })).not.toBeInTheDocument()
})

it('keeps the captured version when All Places refreshes while Reject is open', async () => {
    vi.mocked(api.searchMarkers).mockResolvedValue(
        page([
            adminMarker({
                id: 2,
                title: 'Pending v7',
                version: 7,
                reviewStatus: 'PENDING',
            }),
        ]),
    )
    mount('/admin/all?markerId=2')
    await screen.findByRole('heading', { name: 'Pending v7' })
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    fireEvent.change(screen.getByLabelText('Reason (optional)'), {
        target: { value: 'Stale v7 reason' },
    })

    vi.mocked(api.searchMarkers).mockResolvedValue(
        page([
            adminMarker({
                id: 2,
                title: 'Pending v8',
                version: 8,
                reviewStatus: 'PENDING',
            }),
        ]),
    )
    await act(async () => {
        await client.invalidateQueries()
    })
    await screen.findByRole('heading', { name: 'Pending v8' })

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reject' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.moderate).toHaveBeenLastCalledWith(
        'markers',
        2,
        'reject',
        'zh',
        expect.any(AbortSignal),
        { reason: 'Stale v7 reason', expectedVersion: 7 },
    )
})

it('selects imported marker ID 0 in All Places instead of coercing 0 to null', async () => {
    vi.mocked(api.searchMarkers).mockResolvedValue(
        page([adminMarker({ id: 0, title: 'Imported zero-id place' })]),
    )
    mount('/admin/all?markerId=0')
    await screen.findByRole('heading', { name: 'Imported zero-id place' })
})

it('resolves a negative imported markerId deep link in All Places on page 0', async () => {
    vi.mocked(api.searchMarkers).mockResolvedValue(
        page([adminMarker({ id: -7, title: 'Imported negative-id place' })]),
    )
    mount('/admin/all?markerId=-7')
    await screen.findByRole('heading', { name: 'Imported negative-id place' })
    expect(api.searchMarkers).toHaveBeenCalledWith(
        expect.objectContaining({ q: '-7', page: 0 }),
        expect.any(AbortSignal),
    )
})

it('refreshes All Places after a 409 conflict so an immediate retry sends the updated version', async () => {
    vi.mocked(api.searchMarkers)
        .mockResolvedValueOnce(
            page([
                adminMarker({
                    id: 2,
                    title: 'Pending place v1',
                    version: 1,
                    reviewStatus: 'PENDING',
                }),
            ]),
        )
        .mockResolvedValue(
            page([
                adminMarker({
                    id: 2,
                    title: 'Pending place v2',
                    version: 2,
                    reviewStatus: 'PENDING',
                }),
            ]),
        )
    vi.mocked(api.moderate)
        .mockRejectedValueOnce(new ApiError(409, 'stale'))
        .mockResolvedValueOnce(undefined)
    mount('/admin/all?markerId=2')
    await screen.findByRole('heading', { name: 'Pending place v1' })

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.moderate).toHaveBeenNthCalledWith(
        1,
        'markers',
        2,
        'approve',
        'zh',
        expect.any(AbortSignal),
        { reason: undefined, expectedVersion: 1 },
    )
    vi.useRealTimers()
    await screen.findByRole('heading', { name: 'Pending place v2' })

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.moderate).toHaveBeenNthCalledWith(
        2,
        'markers',
        2,
        'approve',
        'zh',
        expect.any(AbortSignal),
        { reason: undefined, expectedVersion: 2 },
    )
    vi.useRealTimers()
})

it('allows reapproving a rejected marker in All Places without offering Reject again', async () => {
    vi.mocked(api.searchMarkers).mockResolvedValue(
        page([
            adminMarker({
                id: 3,
                title: 'Corrected rejected place',
                version: 4,
                reviewStatus: 'REJECTED',
                reviewNote: 'Wrong location',
            }),
        ]),
    )
    mount('/admin/all?markerId=3')
    await screen.findByRole('heading', { name: 'Corrected rejected place' })
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument()

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.moderate).toHaveBeenLastCalledWith(
        'markers',
        3,
        'approve',
        'zh',
        expect.any(AbortSignal),
        { reason: undefined, expectedVersion: 4 },
    )
    vi.useRealTimers()
})

it('keeps All Places approve/reject disabled after a failed 409 conflict refresh until a newer version loads', async () => {
    vi.mocked(api.searchMarkers)
        .mockResolvedValueOnce(
            page([
                adminMarker({
                    id: 2,
                    title: 'Cached v1',
                    version: 1,
                    reviewStatus: 'PENDING',
                }),
            ]),
        )
        .mockRejectedValueOnce(new Error('search refresh failed'))
        .mockResolvedValue(
            page([
                adminMarker({
                    id: 2,
                    title: 'Refreshed v2',
                    version: 2,
                    reviewStatus: 'PENDING',
                }),
            ]),
        )
    vi.mocked(api.moderate)
        .mockRejectedValueOnce(new ApiError(409, 'stale'))
        .mockResolvedValueOnce(undefined)
    mount('/admin/all?markerId=2')
    await screen.findByRole('heading', { name: 'Cached v1' })

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    vi.useRealTimers()

    await screen.findByRole('heading', { name: 'Cached v1' })
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Reject' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled()

    await act(async () => {
        await client.invalidateQueries()
    })
    await screen.findByRole('heading', { name: 'Refreshed v2' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled()
})

it('closes an already-open All Places editor when Approve conflicts and refresh fails', async () => {
    vi.mocked(api.searchMarkers)
        .mockResolvedValueOnce(
            page([
                adminMarker({
                    id: 2,
                    title: 'Open editor v1',
                    version: 1,
                    reviewStatus: 'PENDING',
                }),
            ]),
        )
        .mockRejectedValueOnce(new Error('search refresh failed'))
        .mockResolvedValue(
            page([
                adminMarker({
                    id: 2,
                    title: 'Open editor v2',
                    version: 2,
                    reviewStatus: 'PENDING',
                }),
            ]),
        )
    vi.mocked(api.moderate).mockRejectedValueOnce(new ApiError(409, 'stale'))
    mount('/admin/all?markerId=2')
    await screen.findByRole('heading', { name: 'Open editor v1' })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByRole('region', { name: 'Edit place content' })).toBeInTheDocument()

    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
    })
    vi.useRealTimers()

    await screen.findByRole('heading', { name: 'Open editor v1' })
    expect(screen.queryByRole('region', { name: 'Edit place content' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled()
    expect(api.editMarker).not.toHaveBeenCalled()

    await act(async () => {
        await client.invalidateQueries()
    })
    await screen.findByRole('heading', { name: 'Open editor v2' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled())
})

it('clears the stale Save confirmation, closes the editor, and refreshes when PATCH returns 409', async () => {
    vi.mocked(api.searchMarkers)
        .mockResolvedValueOnce(
            page([
                adminMarker({
                    id: 5,
                    title: 'Active place v1',
                    version: 1,
                    deactivated: false,
                }),
            ]),
        )
        .mockResolvedValue(
            page([
                adminMarker({
                    id: 5,
                    title: 'Active place v1',
                    version: 2,
                    deactivated: true,
                }),
            ]),
        )
    vi.mocked(api.editMarker).mockRejectedValueOnce(new ApiError(409, '点位已停用'))
    mount('/admin/all?markerId=5')
    await screen.findByRole('heading', { name: 'Active place v1' })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Edited title' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const confirm = screen.getByRole('alertdialog')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Confirm' }))

    await screen.findByText('The item changed. Review the refreshed list.')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Edit place content' })).not.toBeInTheDocument()
    await waitFor(() => expect(api.searchMarkers).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Restore' })).toBeInTheDocument()
})

it('dismisses the confirmation and reports server update required on empty 404 from a 0013 instance', async () => {
    vi.mocked(api.searchMarkers).mockResolvedValue(
        page([
            adminMarker({
                id: 6,
                title: 'Rejected place',
                reviewStatus: 'REJECTED',
                deactivated: false,
            }),
        ]),
    )
    vi.mocked(api.editMarker).mockRejectedValueOnce(new ApiError(404, 'HTTP 404'))
    mount('/admin/all?markerId=6')
    await screen.findByRole('heading', { name: 'Rejected place' })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }),
    )

    await screen.findByText('Server update required')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
})

it('sends the version captured when All Places Edit opened even after a background refresh', async () => {
    vi.mocked(api.searchMarkers)
        .mockResolvedValueOnce(
            page([
                adminMarker({
                    id: 7,
                    title: 'Concurrent v7',
                    version: 7,
                    deactivated: false,
                }),
            ]),
        )
        .mockResolvedValue(
            page([
                adminMarker({
                    id: 7,
                    title: 'Concurrent v8 from other admin',
                    version: 8,
                    deactivated: false,
                }),
            ]),
        )
    mount('/admin/all?markerId=7')
    await screen.findByRole('heading', { name: 'Concurrent v7' })
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    // Background refresh updates the displayed row to v8 while the v7 editor stays open.
    await act(async () => {
        await client.invalidateQueries()
    })
    await screen.findByRole('heading', { name: 'Concurrent v8 from other admin' })

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }),
    )
    await waitFor(() =>
        expect(api.editMarker).toHaveBeenCalledWith(
            7,
            expect.any(Object),
            expect.any(AbortSignal),
            { expectedVersion: 7 },
        ),
    )
})

it('dismisses an open Disable confirmation instead of turning it into Restore after a Save 409', async () => {
    vi.mocked(api.searchMarkers)
        .mockResolvedValueOnce(
            page([
                adminMarker({
                    id: 8,
                    title: 'Dual dialog place',
                    version: 1,
                    deactivated: false,
                }),
            ]),
        )
        .mockResolvedValue(
            page([
                adminMarker({
                    id: 8,
                    title: 'Dual dialog place',
                    version: 2,
                    deactivated: true,
                }),
            ]),
        )
    vi.mocked(api.editMarker).mockRejectedValueOnce(new ApiError(409, 'disabled'))
    mount('/admin/all?markerId=8')
    await screen.findByRole('heading', { name: 'Dual dialog place' })

    // Open both the Edit editor and the Disable confirmation simultaneously.
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }))
    expect(screen.getByRole('heading', { name: 'Disable' })).toBeInTheDocument()

    // Submit Save -> Confirm (returns 409 because another admin disabled the place).
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const dialogs = screen.getAllByRole('alertdialog')
    const saveDialog = dialogs.find((el) => el.textContent?.includes('Edit place content'))!
    fireEvent.click(within(saveDialog).getByRole('button', { name: 'Confirm' }))

    await screen.findByText('The item changed. Review the refreshed list.')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore' })).toBeInTheDocument())
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(api.restoreMarker).not.toHaveBeenCalled()
})

it('closes an open Reject panel in All Places when opening Edit so a saved edit cannot leave a stale v7 rejection open', async () => {
    vi.mocked(api.searchMarkers)
        .mockResolvedValueOnce(
            page([
                adminMarker({
                    id: 9,
                    title: 'Pending v7',
                    version: 7,
                    reviewStatus: 'PENDING',
                    deactivated: false,
                }),
            ]),
        )
        .mockResolvedValue(
            page([
                adminMarker({
                    id: 9,
                    title: 'Edited v8',
                    version: 8,
                    reviewStatus: 'PENDING',
                    deactivated: false,
                }),
            ]),
        )
    mount('/admin/all?markerId=9')
    await screen.findByRole('heading', { name: 'Pending v7' })

    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    expect(screen.getByRole('region', { name: 'Reject reason' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.queryByRole('region', { name: 'Reject reason' })).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Edit place content' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }),
    )
    await screen.findByRole('heading', { name: 'Edited v8' })
    expect(screen.queryByRole('region', { name: 'Reject reason' })).not.toBeInTheDocument()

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
        9,
        'reject',
        'zh',
        expect.any(AbortSignal),
        { reason: '', expectedVersion: 8 },
    )
})

it('restores an approved All Places row on a surviving page after a pagehide keepalive flush succeeds', async () => {
    let approved = false
    vi.mocked(api.searchMarkers).mockImplementation(async () =>
        page([
            adminMarker({
                id: 10,
                title: 'Keepalive place',
                version: approved ? 2 : 1,
                reviewStatus: approved ? 'APPROVED' : 'PENDING',
            }),
        ]),
    )
    const fetcher = vi.fn().mockImplementation(async () => {
        approved = true
        return new Response(null, { status: 204 })
    })
    vi.stubGlobal('fetch', fetcher)
    mount('/admin/all?markerId=10')
    await screen.findByRole('heading', { name: 'Keepalive place' })

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(screen.queryByRole('heading', { name: 'Keepalive place' })).not.toBeInTheDocument()

    await act(async () => {
        window.dispatchEvent(new Event('pagehide'))
        await Promise.resolve()
        await Promise.resolve()
    })
    await screen.findByRole('heading', { name: 'Keepalive place' })
    expect(screen.getByRole('button', { name: /Keepalive place.*Approved/ })).toBeInTheDocument()
})

it('does not close marker B Reject draft when an in-flight Edit save for marker A finishes', async () => {
    const markerA = adminMarker({
        id: 11,
        title: 'Marker A',
        version: 1,
        reviewStatus: 'PENDING',
    })
    const markerB = adminMarker({
        id: 12,
        title: 'Marker B',
        version: 1,
        reviewStatus: 'PENDING',
    })
    vi.mocked(api.searchMarkers).mockResolvedValue(page([markerA, markerB]))
    let resolveSave!: (value: api.AdminMarker) => void
    vi.mocked(api.editMarker).mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                resolveSave = resolve
            }),
    )
    mount('/admin/all?markerId=11')
    await screen.findByRole('heading', { name: 'Marker A' })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }),
    )
    await waitFor(() => expect(api.editMarker).toHaveBeenCalledTimes(1))

    // Switch to Marker B and start drafting a Reject reason before Marker A's save resolves.
    fireEvent.click(screen.getByRole('button', { name: /Marker B/ }))
    await screen.findByRole('heading', { name: 'Marker B' })
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    const textarea = screen.getByLabelText('Reason (optional)')
    fireEvent.change(textarea, { target: { value: 'Wrong pin for B' } })

    // Marker A's save completes; Marker B's Reject draft must remain open and intact.
    await act(async () => {
        resolveSave({ ...markerA, version: 2 })
        await Promise.resolve()
    })
    expect(screen.getByRole('region', { name: 'Reject reason' })).toBeInTheDocument()
    expect(screen.getByLabelText('Reason (optional)')).toHaveValue('Wrong pin for B')
})

it('does not close a reopened marker A editor or discard its draft when an earlier save for marker A resolves', async () => {
    const markerA = adminMarker({
        id: 13,
        title: 'Reopened Marker A',
        version: 1,
        reviewStatus: 'PENDING',
    })
    vi.mocked(api.searchMarkers).mockResolvedValue(page([markerA]))
    let resolveFirstSave!: (value: api.AdminMarker) => void
    vi.mocked(api.editMarker).mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                resolveFirstSave = resolve
            }),
    )
    mount('/admin/all?markerId=13')
    await screen.findByRole('heading', { name: 'Reopened Marker A' })

    // Open Edit session #1 and submit Save -> Confirm.
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }),
    )
    await waitFor(() => expect(api.editMarker).toHaveBeenCalledTimes(1))

    // Switch to Reject, then reopen Edit (session #2) and type a brand-new draft before save #1 finishes.
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const editor = screen.getByRole('region', { name: 'Edit place content' })
    const titleInput = within(editor).getByLabelText(/Title/i)
    fireEvent.change(titleInput, { target: { value: 'Fresh draft title' } })

    // When save #1 completes, editor session #2 and its typed draft must remain open and intact.
    await act(async () => {
        resolveFirstSave({ ...markerA, version: 2 })
        await Promise.resolve()
    })
    expect(screen.getByRole('region', { name: 'Edit place content' })).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Edit place content' })).getByLabelText(/Title/i)).toHaveValue(
        'Fresh draft title',
    )
})

it('keeps a reopened editor draft intact when an earlier edit session returns 409', async () => {
    const markerA = adminMarker({
        id: 14,
        title: 'Conflict reopened A',
        version: 7,
        reviewStatus: 'PENDING',
    })
    vi.mocked(api.searchMarkers).mockResolvedValue(page([markerA]))
    let rejectFirstSave!: (error: unknown) => void
    vi.mocked(api.editMarker).mockImplementationOnce(
        () =>
            new Promise((_resolve, reject) => {
                rejectFirstSave = reject
            }),
    )
    mount('/admin/all?markerId=14')
    await screen.findByRole('heading', { name: 'Conflict reopened A' })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }),
    )
    await waitFor(() => expect(api.editMarker).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const editor = screen.getByRole('region', { name: 'Edit place content' })
    fireEvent.change(within(editor).getByLabelText(/Title/i), { target: { value: 'New draft' } })

    await act(async () => {
        rejectFirstSave(new ApiError(409, 'changed'))
        await Promise.resolve()
    })
    const openEditor = screen.getByRole('region', { name: 'Edit place content' })
    expect(openEditor).toBeInTheDocument()
    expect(within(openEditor).getByLabelText(/Title/i)).toHaveValue('New draft')
    // Save must be disabled once baseVersion v7 is known to conflict so a second v7 PATCH cannot fire.
    expect(within(openEditor).getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(within(openEditor).getByRole('alert')).toHaveTextContent(
        'The item changed. Review the refreshed list.',
    )
    fireEvent.click(within(openEditor).getByRole('button', { name: 'Save' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(api.editMarker).toHaveBeenCalledTimes(1)
})

it('closes a v7 editor on its own Save 409 even when the displayed row already advanced to v8', async () => {
    vi.mocked(api.searchMarkers)
        .mockResolvedValueOnce(
            page([
                adminMarker({
                    id: 15,
                    title: 'Row v7',
                    version: 7,
                    deactivated: false,
                }),
            ]),
        )
        .mockResolvedValue(
            page([
                adminMarker({
                    id: 15,
                    title: 'Row v8',
                    version: 8,
                    deactivated: false,
                }),
            ]),
        )
    vi.mocked(api.editMarker).mockRejectedValueOnce(new ApiError(409, 'stale'))
    mount('/admin/all?markerId=15')
    await screen.findByRole('heading', { name: 'Row v7' })
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    // Background refresh advances displayed row to v8 while v7 editor stays open.
    await act(async () => {
        await client.invalidateQueries()
    })
    await screen.findByRole('heading', { name: 'Row v8' })

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }),
    )
    await screen.findByText('The item changed. Review the refreshed list.')
    expect(screen.queryByRole('region', { name: 'Edit place content' })).not.toBeInTheDocument()
})

it('does not remount or wipe unsaved draft text when clicking Edit twice', async () => {
    vi.mocked(api.searchMarkers).mockResolvedValue(
        page([
            adminMarker({
                id: 16,
                title: 'Original title',
                version: 1,
                deactivated: false,
            }),
        ]),
    )
    mount('/admin/all?markerId=16')
    await screen.findByRole('heading', { name: 'Original title' })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const editor = screen.getByRole('region', { name: 'Edit place content' })
    fireEvent.change(within(editor).getByLabelText(/Title/i), {
        target: { value: 'Unsaved text' },
    })

    // Clicking Edit a second time while already open must keep the draft intact.
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(
        within(screen.getByRole('region', { name: 'Edit place content' })).getByLabelText(/Title/i),
    ).toHaveValue('Unsaved text')
})

it('aborts a queued session 2 Confirm at lock dispatch time when session 1 returns 409 and keeps session 2 draft visible', async () => {
    const markerA = adminMarker({
        id: 17,
        title: 'Queued conflict A',
        version: 7,
        reviewStatus: 'PENDING',
    })
    vi.mocked(api.searchMarkers).mockResolvedValue(page([markerA]))
    let rejectFirstSave!: (error: unknown) => void
    vi.mocked(api.editMarker).mockImplementationOnce(
        () =>
            new Promise((_resolve, reject) => {
                rejectFirstSave = reject
            }),
    )
    mount('/admin/all?markerId=17')
    await screen.findByRole('heading', { name: 'Queued conflict A' })

    // Session 1 confirms and holds the session lock.
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }),
    )
    await waitFor(() => expect(api.editMarker).toHaveBeenCalledTimes(1))

    // Reopen Session 2, edit draft, and click Save -> Confirm while Session 1 still holds the lock.
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const editor = screen.getByRole('region', { name: 'Edit place content' })
    fireEvent.change(within(editor).getByLabelText(/Title/i), {
        target: { value: 'Queued draft' },
    })
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }))
    fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }),
    )

    // Session 1 rejects with 409: Session 2 must NOT dispatch a second v7 PATCH and must keep its draft open.
    await act(async () => {
        rejectFirstSave(new ApiError(409, 'changed'))
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
    })
    await waitFor(() =>
        expect(
            within(screen.getByRole('region', { name: 'Edit place content' })).getByRole('button', {
                name: 'Save',
            }),
        ).toBeDisabled(),
    )
    expect(api.editMarker).toHaveBeenCalledTimes(1)
    expect(
        within(screen.getByRole('region', { name: 'Edit place content' })).getByLabelText(/Title/i),
    ).toHaveValue('Queued draft')
})

it('disables Approve while saving and seeds the updated version from PATCH so immediate Approve sends v8 without 409', async () => {
    const markerV7 = adminMarker({
        id: 18,
        title: 'Seeded place v7',
        version: 7,
        reviewStatus: 'PENDING',
        deactivated: false,
    })
    let resolveRefetch!: (value: api.AdminMarkerPage) => void
    vi.mocked(api.searchMarkers)
        .mockResolvedValueOnce(page([markerV7]))
        .mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveRefetch = resolve
                }),
        )
        .mockResolvedValue(page([{ ...markerV7, title: 'Seeded place v8', version: 8 }]))
    let resolveSave!: (value: api.AdminMarker) => void
    vi.mocked(api.editMarker).mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                resolveSave = resolve
            }),
    )
    mount('/admin/all?markerId=18')
    await screen.findByRole('heading', { name: 'Seeded place v7' })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }),
    )
    await waitFor(() => expect(api.editMarker).toHaveBeenCalledTimes(1))
    // Approve must stay disabled while the save is in flight — even if the editor is closed via Cancel.
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    fireEvent.click(
        within(screen.getByRole('region', { name: 'Edit place content' })).getAllByRole('button', {
            name: 'Cancel',
        })[0]!,
    )
    expect(screen.queryByRole('region', { name: 'Edit place content' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()

    // Save returns v8 while the background searchMarkers refetch is still pending.
    await act(async () => {
        resolveSave({ ...markerV7, title: 'Seeded place v8', version: 8 })
        await Promise.resolve()
        await Promise.resolve()
    })
    await screen.findByRole('heading', { name: 'Seeded place v8' })
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled()

    // Clicking Approve immediately (before searchMarkers refetch resolves) must use v8.
    vi.useFakeTimers()
    try {
        fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
        await act(async () => {
            resolveRefetch(page([{ ...markerV7, title: 'Seeded place v8', version: 8 }]))
            await vi.advanceTimersByTimeAsync(5000)
        })
    } finally {
        vi.useRealTimers()
    }
    expect(api.moderate).toHaveBeenCalledWith(
        'markers',
        18,
        'approve',
        'zh',
        expect.any(AbortSignal),
        { reason: undefined, expectedVersion: 8 },
    )
})
