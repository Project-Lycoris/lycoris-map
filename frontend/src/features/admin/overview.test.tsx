import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router'
import { SessionProvider } from '@/features/auth/SessionProvider'
import { AccountFlowProvider } from '@/features/auth/AccountFlow'
import { LanguageProvider } from '@/shared/i18n'
import * as sessionApi from '@/shared/api/session'
import { ApiError } from '@/shared/api/ApiError'
import type { User } from '@/shared/api/users'
import * as api from './api'
import AdminPage from './AdminPage'

const adminUser: User = {
    publicId: 'A',
    username: 'nora-admin',
    email: null,
    nickname: 'Nora',
    avatarUrl: null,
    pronouns: null,
    signature: null,
}

const sampleStats: api.AdminStats = {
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
    categoryBreakdown: [
        { category: 'accessible_toilet', count: 60 },
        { category: 'baby_room', count: 38 },
    ],
    dailyTraffic: [
        {
            date: '2026-12-08',
            mapViews: 140,
            placeViews: 40,
            searches: 22,
            nearbyQueries: 18,
            submissions: 2,
            total: 220,
        },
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
        { date: '2026-12-08', newMarkers: 2, approved: 2, rejected: 0 },
        { date: '2026-12-09', newMarkers: 4, approved: 3, rejected: 1 },
    ],
}

let client: QueryClient

function LocationProbe() {
    const location = useLocation()
    return (
        <output data-testid="location">
            {location.pathname}
            {location.search}
        </output>
    )
}

function mount(path = '/admin/overview') {
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    return render(
        <MemoryRouter initialEntries={[path]}>
            <QueryClientProvider client={client}>
                <LanguageProvider initialPreference="en">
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

beforeEach(() => {
    window.localStorage.clear()
    vi.spyOn(sessionApi, 'fetchMe').mockResolvedValue(adminUser)
    vi.spyOn(api, 'readUsers').mockResolvedValue({
        page: 0,
        size: 10,
        totalPages: 0,
        totalElements: 0,
        items: [],
    })
    vi.spyOn(api, 'readAdminStats').mockResolvedValue(sampleStats)
    vi.spyOn(api, 'searchMarkers').mockResolvedValue({
        page: 0,
        size: 20,
        totalPages: 0,
        totalElements: 0,
        items: [],
    })
})

afterEach(() => {
    cleanup()
    client?.clear()
    vi.restoreAllMocks()
    window.localStorage.clear()
})

it('renders shadcn-admin KPI cards, category distribution, and timeframe/chart controls on /admin/overview', async () => {
    mount('/admin/overview')
    await screen.findByText('310')
    expect(screen.getByText('Today requests')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Pending review/i })).toHaveAttribute(
        'href',
        '/admin/review?lang=en',
    )
    expect(screen.getByRole('link', { name: /Public places/i })).toHaveAttribute(
        'href',
        '/admin/all?lang=en',
    )
    expect(screen.getByRole('link', { name: /Active accounts/i })).toHaveAttribute(
        'href',
        '/admin/usr?lang=en',
    )
    expect(screen.getByText('Accessible toilet')).toBeInTheDocument()
    expect(screen.getByText('60 (61%)')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Last 7 days' }))
    await waitFor(() => expect(api.readAdminStats).toHaveBeenCalledWith(7, expect.any(AbortSignal)))

    const areaBtn = screen.getByRole('button', { name: 'Area chart' })
    const barBtn = screen.getByRole('button', { name: 'Bar chart' })
    expect(areaBtn).toHaveAttribute('aria-pressed', 'true')
    expect(barBtn).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(barBtn)
    expect(areaBtn).toHaveAttribute('aria-pressed', 'false')
    expect(barBtn).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText(/Total requests 530/i)).toBeInTheDocument()
})

it('updates the sidebar pending badge directly from the flat review queue cache', async () => {
    vi.spyOn(api, 'readPendingMarkers').mockResolvedValue([
        {
            id: 1,
            version: 1,
            lat: 31.2,
            lng: 121.4,
            category: 'accessible_toilet',
            categories: ['accessible_toilet'],
            title: 'Pending item',
            description: null,
            sourceLanguage: 'en',
            contentLanguage: 'en',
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
            createdAt: '2026-12-09T00:00:00Z',
            updatedAt: '2026-12-09T00:00:00Z',
            proposerSubmissionStats: { approved: 0, rejected: 0, pending: 1 },
        },
    ])
    vi.spyOn(api, 'readEdits').mockResolvedValue([])
    vi.spyOn(api, 'readImages').mockResolvedValue([])
    mount('/admin/review')
    await screen.findByRole('heading', { name: 'Pending item' })
    const reviewLink = screen.getByRole('link', { name: /Review/i })
    expect(reviewLink).toHaveTextContent('1')
})

it('shows a graceful server-update card when /api/admin/stats returns 404', async () => {
    vi.mocked(api.readAdminStats).mockRejectedValue(new ApiError(404, 'Not Found'))
    mount('/admin/overview')
    await screen.findByText('Server update required')
    expect(screen.getByText('Server update required for traffic analytics')).toBeInTheDocument()
})

it('supports Cmd+K command palette dialog Escape close, place search navigation, and light-default theme toggle', async () => {
    const matchMediaSpy = vi.fn().mockReturnValue({
        matches: true,
        media: '(prefers-color-scheme: dark)',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    })
    vi.stubGlobal('matchMedia', matchMediaSpy)
    const { container } = mount('/admin/overview')
    await screen.findByText('310')

    const shell = container.querySelector('.shadcn-admin')
    // Defaults to light mode even when OS prefers dark to avoid low-contrast legacy surfaces.
    expect(shell).not.toHaveClass('dark')
    fireEvent.click(screen.getByRole('button', { name: 'Toggle theme' }))
    expect(shell).toHaveClass('dark')
    expect(window.localStorage.getItem('lycoris.admin.theme')).toBe('dark')

    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    const dialog = await screen.findByRole('dialog')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    const input = await screen.findByPlaceholderText('Search commands or places…')
    fireEvent.change(input, { target: { value: 'Shanghai' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() =>
        expect(screen.getByTestId('location')).toHaveTextContent('/admin/all?q=Shanghai&lang=en'),
    )
    vi.unstubAllGlobals()
})
