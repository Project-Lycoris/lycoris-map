import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionProvider } from '@/features/auth/SessionProvider'
import { AccountFlowProvider } from '@/features/auth/AccountFlow'
import { LanguageProvider } from '@/shared/i18n'
import * as sessionApi from '@/shared/api/session'
import { ApiError } from '@/shared/api/ApiError'
import type { User } from '@/shared/api/users'
import * as api from './api'
import AdminPage from './AdminPage'

const adminUser: User = {
    publicId: 'ADM1',
    username: 'nora-admin',
    email: null,
    nickname: 'Nora',
    avatarUrl: null,
    pronouns: null,
    signature: null,
}

const sampleReport: api.AdminReportItem = {
    id: 101,
    markerId: 42,
    markerTitle: 'Central Station Accessible Toilet',
    markerCategory: 'accessible_toilet',
    markerLat: 31.2304,
    markerLng: 121.4737,
    markerIsPublic: true,
    markerReviewStatus: 'APPROVED',
    markerDeactivated: false,
    reporterPublicId: 'U1',
    reporterUsername: 'alice',
    reason: 'permanently_closed',
    detail: 'Closed permanently after renovation.',
    status: 'PENDING',
    reviewNote: null,
    reviewedBy: null,
    createdAt: '2026-12-11T07:00:00Z',
    reviewedAt: null,
    openReportCountForMarker: 2,
}

let client: QueryClient

function mount(path = '/admin/reports', language: 'en' | 'zh' = 'en') {
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    return render(
        <MemoryRouter initialEntries={[path]}>
            <QueryClientProvider client={client}>
                <LanguageProvider initialPreference={language}>
                    <SessionProvider>
                        <AccountFlowProvider>
                            <AdminPage />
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
    vi.spyOn(api, 'readModerationEvents').mockResolvedValue({
        page: 0,
        size: 20,
        totalPages: 0,
        totalElements: 0,
        items: [],
    })
    vi.spyOn(api, 'readAdminReports').mockResolvedValue({
        page: 0,
        size: 20,
        totalPages: 1,
        totalElements: 1,
        pendingCount: 2,
        items: [sampleReport],
    })
})

afterEach(() => {
    cleanup()
    client?.clear()
    vi.restoreAllMocks()
    window.localStorage.clear()
})

describe('Admin Reports Queue', () => {
    it('loads pending reports, updates the sidebar badge, and allows dismissing a report with a note', async () => {
        const dismissSpy = vi.spyOn(api, 'dismissAdminReport').mockResolvedValue({
            ...sampleReport,
            status: 'DISMISSED',
            reviewNote: 'Verified still open',
            reviewedBy: 'nora-admin',
            reviewedAt: '2026-12-11T08:00:00Z',
            openReportCountForMarker: 1,
        })

        mount('/admin/reports')
        const detail = await screen.findByRole('complementary', { name: 'Report details' })
        expect(detail).toHaveTextContent('Closed permanently after renovation.')

        const reportsLink = screen.getByRole('link', { name: /Reports/i })
        expect(reportsLink).toHaveTextContent('2')

        const noteInput = screen.getByLabelText('Resolution note (optional)')
        fireEvent.change(noteInput, { target: { value: 'Verified still open' } })
        fireEvent.click(screen.getByRole('button', { name: 'Dismiss report' }))

        await waitFor(() =>
            expect(dismissSpy).toHaveBeenCalledWith(
                101,
                'Verified still open',
                expect.any(AbortSignal),
            ),
        )
    })

    it('requires confirmation before disabling a place and resolving all open reports', async () => {
        const resolveSpy = vi.spyOn(api, 'resolveAdminReport').mockResolvedValue({
            report: {
                ...sampleReport,
                status: 'RESOLVED',
                markerDeactivated: true,
                reviewNote: 'Removed',
                reviewedBy: 'nora-admin',
                reviewedAt: '2026-12-11T08:00:00Z',
                openReportCountForMarker: 0,
            },
            resolvedCount: 2,
            markerDeactivated: true,
        })

        mount('/admin/reports')
        const detail = await screen.findByRole('complementary', { name: 'Report details' })
        expect(detail).toHaveTextContent('Closed permanently after renovation.')

        fireEvent.click(screen.getByRole('button', { name: 'Disable place & resolve' }))
        expect(resolveSpy).not.toHaveBeenCalled()

        const confirmDialog = await screen.findByRole('alertdialog')
        expect(confirmDialog).toHaveTextContent(/marks all pending reports/i)
        fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))

        await waitFor(() =>
            expect(resolveSpy).toHaveBeenCalledWith(
                101,
                { note: undefined, deactivateMarker: true },
                expect.any(AbortSignal),
            ),
        )
    })

    it('renders a graceful server-update banner when /api/admin/reports returns 404', async () => {
        vi.mocked(api.readAdminReports).mockRejectedValue(new ApiError(404, 'Not Found'))
        mount('/admin/reports')
        await screen.findByText('Server update required to view user reports')
    })

    it('renders report moderation actions in the Audit Log in Chinese', async () => {
        vi.mocked(api.readModerationEvents).mockResolvedValue({
            page: 0,
            size: 50,
            totalPages: 1,
            totalElements: 2,
            items: [
                {
                    id: 1,
                    createdAt: '2026-12-11T08:00:00Z',
                    actorUsername: 'nora-admin',
                    actorPublicId: 'ADM1',
                    action: 'report_deactivate_marker',
                    targetKind: 'report',
                    targetId: 101,
                    markerId: 42,
                    markerTitle: '人民广场无障碍卫生间',
                    targetLabel: null,
                    note: '确认已停用',
                },
                {
                    id: 2,
                    createdAt: '2026-12-11T07:50:00Z',
                    actorUsername: 'nora-admin',
                    actorPublicId: 'ADM1',
                    action: 'report_dismiss',
                    targetKind: 'report',
                    targetId: 100,
                    markerId: 41,
                    markerTitle: '静安寺母婴室',
                    targetLabel: null,
                    note: null,
                },
            ],
        })

        mount('/admin/log', 'zh')
        await screen.findByText('因举报停用点位')
        expect(screen.getByText('驳回举报')).toBeInTheDocument()
        expect(screen.getByText('举报 · 人民广场无障碍卫生间')).toBeInTheDocument()
    })

    it('never falls back to another report when an explicit ?reportId= deep link is missing from the current list', async () => {
        mount('/admin/reports?reportId=999')
        await screen.findByText(/This report is not in the current list\./)
        expect(screen.getByText(/#999/)).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Dismiss report' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Disable place & resolve' })).toBeNull()
    })

    it('steps back automatically when the current page becomes empty after finishing its last item', async () => {
        const readSpy = vi
            .mocked(api.readAdminReports)
            .mockResolvedValueOnce({
                page: 1,
                size: 20,
                totalPages: 1,
                totalElements: 1,
                pendingCount: 1,
                items: [],
            })
            .mockResolvedValue({
                page: 0,
                size: 20,
                totalPages: 1,
                totalElements: 1,
                pendingCount: 1,
                items: [sampleReport],
            })

        mount('/admin/reports?page=1')
        const detail = await screen.findByRole('complementary', { name: 'Report details' })
        expect(detail).toHaveTextContent('Closed permanently after renovation.')
        expect(readSpy).toHaveBeenCalledWith(
            expect.objectContaining({ page: 0 }),
            expect.any(AbortSignal),
        )
    })
})
