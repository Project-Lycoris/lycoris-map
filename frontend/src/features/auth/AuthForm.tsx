import { useUi } from '@/shared/i18n/ui'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { DesignButton } from '@/shared/ui/design-primitives'
import { randomUuid } from '@/shared/lib/randomUuid'
import { ApiError } from '@/shared/api/ApiError'
import { sendEmailCode } from '@/shared/api/session'
import { useAccountFlow } from './AccountFlow'
import { useSession } from './SessionProvider'
import {
    AccountField,
    AccountSubmit,
    accountError,
    passwordError,
    retryDelaySeconds,
    usernameRuleError,
    validEmailAddress,
} from './accountFields'

const legacyCreatedMessage = '账号已创建，请稍后登录'
function notice(message: string, cause?: unknown) {
    const id = cause instanceof ApiError ? cause.requestId : undefined
    return { message, requestId: id && /^[a-z0-9._-]{1,128}$/i.test(id) ? id : undefined }
}
function AuthAlert({ message, requestId }: ReturnType<typeof notice>) {
    const ui = useUi()
    return (
        <p className="account-status" role="alert">
            {ui.message(message)}
            {requestId && (
                <span className="account-request-id">
                    {ui.text('Request ID {id}', { id: requestId })}
                </span>
            )}
        </p>
    )
}

