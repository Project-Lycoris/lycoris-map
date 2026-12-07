import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { LanguageProvider } from '@/shared/i18n'
import * as submissionsApi from '@/shared/api/mySubmissions'
import { MySubmissions } from './MySubmissions'

vi.mock('@/features/auth/SessionProvider', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/features/auth/SessionProvider')>()
    return {
        ...actual,
        useSession: () => ({
            store: {
                runPrivate: (
                    _scope: unknown,
                    operation: (signal: AbortSignal) => unknown,
                    signal: AbortSignal,
                ) => operation(signal),
            },
            scope: { publicId: 'A', authEpoch: 1 },
            user: { publicId: 'A' },
            busy: false,
        }),
    }
})

let client: QueryClient
beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
})
afterEach(() => {
    cleanup()
    client.clear()
    vi.restoreAllMocks()
})

function mount(language: 'en' | 'zh' = 'en') {
    return render(
        <QueryClientProvider client={client}>
            <LanguageProvider initialPreference={language}>
                <MySubmissions />
            </LanguageProvider>
        </QueryClientProvider>,
    )
}

const submissions: submissionsApi.Submission[] = [
    {
        kind: 'marker',
        id: 1,
        markerId: 1,
        markerTitle: 'Approved place',
        status: 'APPROVED',
        reviewNote: null,
        createdAt: '2026-10-18T06:50:15Z',
        reviewedAt: '2026-10-18T07:00:00Z',
    },
    {
        kind: 'edit',
        id: 2,
        markerId: 1,
        markerTitle: 'Edited place',
        status: 'PENDING',
        reviewNote: null,
        createdAt: '2026-10-18T06:50:15Z',
        reviewedAt: null,
    },
    {
        kind: 'image',
        id: 3,
        markerId: 1,
        markerTitle: 'Photo place',
        status: 'REJECTED',
        reviewNote: 'Information is inaccurate · blurry',
        createdAt: '2026-10-18T06:50:15Z',
        reviewedAt: '2026-10-18T07:00:00Z',
    },
]

it('renders every submission status and a rejection reason', async () => {
    vi.spyOn(submissionsApi, 'readMySubmissions').mockResolvedValue(submissions)
    mount()
    const section = await screen.findByRole('region', { name: 'My submissions' })
    expect(screen.getByText('Approved place')).toBeInTheDocument()
    expect(screen.getByText('Edited place')).toBeInTheDocument()
    expect(screen.getByText('Photo place')).toBeInTheDocument()
    expect(screen.getByText('Not approved: Information is inaccurate · blurry')).toBeInTheDocument()
    expect(screen.getByText('Pending review')).toBeInTheDocument()
    expect(screen.getByText('Approved')).toBeInTheDocument()
    expect(screen.getAllByText('Not approved')).toHaveLength(1)
    expect(section).toBeInTheDocument()
})

it('hides entirely when the route is missing', async () => {
    vi.spyOn(submissionsApi, 'readMySubmissions').mockResolvedValue(null)
    const { container } = mount()
    await waitFor(() => expect(container).toBeEmptyDOMElement())
})

it('stays hidden and silent on a real error', async () => {
    vi.spyOn(submissionsApi, 'readMySubmissions').mockRejectedValue(new Error('boom'))
    const { container } = mount()
    await waitFor(() => expect(container).toBeEmptyDOMElement())
})

it('translates statuses and shortcut reasons for Chinese viewers', async () => {
    vi.spyOn(submissionsApi, 'readMySubmissions').mockResolvedValue(submissions)
    mount('zh')
    await screen.findByRole('region', { name: '我的提交' })
    expect(screen.getByText('待审核')).toBeInTheDocument()
    expect(screen.getByText('已通过')).toBeInTheDocument()
    expect(screen.getByText('未通过: 信息不准确 · blurry')).toBeInTheDocument()
})

it('parses and displays submission history containing imported signed marker and proposal IDs', async () => {
    const fetcher = vi.fn().mockResolvedValue(
        new Response(
            JSON.stringify([
                {
                    kind: 'marker',
                    id: 0,
                    markerId: 0,
                    markerTitle: 'Imported zero marker',
                    status: 'APPROVED',
                    reviewNote: null,
                    createdAt: '2026-10-18T06:50:15Z',
                    reviewedAt: '2026-10-18T07:00:00Z',
                },
                {
                    kind: 'edit',
                    id: -7,
                    markerId: -7,
                    markerTitle: 'Imported negative marker edit',
                    status: 'PENDING',
                    reviewNote: null,
                    createdAt: '2026-10-18T06:50:15Z',
                    reviewedAt: null,
                },
                submissions[0],
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    )
    vi.stubGlobal('fetch', fetcher)
    try {
        mount()
        await screen.findByRole('region', { name: 'My submissions' })
        expect(screen.getByText('Imported zero marker')).toBeInTheDocument()
        expect(screen.getByText('Imported negative marker edit')).toBeInTheDocument()
        expect(screen.getByText('Approved place')).toBeInTheDocument()
    } finally {
        vi.unstubAllGlobals()
    }
})
