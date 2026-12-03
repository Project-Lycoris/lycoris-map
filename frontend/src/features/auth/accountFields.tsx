import { useUi } from '@/shared/i18n/ui'
import { useId, type ComponentProps } from 'react'
import { DesignButton } from '@/shared/ui/design-primitives'
import { ApiError } from '@/shared/api/ApiError'
import loginIcon from '@/assets/figma/auth-login.svg'

export function AccountField({
    label,
    className = '',
    ...props
}: ComponentProps<'input'> & { label: string }) {
    const ui = useUi()
    const id = useId()
    return (
        <label className={`account-field ${className}`} htmlFor={id}>
            <span>{ui.message(label)}</span>
            <input
                id={id}
                {...props}
                placeholder={
                    props.placeholder ? (ui.message(props.placeholder) ?? undefined) : undefined
                }
            />
        </label>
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
export function passwordError(value: string): string | null {
    if (value.length < 4 || new TextEncoder().encode(value).length > 72)
        return 'Use at least 4 characters and no more than 72 UTF-8 bytes for your password.'
    return null
}
export function retryDelaySeconds(error: unknown): number {
    if (!(error instanceof ApiError) || error.status !== 429) return 0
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
            if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0)
                return Math.min(86400, seconds)
        }
    } catch {
        /* A malformed response must not hide the original error. */
    }
    return error.code === 42931 ? 3600 : 60
}
export function accountError(error: unknown): string {
    if (error instanceof ApiError) {
        if (error.code === 4005) return "Usernames can't contain @."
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
