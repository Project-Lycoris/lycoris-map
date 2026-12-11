import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router'
import { LanguageProvider } from '@/shared/i18n'
import { SessionProvider, useSession } from '@/features/auth/SessionProvider'
import { AccountFlowProvider, useAccountFlow } from '@/features/auth/AccountFlow'
import { syntheticPlace } from '@/features/dev/placeFixtures'
import { ApiError } from '@/shared/api/ApiError'
import * as sessionApi from '@/shared/api/session'
import * as reportsApi from '@/shared/api/reports'
import type { User } from '@/shared/api/users'
import { PlaceDetails } from './PlaceDetails'
import type { PlaceBrowse } from './usePlaceBrowse'

const user: User = {
    publicId: 'U1',
    username: 'nora',
    email: 'nora@example.com',
    nickname: 'Nora',
    avatarUrl: null,
    pronouns: null,
    signature: null,
}

let client: QueryClient

function makeBrowse(overrides?: Partial<ReturnType<typeof syntheticPlace>>): PlaceBrowse {
    const place = syntheticPlace({
        id: 42,
        title: 'Metro Accessible Restroom',
        isPublic: true,
        reviewStatus: 'APPROVED',
        deactivated: false,
        ...overrides,
    })
    return {
        language: 'en',
        detail: place,
        detailState: { pending: false, error: null, retryable: true, retry: () => {} },
        openNowOnly: false,
        location: {
            position: null,
            status: 'idle',
            error: null,
            locate: () => {},
        },
    } as unknown as PlaceBrowse
}

function LoginGateHarness() {
    const flow = useAccountFlow()!
    const session = useSession()
    if (flow.view !== 'login') return null
    return (
        <button
            type="button"
            onClick={() => {
                void (async () => {
                    await session.store!.login({ username: 'nora', password: 'secret' })
                    await flow.authenticated(flow.round)
                })()
            }}
        >
            Complete login
        </button>
    )
}

function mountDetails(browse: PlaceBrowse, language: 'en' | 'zh' = 'en') {
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    return render(
        <MemoryRouter>
            <QueryClientProvider client={client}>
                <LanguageProvider initialPreference={language}>
                    <SessionProvider>
                        <AccountFlowProvider>
                            <PlaceDetails browse={browse} />
                            <LoginGateHarness />
                        </AccountFlowProvider>
                    </SessionProvider>
                </LanguageProvider>
            </QueryClientProvider>
        </MemoryRouter>,
    )
}

beforeEach(() => {
    vi.spyOn(sessionApi, 'fetchMe').mockResolvedValue(user)
})

afterEach(() => {
    cleanup()
    client?.clear()
    reportsApi.clearReportCooldowns()
    vi.restoreAllMocks()
})

