import { useUi } from '@/shared/i18n/ui'
import { useId, useState, type ComponentProps } from 'react'
import { DesignButton } from '@/shared/ui/design-primitives'
import { EyeIcon, EyeOffIcon } from '@/shared/ui/icons'
import { ApiError } from '@/shared/api/ApiError'
import loginIcon from '@/assets/figma/auth-login.svg'

export function AccountField({
    label,
    className = '',
    type,
    ...props
}: ComponentProps<'input'> & { label: string }) {
    const ui = useUi()
    const id = useId()
    const [revealed, setRevealed] = useState(false)
    const isPassword = type === 'password'
    return (
        <div className={`account-field ${className}`}>
            <label htmlFor={id}>{ui.message(label)}</label>
            <div className={`account-input-wrap ${isPassword ? 'has-toggle' : ''}`}>
                <input
                    id={id}
                    type={isPassword ? (revealed ? 'text' : 'password') : type}
                    {...props}
                    placeholder={
                        props.placeholder ? (ui.message(props.placeholder) ?? undefined) : undefined
                    }
                />
                {isPassword && (
                    <DesignButton
                        className="password-visibility-toggle"
                        aria-label={ui.text(revealed ? 'Hide password' : 'Show password')}
                        disabled={props.disabled}
                        onClick={() => setRevealed((current) => !current)}
                    >
                        {revealed ? <EyeOffIcon size={20} /> : <EyeIcon size={20} />}
                    </DesignButton>
                )}
            </div>
        </div>
    )
}
export function AccountSubmit({ children, ...props }: ComponentProps<typeof DesignButton>) {
    const ui = useUi()
    return (
        <DesignButton type="submit" className="account-submit" {...props}>
            <span>{typeof children === 'string' ? ui.message(children) : children}</span>
            <img src={loginIcon} alt="" width={24} height={24} />
        </DesignButton>
    )
}
export function usernameRuleError(value: string): string | null {
    if (value.includes('@')) return "Usernames can't contain @."
    return null
}
export function validEmailAddress(value: string): boolean {
    const email = value.trim().toLowerCase()
    const [local, domain, extra] = email.split('@')
    if (
        !local ||
        !domain ||
        extra !== undefined ||
        /\s/.test(email) ||
        local.startsWith('.') ||
        local.endsWith('.') ||
        email.includes('..')
    )
        return false
    const encoder = new TextEncoder()
    if (encoder.encode(email).length > 254 || encoder.encode(local).length > 64) return false
    const labels = domain.split('.')
    return (
        labels.length >= 2 &&
        labels.every((label) => label && !label.startsWith('-') && !label.endsWith('-'))
    )
}
export function passwordError(value: string, registration = false): string | null {
    if (value.length >= (registration ? 8 : 4) && new TextEncoder().encode(value).length <= 72)
        return null
    return registration
        ? 'Use at least 8 characters and no more than 72 UTF-8 bytes for your password.'
        : 'Use at least 4 characters and no more than 72 UTF-8 bytes for your password.'
}
export function retryDelaySeconds(error: unknown): number {
    if (!(error instanceof ApiError)) return 0
    if (
        error.status !== 429 &&
        error.code !== 40023 &&
        error.code !== 50321 &&
        error.code !== 50322
    )
        return 0
    if (
        error.retryAfterSeconds !== undefined &&
        Number.isFinite(error.retryAfterSeconds) &&
        error.retryAfterSeconds >= 0
    )
        return Math.min(86400, error.retryAfterSeconds)
    try {
        const body: unknown = JSON.parse(error.body ?? '{}')
        if (
            body &&
            typeof body === 'object' &&
            'data' in body &&
            body.data &&
            typeof body.data === 'object' &&
            'retryAfterSeconds' in body.data
        ) {
            const seconds = body.data.retryAfterSeconds
            if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0)
                return Math.min(86400, seconds)
        }
    } catch {
        /* A malformed response must not hide the original error. */
    }
    return error.code === 42931 ? 3600 : 60
}
export function accountError(error: unknown): string {
    if (error instanceof ApiError) {
        if (error.code === 4002)
            return 'This email is already registered. Sign in or use another email.'
        if (error.code === 4005) return "Usernames can't contain @."
        if (error.code === 4006) return 'Current password is incorrect. Please try again.'
        if (error.code === 4007)
            return 'Use at least 8 characters and no more than 72 UTF-8 bytes for your password.'
        if (error.code === 4008) return 'Choose another username. You can reuse your current code.'
        if (error.code === 40021) return 'Verification code is invalid or expired.'
        if (error.code === 40022) return 'Enter a valid email address.'
        if (error.code === 40023)
            return 'We couldn’t deliver the code. Check your email address or use another one.'
        if (error.code === 50321)
            return 'Email verification is temporarily unavailable. Try again later.'
        if (error.code === 50322)
            return 'Delivery was not confirmed. The new code is invalid. Try a previous unexpired code or request another after the countdown.'
        if (error.code === 4031) return 'Admin accounts cannot be self-deleted.'
        if (error.code === 42935) return 'Too many account deletion attempts. Try again later.'
        if (error.code === 42934) return 'Too many password change attempts. Try again later.'
        if (error.code === 42933) return 'Too many sign-in attempts. Try again later.'
        if (error.code === 42931) return 'Too many incorrect codes. Try again in one hour.'
    }
    if (error instanceof Error) {
        if (error.message === '账号已创建，请稍后登录')
            return 'Your account was created. Please log in when the service is available.'
        if (error.message === '原密码错误或新密码不合法')
            return 'Check your current password and the new password.'
        return error.message
    }
    return 'The request could not be completed. Try again.'
}