export function AuthForm({ register, reset = false }: { register: boolean; reset?: boolean }) {
    const ui = useUi(),
        usernameRuleId = useId(),
        session = useSession(),
        flow = useAccountFlow()!
    const emailInput = useRef<HTMLInputElement>(null)
    const focusAfterSubmit = useRef<'email' | 'code' | null>(null)
    const codeInput = useRef<HTMLInputElement>(null)
    const passwordInput = useRef<HTMLInputElement>(null)
    const [showCredentials, setShowCredentials] = useState(!register)
    const [emailBlurred, setEmailBlurred] = useState(false)
    const passwordRuleId = useId()
    const [identity, setIdentity] = useState(() =>
            register ? `Lycoris_${randomUuid().replace(/-/g, '').slice(0, 12)}` : '',
        ),
        [email, setEmail] = useState(''),
        [password, setPassword] = useState('')
    const [confirmation, setConfirmation] = useState(''),
        [code, setCode] = useState('')
    const [error, setSubmitError] = useState<ReturnType<typeof notice> | null>(null),
        [sendError, setSendError] = useState<ReturnType<typeof notice> | null>(null)
    const setError = (message: string | null, cause?: unknown) =>
        setSubmitError(message ? notice(message, cause) : null)
    const [sending, setSending] = useState(false),
        [expiresAt, setExpiresAt] = useState(0),
        [loginLockUntil, setLoginLockUntil] = useState(0)
    const [now, setNow] = useState(Date.now)
    const verification = register || reset,
        busy = session.busy || sending
    const normalized = email.trim().toLowerCase()
    const validEmail = validEmailAddress(normalized)
    const deadline = verification ? flow.codeDeadlines.get(normalized) : undefined
    const sendUntil = deadline?.resendAt ?? 0
    const lockUntil = deadline?.lockedUntil ?? loginLockUntil
    useEffect(() => {
        if (!busy && focusAfterSubmit.current) {
            const target = focusAfterSubmit.current === 'code' ? codeInput : emailInput
            focusAfterSubmit.current = null
            target.current?.focus()
        }
    }, [busy, error])
    useEffect(() => {
        if (code.length === 6 && showCredentials && document.activeElement === codeInput.current)
            passwordInput.current?.focus()
    }, [code, showCredentials])
    useEffect(() => {
        if (expiresAt > 0) codeInput.current?.focus()
    }, [expiresAt])
    useEffect(() => {
        const target = Math.max(sendUntil, lockUntil, expiresAt)
        const current = Date.now()
        setNow(current)
        if (target <= current) return
        const timer = window.setInterval(() => {
            const current = Date.now()
            setNow(current)
            if (current >= target) window.clearInterval(timer)
        }, 1000)
        return () => window.clearInterval(timer)
    }, [sendUntil, lockUntil, expiresAt])
    const validity = Math.max(0, Math.ceil((expiresAt - now) / 1000))
    const validityTime = `${Math.floor(validity / 60)}:${String(validity % 60).padStart(2, '0')}`
    const remaining = Math.max(0, Math.ceil((Math.max(sendUntil, lockUntil) - now) / 1000))
    const locked = lockUntil > now
    const usernameRejected = register && usernameRuleError(identity) !== null
    const resetVerification = () => {
        setExpiresAt(0)
        setShowCredentials(!register)
        setError(null)
        setSendError(null)
        setCode('')
        setPassword('')
        setConfirmation('')
    }
    const signInAfterRegistration = () => {
        if (!flow.isCurrent(flow.round)) return
        resetVerification()
        flow.setView('login')
        flow.notify('Your account was created. Please log in with your new password.')
    }
    const failed = (error: unknown, fromSend = false) => {
        const delay = retryDelaySeconds(error)
        const time = Date.now()
        const until = time + delay * 1000
        if (
            delay &&
            verification &&
            error instanceof ApiError &&
            (fromSend || error.code === 42931 || error.code === 42932)
        )
            flow.rememberCodeDeadline(normalized, until, error.code === 42931)
        if (!flow.isCurrent(flow.round)) return
        setNow(time)
        if (fromSend) {
            setSendError(notice(accountError(error), error))
        } else {
            // A duplicate email consumes the code. A username conflict can reuse it.
            if (register && error instanceof ApiError && error.code === 4002) {
                resetVerification()
                focusAfterSubmit.current = 'email'
            } else if (verification && error instanceof ApiError && error.code === 40021) {
                setCode('')
                focusAfterSubmit.current = 'code'
            }
            setError(accountError(error), verification ? error : undefined)
        }
        if (!verification && error instanceof ApiError && error.code === 42933)
            setLoginLockUntil(until)
    }
    const send = async () => {
        if (busy || remaining) return
        if (!validEmail) return
        setSending(true)
        setError(null)
        setSendError(null)
        try {
            const receipt = await sendEmailCode(
                normalized,
                reset ? 'reset_password' : 'register',
                ui.language,
            )
            const time = Date.now()
            flow.rememberCodeDeadline(normalized, time + receipt.retryAfterSeconds * 1000, false)
            if (flow.isCurrent(flow.round)) {
                setNow(time)
                setExpiresAt(time + receipt.expiresInSeconds * 1000)
                setCode('')
            }
        } catch (error) {
            failed(error, true)
        } finally {
            setSending(false)
        }
    }
    const submit = async (event: FormEvent) => {
        event.preventDefault()
        if (!session.store || busy || locked) return
        setSendError(null)
        if (verification && !validEmail) {
            setError('Enter a valid email address.')
            return
        }
        if (!showCredentials) {
            setError('Enter the six-digit verification code.')
            return
        }
        if ((!reset && !identity.trim()) || !password || (verification && !email.trim())) {
            setError('Please fill in all required fields.')
            return
        }
        const usernameError = register ? usernameRuleError(identity) : null
        if (usernameError) {
            setError(usernameError)
            return
        }
        const invalid = verification ? passwordError(password, register) : null
        if (invalid) {
            setError(invalid)
            return
        }
        if (verification && !/^\d{6}$/.test(code)) {
            setError('Enter the six-digit verification code.')
            return
        }
        if (reset && confirmation !== password) {
            setError('The new passwords do not match.')
            return
        }
        setError(null)
        try {
            if (reset) {
                await session.store.resetPassword({
                    email: email.trim().toLowerCase(),
                    verificationCode: code,
                    newPassword: password,
                })
                if (flow.isCurrent(flow.round)) {
                    flow.setView('login')
                    flow.notify('Password reset. Please log in with your new password.')
                }
            } else {
                if (register) {
                    const registered = await session.store.register({
                        username: identity.trim(),
                        email: email.trim().toLowerCase(),
                        password,
                        verificationCode: code,
                    })
                    if (
                        !registered ||
                        session.store.getSnapshot().scope?.publicId !== registered.publicId
                    )
                        return signInAfterRegistration()
                } else await session.store.login({ username: identity.trim(), password })
                await flow.authenticated(flow.round)
            }
            setPassword('')
            setConfirmation('')
            setCode('')
        } catch (error) {
            if (register && flow.isCurrent(flow.round)) {
                const legacyCreated =
                    error instanceof ApiError &&
                    (error.code === 503 || error.code === undefined) &&
                    error.message === legacyCreatedMessage
                if (
                    error instanceof ApiError &&
                    error.status === 503 &&
                    (error.code === 50323 || legacyCreated)
                )
                    return signInAfterRegistration()
                if (
                    !(error instanceof ApiError) ||
                    error.status === 0 ||
                    error.status === 408 ||
                    error.code === 50323 ||
                    legacyCreated ||
                    (error.status >= 500 && error.code !== 50321 && error.code !== 50322)
                ) {
                    setError(
                        'We couldn’t confirm registration. Try logging in before registering again.',
                        error,
                    )
                    return
                }
            }
            if (!verification) setPassword('')
            failed(error)
        }
    }
    return (
        <form className="auth-form" onSubmit={(event) => void submit(event)}>
            <div className="account-fields">
                {verification && (
                    <AccountField
                        label="Email"
                        ref={emailInput}
                        type="email"
                        autoComplete="email"
                        required
                        maxLength={254}
                        onBlur={() => setEmailBlurred(true)}
                        onFocus={() => setEmailBlurred(false)}
                        aria-invalid={(emailBlurred && !!normalized && !validEmail) || undefined}
                        value={email}
                        onChange={(event) => {
                            if (event.target.value.trim().toLowerCase() !== normalized)
                                resetVerification()
                            setEmail(event.target.value)
                        }}
                        disabled={busy}
                        autoCapitalize="none"
                        spellCheck={false}
                    />
                )}
                {verification && emailBlurred && normalized && !validEmail && (
                    <p className="account-status" role="alert">
                        {ui.text('Enter a valid email address.')}
                    </p>
                )}
                {verification && (
                    <div className="verification-row">
                        <AccountField
                            ref={codeInput}
                            label="Verification Code"
                            name="verificationCode"
                            autoComplete="one-time-code"
                            inputMode="numeric"
                            pattern="[0-9]{6}"
                            maxLength={6}
                            required
                            value={code}
                            onChange={(event) => {
                                const digits = event.target.value.replace(/\D/g, '').slice(0, 6)
                                setCode(digits)
                                if (digits.length === 6 && validEmail) setShowCredentials(true)
                                setError(null)
                            }}
                            disabled={busy || locked || !validEmail}
                        />
                        <DesignButton
                            className="verification-send"
                            disabled={busy || remaining > 0 || !validEmail}
                            aria-busy={sending}
                            onClick={() => void send()}
                        >
                            {ui.text(
                                sending
                                    ? 'Sending…'
                                    : remaining > 0
                                      ? 'Resend in {seconds}s'
                                      : 'Send code',
                                { seconds: remaining },
                            )}
                        </DesignButton>
                    </div>
                )}
                {sendError && <AuthAlert {...sendError} />}
                {expiresAt > 0 && !locked && !sendError && (
                    <p className="account-status" role="status" aria-live="off">
                        {validity > 0
                            ? ui.text('Code sent. Valid for {time}.', { time: validityTime })
                            : ui.text('Code expired. Request a new one.')}
                    </p>
                )}
                {register && !showCredentials && (
                    <p className="account-hint">
                        {ui.text('Enter your code to set up your username and password.')}
                    </p>
                )}
                {showCredentials && (
                    <>
                        {!reset && (
                            <>
                                <AccountField
                                    label={register ? 'Username' : 'Email or Username'}
                                    name="username"
                                    autoComplete="username"
                                    required
                                    maxLength={register ? 255 : undefined}
                                    value={identity}
                                    onChange={(event) => {
                                        setIdentity(event.target.value)
                                        setError(null)
                                    }}
                                    disabled={busy}
                                    aria-invalid={usernameRejected || undefined}
                                    aria-describedby={usernameRejected ? usernameRuleId : undefined}
                                    autoCapitalize="none"
                                    spellCheck={false}
                                />
                                {register && !usernameRejected && (
                                    <p className="account-hint">
                                        {ui.text('You can edit the suggested username.')}
                                    </p>
                                )}
                                {usernameRejected && (
                                    <p id={usernameRuleId} className="account-status" role="alert">
                                        {ui.text("Usernames can't contain @.")}
                                    </p>
                                )}
                            </>
                        )}
                        <AccountField
                            label={reset ? 'New Password' : 'Password'}
                            ref={passwordInput}
                            name="password"
                            type="password"
                            autoComplete={verification ? 'new-password' : 'current-password'}
                            required
                            value={password}
                            onChange={(event) => {
                                setPassword(event.target.value)
                                setError(null)
                            }}
                            aria-describedby={register ? passwordRuleId : undefined}
                            disabled={busy}
                        />
                        {reset && (
                            <AccountField
                                label="Confirm Password"
                                type="password"
                                autoComplete="new-password"
                                required
                                value={confirmation}
                                onChange={(event) => {
                                    setConfirmation(event.target.value)
                                    setError(null)
                                }}
                                disabled={busy}
                            />
                        )}
                        {register && (
                            <p id={passwordRuleId} className="account-hint">
                                {ui.text(
                                    'Use at least 8 characters and no more than 72 UTF-8 bytes for your password.',
                                )}
                            </p>
                        )}
                    </>
                )}
            </div>
            <p className="auth-switch">
                {reset ? (
                    <DesignButton
                        disabled={busy}
                        onClick={() => {
                            flow.notify(null)
                            flow.setView('login')
                        }}
                    >
                        {ui.text('Back to login')}
                    </DesignButton>
                ) : (
                    <>
                        {ui.text(register ? 'Already have an account?' : 'Haven’t got an account?')}{' '}
                        <DesignButton
                            disabled={busy}
                            onClick={() => {
                                flow.notify(null)
                                flow.setView(register ? 'login' : 'register')
                            }}
                        >
                            {ui.text(register ? 'Login Here.' : 'Register Here.')}
                        </DesignButton>
                    </>
                )}
                {!verification && (
                    <DesignButton
                        className="auth-forgot"
                        disabled={busy}
                        onClick={() => {
                            flow.notify(null)
                            flow.setView('reset')
                        }}
                    >
                        {ui.text('Forgot password?')}
                    </DesignButton>
                )}
            </p>
            {error ? (
                <AuthAlert {...error} />
            ) : flow.message ? (
                <AuthAlert {...notice(flow.message)} />
            ) : null}
            <AccountSubmit
                disabled={
                    busy ||
                    locked ||
                    usernameRejected ||
                    !showCredentials ||
                    (verification && code.length !== 6)
                }
                aria-busy={session.busy}
            >
                {locked
                    ? ui.text('Try again in {seconds}s', { seconds: remaining })
                    : session.busy
                      ? 'Please wait…'
                      : reset
                        ? 'Reset Password'
                        : register
                          ? 'Register'
                          : 'Login'}
            </AccountSubmit>
        </form>
    )
}
