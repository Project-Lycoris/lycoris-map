import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AppProviders } from '@/app/providers'
import { AccountDialog } from './AccountDialog'
import { AccountEntry } from './AccountEntry'
import { useSession } from './SessionProvider'
import { BookmarkButton } from '@/features/bookmarks/BookmarkButton'
import { syntheticPlace } from '@/features/dev/placeFixtures'
import type { PlaceBrowse } from '@/features/places/usePlaceBrowse'
import type { User } from '@/shared/api/users'
import * as api from '@/shared/api/session'
import * as adminApi from '@/features/admin/api'
import * as places from '@/shared/api/privatePlaces'
import { ApiError } from '@/shared/api/ApiError'
import { BrowserDraftJournal } from '@/features/contributions/DraftJournal'
import { clearPendingAccountDeletion, readPendingAccountDeletion } from './pendingDeletion'

const account = (id: string): User => ({
    publicId: id,
    username: id,
    email: 'synthetic@example.test',
    nickname: null,
    avatarUrl: null,
    pronouns: null,
    signature: null,
})
let server: User | null
function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((r) => {
        resolve = r
    })
    return { promise, resolve }
}
beforeEach(() => {
    server = null
    vi.spyOn(api, 'fetchMe').mockImplementation(async () => server)
    vi.spyOn(api, 'login').mockImplementation(async () => (server = account('A')))
    vi.spyOn(api, 'register').mockImplementation(async () => (server = account('A')))
    vi.spyOn(places, 'readFavorites').mockResolvedValue([])
    vi.spyOn(places, 'setFavorite').mockResolvedValue(undefined)
    vi.spyOn(places, 'readCreatedPlaces').mockResolvedValue([
        syntheticPlace({
            isPublic: false,
            reviewStatus: 'PENDING',
            title: 'Synthetic private place',
        }),
    ])
})
afterEach(() => {
    cleanup()
    clearPendingAccountDeletion()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})
it('releases the avatar object URL when the confirmed account changes', async () => {
    const created = vi.fn(() => 'blob:synthetic-avatar'),
        revoked = vi.fn()
    class TestURL extends URL {
        static override createObjectURL = created
        static override revokeObjectURL = revoked
    }
    vi.stubGlobal('URL', TestURL)
    vi.spyOn(api, 'fetchMyAvatar').mockResolvedValue(new Blob(['synthetic'], { type: 'image/png' }))
    server = { ...account('A'), avatarUrl: '/uploads/synthetic-avatar.png' }
    setup()
    await waitFor(() => expect(created).toHaveBeenCalled())
    server = account('B')
    fireEvent.click(screen.getByText('Recheck session'))
    await waitFor(() => expect(revoked).toHaveBeenCalledWith('blob:synthetic-avatar'))
    expect(document.querySelector('.account-avatar-image')).not.toBeInTheDocument()
})
it('loads the account avatar after a Cookie login finishes', async () => {
    class TestURL extends URL {
        static override createObjectURL = vi.fn(() => 'blob:login-avatar')
        static override revokeObjectURL = vi.fn()
    }
    vi.stubGlobal('URL', TestURL)
    vi.mocked(api.login).mockImplementation(
        async () => (server = { ...account('A'), avatarUrl: '/uploads/synthetic-avatar.png' }),
    )
    vi.spyOn(api, 'fetchMyAvatar').mockResolvedValue(new Blob(['synthetic'], { type: 'image/png' }))
    setup()
    await openAccount()
    login()
    await waitFor(() =>
        expect(document.querySelector('.account-avatar-image')).toHaveAttribute(
            'src',
            'blob:login-avatar',
        ),
    )
    expect(api.fetchMyAvatar).toHaveBeenCalledTimes(1)
})
function Harness() {
    const session = useSession()
    return (
        <>
            <div data-testid="persistent-map" />
            <AccountEntry />
            <BookmarkButton place={syntheticPlace()} language="en" />
            <button onClick={() => void session.store?.refresh()}>Recheck session</button>
            <AccountDialog
                browse={{ language: 'en', location: { position: null } } as PlaceBrowse}
                onSelect={() => undefined}
            />
        </>
    )
}
function setup() {
    render(
        <StrictMode>
            <AppProviders>
                <Harness />
            </AppProviders>
        </StrictMode>,
    )
}
async function openAccount() {
    await waitFor(() =>
        expect(screen.getByRole('button', { name: server ? 'Account' : 'Login' })).toBeEnabled(),
    )
    fireEvent.click(screen.getByRole('button', { name: server ? 'Account' : 'Login' }))
}
function login() {
    fireEvent.change(screen.getByLabelText('Email or Username'), { target: { value: 'A' } })
    fireEvent.change(screen.getByLabelText('Password', { exact: true }), {
        target: { value: 'synthetic-password' },
    })
    fireEvent.submit(screen.getByLabelText('Password', { exact: true }).closest('form')!)
}

