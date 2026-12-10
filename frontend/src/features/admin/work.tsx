import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ApiError } from '@/shared/api/ApiError'
import { privateKeys, publicKeys } from '@/shared/query/keys'
import { AlertTriangle, Info } from 'lucide-react'
import { Alert, Card, CardFooter, CardHeader, CardTitle, ShadcnButton } from './shadcn/primitives'
import { useAdminAccess } from './useAdminAccess'
import { useAdminUi } from './ui'
type Admin = ReturnType<typeof useAdminAccess>
type Confirmation = {
    label: string
    detail: string
    destructive?: boolean
    action: (signal: AbortSignal) => Promise<unknown>
    onSuccess?: () => void
}
type Work = Pick<Admin, 'run' | 'prefix' | 'session'> & {
    busy: boolean
    confirm: (value: Confirmation) => void
    clearConfirmation: () => void
    mutate: (action: Confirmation['action'], onSuccess?: () => void) => Promise<boolean>
}
const Context = createContext<Work | null>(null)
export function useAdminWork() {
    const value = useContext(Context)
    if (!value) throw new Error('Admin work missing')
    return value
}
export function AdminWork({ admin, children }: { admin: Admin; children: ReactNode }) {
    const ui = useAdminUi(),
        client = useQueryClient(),
        [busy, setBusy] = useState(false),
        running = useRef(false),
        mutationRound = useRef(0)
    const [confirmation, setConfirmation] = useState<Confirmation | null>(null),
        [message, setMessage] = useState('')
    const trigger = useRef<HTMLElement | null>(null)
    const restore = () => {
        requestAnimationFrame(() => {
            if (trigger.current?.isConnected && !trigger.current.matches(':disabled'))
                trigger.current.focus()
            else document.getElementById('admin-title')?.focus()
        })
    }
    useEffect(() => {
        if (!confirmation) return
        const escape = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !event.isComposing) {
                event.preventDefault()
                setConfirmation(null)
                restore()
            }
        }
        window.addEventListener('keydown', escape)
        return () => window.removeEventListener('keydown', escape)
    }, [confirmation])
    const mutate: Work['mutate'] = async (action, onSuccess) => {
        if (running.current || admin.session.busy) return false
        const scope = admin.session.scope!,
            store = admin.session.store!
        const round = ++mutationRound.current
        running.current = true
        setBusy(true)
        setMessage('')
        setConfirmation(null)
        let success = false
        try {
            await admin.run(action)
            success = true
            if (store.isCurrent(scope)) {
                onSuccess?.()
                setMessage('Completed.')
            }
        } catch (error) {
            if (
                store.isCurrent(scope) &&
                !(error instanceof DOMException && error.name === 'AbortError')
            )
                setMessage(
                    error instanceof ApiError && error.status === 409
                        ? 'The item changed. Review the refreshed list.'
                        : !(error instanceof ApiError) || error.status === 0 || error.status >= 500
                          ? 'The outcome could not be confirmed. Refresh and inspect the item before trying again.'
                          : 'The request failed. Refresh and try again.',
                )
        } finally {
            // A completed write must not stay busy behind paused/offline reads.
            // Refresh only the active admin data; map/account caches become stale
            // without flooding the session queue with unrelated requests.
            running.current = false
            if (store.isCurrent(scope)) {
                setBusy(false)
                restore()
                void Promise.all([
                    client.invalidateQueries(
                        {
                            queryKey: admin.prefix,
                            predicate: (query) =>
                                query.queryKey.at(-1) !== 'access' &&
                                (!success || !query.queryKey.includes('current')),
                        },
                        { throwOnError: true },
                    ),
                    client.invalidateQueries({
                        queryKey: [...admin.prefix, 'current'],
                        refetchType: 'none',
                    }),
                    client.invalidateQueries({
                        queryKey: privateKeys.scope(scope),
                        predicate: (query) => !query.queryKey.includes('admin'),
                        refetchType: 'none',
                    }),
                    client.invalidateQueries({
                        queryKey: publicKeys.markers(),
                        refetchType: 'none',
                    }),
                ]).catch(() => {
                    if (success && store.isCurrent(scope) && mutationRound.current === round)
                        setMessage(
                            'Saved, but the list could not refresh. Refresh before reviewing another item.',
                        )
                })
            }
        }

        return success
    }
    return (
        <Context
            value={{
                ...admin,
                busy,
                clearConfirmation: () => setConfirmation(null),
                confirm: (value) => {
                    trigger.current =
                        document.activeElement instanceof HTMLElement
                            ? document.activeElement
                            : null
                    setConfirmation(value)
                },
                mutate,
            }}
        >
            {confirmation && (
                <section
                    className="mb-4"
                    role="alertdialog"
                    aria-modal="false"
                    aria-labelledby="admin-confirm-title"
                    aria-describedby="admin-confirm-detail"
                >
                    <Card className="border-[var(--sa-warning-border)] shadow-sm">
                        <CardHeader className="flex-row items-start gap-2.5 space-y-0 pb-2">
                            <AlertTriangle
                                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--sa-warning-text)]"
                                aria-hidden="true"
                            />
                            <div className="min-w-0 space-y-1">
                                <CardTitle
                                    id="admin-confirm-title"
                                    className="text-sm font-semibold"
                                >
                                    {confirmation.label}
                                </CardTitle>
                                <p
                                    id="admin-confirm-detail"
                                    className="text-sm text-[var(--sa-muted-foreground)]"
                                >
                                    {confirmation.detail}
                                </p>
                            </div>
                        </CardHeader>
                        <CardFooter className="justify-end border-t-0 pt-1">
                            <ShadcnButton
                                variant={confirmation.destructive ? 'destructive' : 'default'}
                                size="sm"
                                onClick={() =>
                                    void mutate(confirmation.action, confirmation.onSuccess)
                                }
                            >
                                {ui.message('Confirm')}
                            </ShadcnButton>
                            <ShadcnButton
                                variant="outline"
                                size="sm"
                                autoFocus
                                onClick={() => {
                                    setConfirmation(null)
                                    restore()
                                }}
                            >
                                {ui.message('Cancel')}
                            </ShadcnButton>
                        </CardFooter>
                    </Card>
                </section>
            )}
            {message && (
                <Alert role="status" className="mb-4 flex items-center gap-2">
                    <Info
                        className="h-4 w-4 shrink-0 text-[var(--sa-muted-foreground)]"
                        aria-hidden="true"
                    />
                    <span>{ui.message(message)}</span>
                </Alert>
            )}
            {children}
        </Context>
    )
}