describe('Place reporting flow on Web', () => {
    it('hides the report entry for private, pending, or deactivated places', async () => {
        const { unmount } = mountDetails(makeBrowse({ isPublic: false }))
        await waitFor(() =>
            expect(screen.getByText('Metro Accessible Restroom')).toBeInTheDocument(),
        )
        expect(screen.queryByRole('button', { name: /Report an issue/i })).toBeNull()
        unmount()

        const second = mountDetails(makeBrowse({ reviewStatus: 'PENDING' }))
        expect(screen.queryByRole('button', { name: /Report an issue/i })).toBeNull()
        second.unmount()

        mountDetails(makeBrowse({ deactivated: true }))
        expect(screen.queryByRole('button', { name: /Report an issue/i })).toBeNull()
    })

    it('requires login for anonymous visitors and resumes into the report dialog once authenticated', async () => {
        vi.spyOn(sessionApi, 'fetchMe')
            .mockRejectedValueOnce(new ApiError(401, 'Unauthorized'))
            .mockResolvedValue(user)
        vi.spyOn(sessionApi, 'login').mockResolvedValue(user)
        mountDetails(makeBrowse())
        const trigger = await screen.findByRole('button', { name: /Report an issue/i })
        await waitFor(() => expect(sessionApi.fetchMe).toHaveBeenCalled())
        fireEvent.click(trigger)
        const completeBtn = await screen.findByRole('button', { name: 'Complete login' })
        expect(screen.queryByRole('dialog')).toBeNull()

        fireEvent.click(completeBtn)
        expect(await screen.findByRole('dialog')).toBeInTheDocument()
        expect(screen.getByText('What is wrong with this place?')).toBeInTheDocument()
    })

    it('requires details for "Other issue", submits valid reports, and displays polite confirmation', async () => {
        const submitSpy = vi.spyOn(reportsApi, 'submitMarkerReport').mockResolvedValue({
            id: 7,
            markerId: 42,
            reason: 'other',
            detail: 'Ramp is blocked by construction.',
            status: 'PENDING',
            createdAt: '2026-12-11T08:00:00Z',
        })
        mountDetails(makeBrowse())
        const trigger = await screen.findByRole('button', { name: /Report an issue/i })
        await waitFor(() => expect(sessionApi.fetchMe).toHaveBeenCalled())
        fireEvent.click(trigger)

        const submitButton = await screen.findByRole('button', { name: 'Submit report' })
        expect(submitButton).toBeDisabled()

        fireEvent.click(screen.getByLabelText('Other issue'))
        expect(submitButton).toBeDisabled()

        const textarea = screen.getByLabelText('Details (required)')
        fireEvent.change(textarea, { target: { value: '  Ramp is blocked by construction.  ' } })
        expect(submitButton).toBeEnabled()

        fireEvent.click(submitButton)

        await waitFor(() =>
            expect(submitSpy).toHaveBeenCalledWith(
                42,
                { reason: 'other', detail: 'Ramp is blocked by construction.' },
                expect.any(AbortSignal),
            ),
        )
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(
            screen.getByText('Report submitted. Thank you for helping keep the map accurate.'),
        ).toBeInTheDocument()
    })

    it('surfaces localized errors for duplicate open reports (4091) and rate limits (42936)', async () => {
        const submitSpy = vi
            .spyOn(reportsApi, 'submitMarkerReport')
            .mockRejectedValueOnce(new ApiError(409, 'duplicate', { code: 4091 }))
            .mockRejectedValueOnce(
                new ApiError(429, 'rate limit', {
                    code: 42936,
                    retryAfterSeconds: 45,
                }),
            )

        mountDetails(makeBrowse(), 'zh')
        await waitFor(() => expect(sessionApi.fetchMe).toHaveBeenCalled())
        fireEvent.click(await screen.findByRole('button', { name: /举报问题/ }))
        fireEvent.click(await screen.findByLabelText('设施已关闭或不存在'))
        fireEvent.click(screen.getByRole('button', { name: '提交举报' }))

        expect(await screen.findByText('您已举报过该点位，管理员正在处理中。')).toBeInTheDocument()

        fireEvent.click(screen.getByLabelText('重复点位'))
        fireEvent.click(screen.getByRole('button', { name: '提交举报' }))

        expect(await screen.findByText(/举报过于频繁，请稍后再试/)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /秒后重试/ })).toBeDisabled()
        expect(submitSpy).toHaveBeenCalledTimes(2)
    })

    it('rejects HTTP 200 envelopes with non-zero code and preserves retryAfterSeconds inside submitMarkerReport', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response(
                        JSON.stringify({
                            code: 42936,
                            message: 'too many reports',
                            data: { retryAfterSeconds: 75 },
                        }),
                        {
                            status: 200,
                            headers: { 'Content-Type': 'application/json' },
                        },
                    ),
            ),
        )
        const err = await reportsApi
            .submitMarkerReport(0, { reason: 'duplicate' })
            .catch((value) => value)
        expect(err).toBeInstanceOf(ApiError)
        expect(err).toMatchObject({ code: 42936, retryAfterSeconds: 75 })
        expect(reportsApi.reportRetryDelaySeconds(err)).toBe(75)
        vi.unstubAllGlobals()
    })

    it('preserves report dialog across login detail refetch blip, restores focus on close, and persists cooldown across places', async () => {
        vi.spyOn(reportsApi, 'submitMarkerReport').mockRejectedValueOnce(
            new ApiError(429, 'rate limit', { code: 42936, retryAfterSeconds: 45 }),
        )
        const placeA = makeBrowse({ id: 42, title: 'Place A' })
        const emptyBrowse = { ...placeA, detail: null } as unknown as PlaceBrowse
        const placeB = makeBrowse({ id: 99, title: 'Place B' })
        const { rerender } = mountDetails(placeA)
        const trigger = await screen.findByRole('button', { name: /Report an issue/i })
        await waitFor(() => expect(sessionApi.fetchMe).toHaveBeenCalled())
        fireEvent.click(trigger)
        expect(await screen.findByRole('dialog')).toBeInTheDocument()

        // Simulate detail briefly disappearing during a refetch and coming back with the same ID.
        rerender(
            <MemoryRouter>
                <QueryClientProvider client={client}>
                    <LanguageProvider initialPreference="en">
                        <SessionProvider>
                            <AccountFlowProvider>
                                <PlaceDetails browse={emptyBrowse} />
                            </AccountFlowProvider>
                        </SessionProvider>
                    </LanguageProvider>
                </QueryClientProvider>
            </MemoryRouter>,
        )
        rerender(
            <MemoryRouter>
                <QueryClientProvider client={client}>
                    <LanguageProvider initialPreference="en">
                        <SessionProvider>
                            <AccountFlowProvider>
                                <PlaceDetails browse={placeA} />
                            </AccountFlowProvider>
                        </SessionProvider>
                    </LanguageProvider>
                </QueryClientProvider>
            </MemoryRouter>,
        )
        expect(screen.getByRole('dialog')).toBeInTheDocument()

        // Trigger rate limit, verify countdown is NOT inside role="alert", and close restores focus.
        fireEvent.click(screen.getByLabelText('Duplicate place'))
        fireEvent.click(screen.getByRole('button', { name: 'Submit report' }))
        const alertEl = await screen.findByRole('alert')
        expect(alertEl).toHaveTextContent('Too many reports submitted. Try again later.')
        expect(alertEl).not.toHaveTextContent(/Try again in/)

        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(screen.getByRole('button', { name: /Report an issue/i })).toHaveFocus()

        // Switch to another place — account-scoped cooldown persists.
        rerender(
            <MemoryRouter>
                <QueryClientProvider client={client}>
                    <LanguageProvider initialPreference="en">
                        <SessionProvider>
                            <AccountFlowProvider>
                                <PlaceDetails browse={placeB} />
                            </AccountFlowProvider>
                        </SessionProvider>
                    </LanguageProvider>
                </QueryClientProvider>
            </MemoryRouter>,
        )
        fireEvent.click(screen.getByRole('button', { name: /Report an issue/i }))
        expect(await screen.findByRole('button', { name: /Try again in/ })).toBeDisabled()
    })
})