it('resumes an anonymous bookmark exactly once after login without remounting the map', async () => {
    setup()
    const map = screen.getByTestId('persistent-map')
    fireEvent.click(screen.getByRole('button', { name: 'Bookmark place' }))
    login()
    await waitFor(() => expect(places.setFavorite).toHaveBeenCalledTimes(1))
    expect(vi.mocked(places.setFavorite).mock.calls[0]?.slice(0, 2)).toEqual([1, true])
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByTestId('persistent-map')).toBe(map)
})
it('cancelling login clears the queued bookmark and restores keyboard focus', async () => {
    setup()
    const button = screen.getByRole('button', { name: 'Bookmark place' })
    button.focus()
    fireEvent.click(button)
    fireEvent.click(screen.getByRole('button', { name: 'Close account window' }))
    await waitFor(() => expect(button).toHaveFocus())
    await openAccount()
    login()
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(places.setFavorite).not.toHaveBeenCalled()
})
it('registers with a six-digit code even without crypto.randomUUID', async () => {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) })
    setup()
    await openAccount()
    fireEvent.click(screen.getByRole('button', { name: 'Register Here.' }))
    expect(screen.getByLabelText('Verification Code')).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Email', { exact: true }), {
        target: { value: 'S4@example.test' },
    })
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Verification Code'), { target: { value: '123456' } })
    expect((screen.getByLabelText('Username') as HTMLInputElement).value).toMatch(
        /^Lycoris_[a-f0-9]{12}$/,
    )
    fireEvent.change(screen.getByLabelText('Username', { exact: true }), {
        target: { value: 'S4' },
    })
    fireEvent.change(screen.getByLabelText('Password', { exact: true }), {
        target: { value: 'synthetic-password' },
    })
    fireEvent.change(screen.getByLabelText('Verification Code'), { target: { value: '123456' } })
    fireEvent.submit(screen.getByLabelText('Password', { exact: true }).closest('form')!)
    await waitFor(() =>
        expect(api.register).toHaveBeenCalledWith({
            username: 'S4',
            email: 's4@example.test',
            verificationCode: '123456',
            password: 'synthetic-password',
        }),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
})
it('does not let a late login close a newly opened registration window', async () => {
    const response = deferred<User | null>()
    vi.mocked(api.login).mockImplementation(async () => {
        await response.promise
        return (server = account('A'))
    })
    setup()
    await openAccount()
    login()
    await waitFor(() => expect(api.login).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Close account window' }))
    await openAccount()
    // Switching is intentionally disabled while a Cookie write runs; the new
    // login window itself still belongs to a separate opening round.
    await act(async () => {
        response.resolve(account('A'))
    })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Login' })).toBeInTheDocument()
    expect(places.setFavorite).not.toHaveBeenCalled()
})
it('clears password fields when /me reports another account', async () => {
    server = account('A')
    setup()
    await openAccount()
    fireEvent.click(screen.getByRole('button', { name: 'Change Password' }))
    fireEvent.change(screen.getByLabelText('Current Password'), { target: { value: 'old-A' } })
    fireEvent.change(screen.getByLabelText('New Password'), { target: { value: 'new-A' } })
    fireEvent.change(screen.getByLabelText('Confirm Password'), { target: { value: 'new-A' } })
    server = account('B')
    fireEvent.click(screen.getByText('Recheck session'))
    await waitFor(() => expect(screen.getByLabelText('Current Password')).toHaveValue(''))
    expect(screen.getByLabelText('New Password')).toHaveValue('')
    expect(screen.getByLabelText('Confirm Password')).toHaveValue('')
})
it('does not reopen a password window after the user closes it during submission', async () => {
    const response = deferred<void>()
    vi.spyOn(api, 'changePassword').mockReturnValue(response.promise)
    server = account('A')
    setup()
    await openAccount()
    fireEvent.click(screen.getByRole('button', { name: 'Change Password' }))
    for (const label of ['Current Password', 'New Password', 'Confirm Password'])
        fireEvent.change(screen.getByLabelText(label), { target: { value: 'synthetic-password' } })
    fireEvent.submit(screen.getByLabelText('Current Password').closest('form')!)
    await waitFor(() => expect(api.changePassword).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Close account window' }))
    await act(async () => {
        response.resolve()
    })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})
it('reports logout failure and retains the confirmed account', async () => {
    vi.spyOn(api, 'logout').mockRejectedValue(new ApiError(503, 'Service unavailable'))
    server = account('A')
    setup()
    await openAccount()
    fireEvent.click(screen.getByRole('button', { name: 'Logout' }))
    expect(await screen.findByText('Service unavailable')).toBeInTheDocument()
    expect(screen.getByLabelText('Nickname')).toBeInTheDocument()
})
it('shows own private places without publishing them into the map', async () => {
    server = account('A')
    setup()
    await openAccount()
    fireEvent.click(screen.getByRole('button', { name: 'My Places' }))
    expect(await screen.findByText('Synthetic private place')).toBeInTheDocument()
    expect(screen.getByText(/Private · pending/)).toBeInTheDocument()
    expect(screen.getByTestId('persistent-map')).toBeEmptyDOMElement()
})

it.each(['login', 'register'])(
    'closes the mobile %s window with its visible cross',
    async (view) => {
        vi.stubGlobal('matchMedia', () => ({
            matches: true,
            addEventListener: () => {},
            removeEventListener: () => {},
        }))
        setup()
        await openAccount()
        if (view === 'register') {
            fireEvent.click(screen.getByRole('button', { name: 'Register Here.' }))
            fireEvent.change(screen.getByLabelText('Email'), {
                target: { value: 'test@example.test' },
            })
            fireEvent.change(screen.getByLabelText('Verification Code'), {
                target: { value: '123456' },
            })
        }
        fireEvent.change(screen.getByLabelText('Password', { exact: true }), {
            target: { value: 'synthetic-draft' },
        })
        const close = screen.getByRole('button', { name: 'Close account window' })
        expect(close.querySelector('svg')).not.toBeNull()
        fireEvent.click(close)
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
        await openAccount()
        expect(screen.getByLabelText('Password', { exact: true })).toHaveValue('')
        expect(api.login).not.toHaveBeenCalled()
        expect(api.register).not.toHaveBeenCalled()
    },
)

it('sends a code, prevents immediate resend and reports a server cooldown', async () => {
    const send = vi.spyOn(api, 'sendEmailCode').mockRejectedValue(
        new ApiError(429, 'Too many incorrect codes. Try again in one hour.', {
            code: 42931,
            body: JSON.stringify({ data: { retryAfterSeconds: 3600 } }),
        }),
    )
    setup()
    await openAccount()
    fireEvent.click(screen.getByRole('button', { name: 'Register Here.' }))
    fireEvent.change(screen.getByLabelText('Email', { exact: true }), {
        target: { value: 'TEST@example.test' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))
    await waitFor(() => expect(send).toHaveBeenCalledWith('test@example.test', 'register', 'en'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many incorrect codes')
    expect(screen.getByRole('button', { name: /Resend in/ })).toBeDisabled()
    expect(screen.getByLabelText('Verification Code')).toBeDisabled()
})
it('shows the login rate limit and disables sign-in until the countdown ends', async () => {
    const loginCall = vi.spyOn(api, 'login').mockRejectedValue(
        new ApiError(429, 'Too many sign-in attempts. Try again later.', {
            code: 42933,
            body: JSON.stringify({ data: { retryAfterSeconds: 2 } }),
        }),
    )
    setup()
    await openAccount()
    login()
    await waitFor(() => expect(loginCall).toHaveBeenCalled())
    expect(await screen.findByRole('alert')).toHaveTextContent(
        'Too many sign-in attempts. Try again later.',
    )
    expect(screen.getByRole('button', { name: /Try again in \d+s/ })).toBeDisabled()
    await waitFor(() => expect(screen.getByRole('button', { name: /^Login$/ })).toBeEnabled(), {
        timeout: 4000,
    })
})
it('uses retryAfterSeconds from a real transport 429 response', async () => {
    vi.mocked(api.login).mockRestore()
    vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
            if (String(input).includes('/api/login'))
                return new Response(
                    JSON.stringify({
                        code: 42933,
                        message: 'Too many sign-in attempts. Try again later.',
                        data: { retryAfterSeconds: 7 },
                    }),
                    { status: 429, headers: { 'content-type': 'application/json' } },
                )
            return new Response('', { status: 404 })
        }),
    )
    setup()
    await openAccount()
    login()
    // The countdown comes from the transport-populated `ApiError.body`, not the
    // 60-second fallback.
    expect(await screen.findByRole('button', { name: 'Try again in 7s' })).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent(
        'Too many sign-in attempts. Try again later.',
    )
})
it('finishes password recovery then returns to login without signing in', async () => {
    const reset = vi.spyOn(api, 'resetPassword').mockResolvedValue(undefined)
    vi.spyOn(api, 'sendEmailCode').mockResolvedValue({
        retryAfterSeconds: 35,
        expiresInSeconds: 300,
    })
    setup()
    await openAccount()
    fireEvent.click(screen.getByRole('button', { name: 'Forgot password?' }))
    fireEvent.change(screen.getByLabelText('Email', { exact: true }), {
        target: { value: 'TEST@example.test' },
    })
    fireEvent.change(screen.getByLabelText('New Password'), { target: { value: 'new-secret' } })
    fireEvent.change(screen.getByLabelText('Confirm Password'), { target: { value: 'new-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))
    await screen.findByText('Code sent. Valid for 5:00.')
    expect(screen.getByRole('button', { name: 'Resend in 35s' })).toBeDisabled()
    expect(screen.getByLabelText('Verification Code')).toHaveFocus()
    fireEvent.change(screen.getByLabelText('Verification Code'), { target: { value: '654321' } })
    fireEvent.submit(screen.getByLabelText('New Password').closest('form')!)
    await waitFor(() =>
        expect(reset).toHaveBeenCalledWith({
            email: 'test@example.test',
            verificationCode: '654321',
            newPassword: 'new-secret',
        }),
    )
    expect(
        await screen.findByText('Password reset. Please log in with your new password.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Login$/ })).toBeInTheDocument()
    expect(api.login).not.toHaveBeenCalled()
})

it('blocks registration usernames containing @ before submitting', async () => {
    const registerSpy = vi.spyOn(api, 'register').mockResolvedValue(account('A'))
    setup()
    await openAccount()
    fireEvent.click(screen.getByRole('button', { name: 'Register Here.' }))
    fireEvent.change(screen.getByLabelText('Email', { exact: true }), {
        target: { value: 'alice@example.test' },
    })
    fireEvent.change(screen.getByLabelText('Verification Code'), { target: { value: '123456' } })
    fireEvent.change(screen.getByLabelText('Username', { exact: true }), {
        target: { value: 'alice@example.test' },
    })
    fireEvent.change(screen.getByLabelText('Password', { exact: true }), {
        target: { value: 'secret123' },
    })
    fireEvent.change(screen.getByLabelText('Verification Code'), { target: { value: '123456' } })
    expect(screen.getByText("Usernames can't contain @.")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Register' })).toBeDisabled()
    expect(registerSpy).not.toHaveBeenCalled()
})

it('shows localized feedback when password change hits code 42934', async () => {
    server = account('A')
    vi.spyOn(api, 'changePassword').mockRejectedValue(
        new ApiError(429, 'Too many password changes', {
            code: 42934,
            requestId: 'req-42934',
            body: JSON.stringify({ code: 42934, data: { retryAfterSeconds: 120 } }),
        }),
    )
    setup()
    await openAccount()
    fireEvent.click(await screen.findByRole('button', { name: 'Change Password' }))
    fireEvent.change(screen.getByLabelText('Current Password'), { target: { value: 'old-secret' } })
    fireEvent.change(screen.getByLabelText('New Password'), { target: { value: 'new-secret' } })
    fireEvent.change(screen.getByLabelText('Confirm Password'), {
        target: { value: 'new-secret' },
    })
    fireEvent.submit(screen.getByLabelText('Current Password').closest('form')!)
    expect(await screen.findByRole('alert')).toHaveTextContent(
        'Too many password change attempts. Try again later.',
    )
})

it('deletes the account after password confirmation, awaits draft purge, and shows busy state without login flicker', async () => {
    server = account('A')
    const deleteGate = deferred<void>()
    const purgeGate = deferred<void>()
    const deleteSpy = vi.spyOn(api, 'deleteAccount').mockImplementation(async () => {
        await deleteGate.promise
        server = null
    })
    const clearSpy = vi
        .spyOn(BrowserDraftJournal.prototype, 'clearOwner')
        .mockImplementation(() => purgeGate.promise)
    setup()
    await openAccount()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Account' }))
    expect(screen.getByText('This action is permanent and cannot be undone')).toBeInTheDocument()
    const submitBtn = screen.getByRole('button', { name: 'Delete Account Permanently' })
    expect(submitBtn).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Current Password'), { target: { value: 'my-pass' } })
    expect(submitBtn).toBeEnabled()
    fireEvent.click(submitBtn)

    try {
        // In-flight deletion shows dedicated deleting status (never "Checking your session…" or Login button).
        expect(await screen.findByText('Deleting your account…')).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Login' })).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Back to account' })).toBeDisabled()
        expect(readPendingAccountDeletion()).toBeNull()

        await act(async () => {
            deleteGate.resolve()
            await Promise.resolve()
        })
        await waitFor(() => expect(clearSpy).toHaveBeenCalledWith('A'))
        expect(readPendingAccountDeletion()).toBe('A')
        // Must not report success until serialized draft erasure finishes.
        expect(
            screen.queryByText('Your account has been permanently deleted.'),
        ).not.toBeInTheDocument()

        await act(async () => {
            purgeGate.resolve()
            await Promise.resolve()
        })
        await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith({ password: 'my-pass' }))
        expect(await screen.findByRole('heading', { name: 'Login' })).toBeInTheDocument()
        expect(screen.getByRole('alert')).toHaveTextContent(
            'Your account has been permanently deleted.',
        )
        expect(readPendingAccountDeletion()).toBeNull()
    } finally {
        deleteGate.resolve()
        purgeGate.resolve()
    }
})

it('shows localized feedback and a live reactive 42935 cooldown countdown across session epoch remounts', async () => {
    server = account('A')
    const deleteSpy = vi
        .spyOn(api, 'deleteAccount')
        .mockRejectedValueOnce(new ApiError(400, '当前密码错误', { code: 4006 }))
        .mockRejectedValueOnce(new ApiError(403, '管理员账号无法自主注销', { code: 4031 }))
        .mockRejectedValueOnce(
            new ApiError(429, 'Too many attempts', {
                code: 42935,
                body: JSON.stringify({ code: 42935, data: { retryAfterSeconds: 90 } }),
            }),
        )
    setup()
    await openAccount()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Account' }))

    fireEvent.change(screen.getByLabelText('Current Password'), { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: 'Delete Account Permanently' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
        'Current password is incorrect. Please try again.',
    )

    fireEvent.change(screen.getByLabelText('Current Password'), { target: { value: 'admin' } })
    fireEvent.click(screen.getByRole('button', { name: 'Delete Account Permanently' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
        'Admin accounts cannot be self-deleted.',
    )

    fireEvent.change(screen.getByLabelText('Current Password'), { target: { value: 'again' } })
    fireEvent.click(screen.getByRole('button', { name: 'Delete Account Permanently' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
        'Too many account deletion attempts. Try again later.',
    )
    const cooldownBtn = await screen.findByRole('button', { name: /Try again in (89|90)s/ })
    expect(cooldownBtn).toBeDisabled()
    expect(readPendingAccountDeletion()).toBeNull()
    expect(deleteSpy).toHaveBeenCalledTimes(3)
})

it('keeps drafts when the delete response is lost and the session becomes anonymous', async () => {
    server = account('A')
    vi.spyOn(api, 'deleteAccount').mockImplementation(async () => {
        server = null
        throw new TypeError('Failed to fetch')
    })
    const clearSpy = vi.spyOn(BrowserDraftJournal.prototype, 'clearOwner').mockResolvedValue()
    setup()
    await openAccount()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Account' }))
    fireEvent.change(screen.getByLabelText('Current Password'), { target: { value: 'my-pass' } })
    fireEvent.click(screen.getByRole('button', { name: 'Delete Account Permanently' }))

    expect(
        await screen.findByText(
            'Account deletion could not be confirmed. Your drafts have been kept.',
        ),
    ).toBeInTheDocument()
    expect(clearSpy).not.toHaveBeenCalled()
    expect(readPendingAccountDeletion()).toBeNull()
})

it('does not purge a legacy unconfirmed deletion on an anonymous restart', async () => {
    localStorage.setItem(
        'lycoris.pending_account_deletion',
        JSON.stringify({ publicId: 'A', createdAt: Date.now() }),
    )
    const clearSpy = vi.spyOn(BrowserDraftJournal.prototype, 'clearOwner').mockResolvedValue()
    setup()
    await openAccount()
    await screen.findByRole('heading', { name: 'Login' })
    expect(clearSpy).not.toHaveBeenCalled()
    expect(readPendingAccountDeletion()).toBeNull()
})

it('retries an acknowledged cleanup on restart for the original owner only', async () => {
    localStorage.setItem(
        'lycoris.pending_account_deletion',
        JSON.stringify({ publicId: 'A', createdAt: Date.now(), confirmed: true }),
    )
    server = account('B')
    const clearSpy = vi.spyOn(BrowserDraftJournal.prototype, 'clearOwner').mockResolvedValue()
    setup()
    await waitFor(() => expect(clearSpy).toHaveBeenCalledWith('A'))
    expect(clearSpy).not.toHaveBeenCalledWith('B')
    await waitFor(() => expect(readPendingAccountDeletion()).toBeNull())
})

it('shows an upfront notice for admin accounts on the Delete Account screen', async () => {
    server = account('ADMIN-1')
    vi.spyOn(adminApi, 'readUsers').mockResolvedValue({
        page: 0,
        size: 1,
        totalPages: 1,
        totalElements: 1,
        items: [],
    })
    setup()
    await openAccount()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Account' }))
    expect(
        await screen.findByText(
            'Admin accounts cannot be self-deleted. Contact another administrator if changes are needed.',
        ),
    ).toBeInTheDocument()
    expect(
        screen.queryByRole('button', { name: 'Delete Account Permanently' }),
    ).not.toBeInTheDocument()
})

it('keeps a failed send cooldown per email across recovery, without stale alerts', async () => {
    vi.spyOn(api, 'sendEmailCode').mockRejectedValueOnce(
        new ApiError(503, 'unavailable', {
            code: 50321,
            retryAfterSeconds: 47,
            body: JSON.stringify({ data: { retryAfterSeconds: 11 } }),
        }),
    )
    setup()
    await openAccount()
    fireEvent.click(screen.getByRole('button', { name: 'Register Here.' }))
    const email = screen.getByLabelText('Email')
    fireEvent.change(email, { target: { value: 'bad@' } })
    expect(screen.getByRole('button', { name: 'Send code' })).toBeDisabled()
    fireEvent.change(email, { target: { value: 'EX@example.test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
        'Email verification is temporarily unavailable',
    )
    expect(screen.getByRole('button', { name: /Resend in 4[67]s/ })).toBeDisabled()
    fireEvent.change(email, { target: { value: 'other@example.test' } })
    expect(screen.getByRole('button', { name: 'Send code' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Login Here.' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Forgot password?' }))
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ex@example.test' } })
    expect(screen.getByRole('button', { name: /Resend in 4[67]s/ })).toBeDisabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})
it.each([
    [503, 50321, undefined, /Resend in (59|60)s/, 'temporarily unavailable'],
    [400, 40023, 38, /Resend in 3[78]s/, 'Check your email address'],
    [503, 50322, 24, /Resend in 2[34]s/, 'previous unexpired code'],
] as const)(
    'handles delivery failure %i/%i without locking a previous code',
    async (status, code, retryAfterSeconds, countdown, message) => {
        vi.spyOn(api, 'sendEmailCode').mockRejectedValueOnce(
            new ApiError(status, 'delivery', { code, retryAfterSeconds }),
        )
        setup()
        await openAccount()
        fireEvent.click(screen.getByRole('button', { name: 'Register Here.' }))
        const email = screen.getByLabelText('Email')
        fireEvent.change(email, { target: { value: 'test@example.test' } })
        const previous = screen.getByLabelText('Verification Code')
        fireEvent.change(previous, { target: { value: '123456' } })
        fireEvent.click(screen.getByRole('button', { name: 'Send code' }))
        expect(await screen.findByRole('alert')).toHaveTextContent(message)
        expect(screen.getByRole('button', { name: countdown })).toBeDisabled()
        expect(previous).toHaveValue('123456')
        expect(previous).toBeEnabled()
        fireEvent.change(email, { target: { value: 'other@example.test' } })
        expect(screen.getByRole('button', { name: 'Send code' })).toBeEnabled()
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    },
)
function submitRegistration() {
    fireEvent.click(screen.getByRole('button', { name: 'Register Here.' }))
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'test@example.test' } })
    fireEvent.change(screen.getByLabelText('Verification Code'), { target: { value: '123456' } })
    const pass = screen.getByLabelText('Password')
    fireEvent.change(pass, { target: { value: 'long-pass' } })
    fireEvent.submit(pass.closest('form')!)
}
it.each(['register', 'reset'])(
    'clears and focuses only the rejected verification code on %s',
    async (mode) => {
        const reset = mode === 'reset'
        const action = reset ? vi.spyOn(api, 'resetPassword') : vi.mocked(api.register)
        const requestId = '080bc216-88c7-4d0b-99db-79598ee2aa35'
        action.mockRejectedValueOnce(new ApiError(400, 'invalid', { code: 40021, requestId }))
        setup()
        await openAccount()
        fireEvent.click(
            screen.getByRole('button', { name: reset ? 'Forgot password?' : 'Register Here.' }),
        )
        const email = screen.getByLabelText('Email')
        fireEvent.change(email, { target: { value: 'test@example.test' } })
        const code = screen.getByLabelText('Verification Code')
        fireEvent.change(code, { target: { value: '123456' } })
        const password = screen.getByLabelText(reset ? 'New Password' : 'Password')
        const other = screen.getByLabelText(reset ? 'Confirm Password' : 'Username')
        const value = reset ? 'long-pass' : 'new-name'
        fireEvent.change(password, { target: { value: 'long-pass' } })
        fireEvent.change(other, { target: { value } })
        fireEvent.submit(password.closest('form')!)
        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('Verification code is invalid or expired.')
        expect(alert).toHaveTextContent(`Request ID ${requestId}`)
        expect(code).toHaveValue('')
        expect(code).toHaveFocus()
        expect(email).toHaveValue('test@example.test')
        expect(password).toHaveValue('long-pass')
        expect(other).toHaveValue(value)
        const submit = screen.getByRole('button', { name: reset ? 'Reset Password' : 'Register' })
        expect(submit).toBeDisabled()
        fireEvent.click(submit)
        expect(action).toHaveBeenCalledOnce()
        fireEvent.change(code, { target: { value: '654321' } })
        expect(screen.queryByText(/Request ID/)).not.toBeInTheDocument()
        expect(submit).toBeEnabled()
    },
)
it('keeps a usable code on 50322 and never shows a stale or unsafe request ID', async () => {
    vi.spyOn(api, 'sendEmailCode').mockRejectedValueOnce(
        new ApiError(503, 'unavailable', { code: 50322, requestId: 'req.send-1' }),
    )
    vi.mocked(api.register)
        .mockRejectedValueOnce(
            new ApiError(503, '账号已创建，请稍后登录', {
                code: 50322,
                requestId: 'req.submit-2',
            }),
        )
        .mockRejectedValueOnce(
            new ApiError(400, 'duplicate', {
                code: 4008,
                requestId: 'invalid@example.test',
            }),
        )
        .mockRejectedValueOnce(new ApiError(503, 'unavailable', { requestId: 'req.submit-4' }))
    setup()
    await openAccount()
    fireEvent.click(screen.getByRole('button', { name: 'Register Here.' }))
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'test@example.test' } })
    const code = screen.getByLabelText('Verification Code')
    fireEvent.change(code, { target: { value: '123456' } })
    const pass = screen.getByLabelText('Password')
    fireEvent.change(pass, { target: { value: 'long-pass' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))
    expect(await screen.findByText('Request ID req.send-1')).toBeInTheDocument()
    fireEvent.submit(pass.closest('form')!)
    expect(await screen.findByText('Request ID req.submit-2')).toBeInTheDocument()
    expect(screen.queryByText('Request ID req.send-1')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('previous unexpired code')
    expect(code).toHaveValue('123456')
    fireEvent.submit(pass.closest('form')!)
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose another username')
    expect(screen.queryByText(/Request ID/)).not.toBeInTheDocument()
    expect(code).toHaveValue('123456')
    fireEvent.submit(pass.closest('form')!)
    expect(await screen.findByText('Request ID req.submit-4')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('couldn’t confirm registration')
    fireEvent.change(pass, { target: { value: 'short' } })
    fireEvent.submit(pass.closest('form')!)
    expect(screen.getByRole('alert')).toHaveTextContent('Use at least 8')
    expect(screen.queryByText(/Request ID/)).not.toBeInTheDocument()
})
it.each([
    new ApiError(503, 'Please sign in', { code: 50323 }),
    new ApiError(503, '账号已创建，请稍后登录', { code: 503 }),
    new ApiError(503, '账号已创建，请稍后登录'),
    null,
])('moves a confirmed signup without a session to a clean login form (%#)', async (error) => {
    if (error) vi.mocked(api.register).mockRejectedValueOnce(error)
    else vi.mocked(api.register).mockResolvedValueOnce(account('A'))
    setup()
    await openAccount()
    submitRegistration()
    expect(await screen.findByRole('alert')).toHaveTextContent('Your account was created')
    expect(screen.getByRole('heading', { name: 'Login' })).toBeInTheDocument()
    expect(screen.getByLabelText('Password')).toHaveValue('')
    expect(screen.queryByLabelText('Verification Code')).not.toBeInTheDocument()
    expect(api.register).toHaveBeenCalledOnce()
    expect(api.login).not.toHaveBeenCalled()
})
it.each([
    new ApiError(503, 'Unavailable'),
    new ApiError(503, '账号已创建，请稍后登录', { code: 50399 }),
    new ApiError(503, '账号已创建，请稍后登录。', { code: 503 }),
    new ApiError(400, '账号已创建，请稍后登录', { code: 50323 }),
    new ApiError(400, '账号已创建，请稍后登录'),
    ApiError.network('offline'),
    null,
])(
    'does not claim creation or an email conflict on an uncertain registration (%#)',
    async (error) => {
        if (error) vi.mocked(api.register).mockRejectedValueOnce(error)
        else vi.mocked(api.register).mockResolvedValueOnce(null)
        setup()
        await openAccount()
        submitRegistration()
        expect(await screen.findByRole('alert')).toHaveTextContent('couldn’t confirm registration')
        expect(api.register).toHaveBeenCalledOnce()
    },
)
it('never resumes a queued bookmark for another session after signup', async () => {
    vi.mocked(api.register).mockImplementationOnce(async () => {
        server = account('B')
        return account('A')
    })
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'Bookmark place' }))
    submitRegistration()
    expect(await screen.findByRole('alert')).toHaveTextContent('Your account was created')
    expect(places.setFavorite).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: 'Login' })).toBeInTheDocument()
})
it('does not reopen a dismissed registration when session confirmation fails', async () => {
    const response = deferred<User | null>()
    vi.mocked(api.register).mockReturnValueOnce(response.promise)
    setup()
    await openAccount()
    submitRegistration()
    await waitFor(() => expect(api.register).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByRole('button', { name: 'Close account window' }))
    await act(async () => {
        response.resolve(account('A'))
    })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Login' })).toBeEnabled())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})
it('returns to email entry after the server consumes a code for an already registered email', async () => {
    vi.mocked(api.register).mockRejectedValueOnce(new ApiError(400, 'duplicate', { code: 4002 }))
    vi.spyOn(api, 'sendEmailCode').mockResolvedValue({
        retryAfterSeconds: 48,
        expiresInSeconds: 600,
    })
    setup()
    await openAccount()
    fireEvent.click(screen.getByRole('button', { name: 'Register Here.' }))
    const email = screen.getByLabelText('Email')
    fireEvent.change(email, { target: { value: 'used@example.test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }))
    await screen.findByText(/Code sent\./)
    const code = screen.getByLabelText('Verification Code')
    fireEvent.change(code, { target: { value: '123456' } })
    const password = screen.getByLabelText('Password')
    fireEvent.change(password, { target: { value: 'long-pass' } })
    fireEvent.submit(password.closest('form')!)
    expect(await screen.findByRole('alert')).toHaveTextContent('This email is already registered')
    expect(email).toHaveFocus()
    expect(code).toHaveValue('')
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()
    expect(screen.queryByText(/Code sent\./)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Resend in/ })).toBeDisabled()
    fireEvent.change(email, { target: { value: 'other@example.test' } })
    expect(screen.getByRole('button', { name: 'Send code' })).toBeEnabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})
it('rejects short registration passwords, and lets a user resolve a duplicate name with the same code', async () => {
    vi.mocked(api.register).mockRejectedValueOnce(new ApiError(400, 'duplicate', { code: 4008 }))
    setup()
    await openAccount()
    fireEvent.click(screen.getByRole('button', { name: 'Register Here.' }))
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'test@example.test' } })
    fireEvent.change(screen.getByLabelText('Verification Code'), { target: { value: '123456' } })
    const pass = screen.getByLabelText('Password')
    fireEvent.change(pass, { target: { value: 'short' } })
    fireEvent.submit(pass.closest('form')!)
    expect(screen.getByRole('alert')).toHaveTextContent('Use at least 8')
    expect(api.register).not.toHaveBeenCalled()
    fireEvent.change(pass, { target: { value: 'long-pass' } })
    fireEvent.submit(pass.closest('form')!)
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose another username')
    expect(screen.getByLabelText('Verification Code')).toHaveValue('123456')
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'renamed' } })
    fireEvent.submit(pass.closest('form')!)
    await waitFor(() =>
        expect(api.register).toHaveBeenLastCalledWith({
            username: 'renamed',
            password: 'long-pass',
            email: 'test@example.test',
            verificationCode: '123456',
        }),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
})
