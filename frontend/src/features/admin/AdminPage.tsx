import { useEffect, useSyncExternalStore, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, MapPin } from 'lucide-react'
import { useAdminAccess } from './useAdminAccess'
import { useAdminUi } from './ui'
import { AdminWork } from './work'
import { Moderation } from './Moderation'
import { Users } from './Users'
import { AuditLog } from './AuditLog'
import { OverviewDashboard } from './OverviewDashboard'
import { ReportsQueue } from './ReportsQueue'
import { AdminShell, useAdminTheme } from './shadcn/AdminShell'
import { Card, CardContent, CardHeader, CardTitle, ShadcnButton } from './shadcn/primitives'
import { AuthForm } from '@/features/auth/AuthForm'
import { useAccountFlow } from '@/features/auth/AccountFlow'
import { cn } from '@/shared/lib/cn'
import '@/features/auth/account.css'
import './shadcn/shadcn-admin.css'

export default function AdminPage({ footer }: { footer?: ReactNode } = {}) {
    const admin = useAdminAccess(),
        ui = useAdminUi(),
        flow = useAccountFlow()!,
        route = useLocation(),
        client = useQueryClient()
    const { theme, toggleTheme } = useAdminTheme()
    const { session, access } = admin
    const state =
        session.status === 'anonymous'
            ? 'anonymous'
            : session.status === 'checking'
              ? 'checking'
              : session.status === 'error'
                ? 'error'
                : access.isError
                  ? 'error'
                  : (access.data ?? 'checking')

    const pendingCount = useSyncExternalStore(
        (onStoreChange) => client.getQueryCache().subscribe(onStoreChange),
        () => {
            if (state !== 'ready') return undefined
            // ReviewQueue stores a flat ReviewItem[] under [...prefix, 'review', language].
            const reviewQueries = client.getQueriesData<unknown[]>({
                queryKey: [...admin.prefix, 'review'],
            })
            for (const [, data] of reviewQueries) {
                if (Array.isArray(data)) {
                    return data.length
                }
            }
            const statsQueries = client.getQueriesData<{
                summary?: { totalPending?: number }
            }>({ queryKey: [...admin.prefix, 'stats'] })
            for (const [, data] of statsQueries) {
                if (typeof data?.summary?.totalPending === 'number') {
                    return data.summary.totalPending
                }
            }
            return undefined
        },
    )

    const pendingReportsCount = useSyncExternalStore(
        (onStoreChange) => client.getQueryCache().subscribe(onStoreChange),
        () => {
            if (state !== 'ready') return undefined
            let bestCount: number | undefined
            let bestUpdatedAt = -1
            for (const query of client
                .getQueryCache()
                .findAll({ queryKey: [...admin.prefix, 'reports'] })) {
                const data = query.state.data as { pendingCount?: unknown } | undefined
                if (
                    typeof data?.pendingCount === 'number' &&
                    query.state.dataUpdatedAt >= bestUpdatedAt
                ) {
                    bestCount = data.pendingCount
                    bestUpdatedAt = query.state.dataUpdatedAt
                }
            }
            for (const query of client
                .getQueryCache()
                .findAll({ queryKey: [...admin.prefix, 'stats'] })) {
                const data = query.state.data as
                    { summary?: { pendingReports?: unknown } } | undefined
                if (
                    typeof data?.summary?.pendingReports === 'number' &&
                    query.state.dataUpdatedAt > bestUpdatedAt
                ) {
                    bestCount = data.summary.pendingReports
                    bestUpdatedAt = query.state.dataUpdatedAt
                }
            }
            return bestCount
        },
    )

    useEffect(() => {
        document.title = `${ui.message('Administration')} · Lycoris`
        return () => {
            document.title = 'Lycoris'
        }
    }, [ui.language])

    useEffect(() => {
        if (state !== 'ready')
            client.removeQueries({
                queryKey: admin.prefix,
                predicate: (q) => q.queryKey.at(-1) !== 'access',
            })
    }, [state, client, session.epoch, admin.prefix])

    if (state !== 'ready') {
        return (
            <div
                className={cn('shadcn-admin flex min-h-dvh flex-col', theme === 'dark' && 'dark')}
                lang={ui.language}
            >
                <main className="flex flex-1 flex-col items-center justify-center px-4 py-12">
                    <div className="mb-6 flex w-full max-w-md items-center justify-between">
                        <Link
                            to={`/?lang=${ui.language}`}
                            onClick={() => flow.close()}
                            className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--sa-muted-foreground)] no-underline hover:text-[var(--sa-foreground)]"
                        >
                            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                            <span>{ui.message('Back to map')}</span>
                        </Link>
                        <div className="inline-flex items-center gap-2 text-sm font-semibold">
                            <span className="flex h-6 w-6 items-center justify-center rounded-md bg-[var(--sa-primary)] text-[var(--sa-primary-foreground)]">
                                <MapPin className="h-3.5 w-3.5" aria-hidden="true" />
                            </span>
                            <h1 id="admin-title" tabIndex={-1} className="text-sm font-semibold">
                                {ui.message('Administration')}
                            </h1>
                        </div>
                    </div>
                    <Card className="w-full max-w-md">
                        {state === 'anonymous' ? (
                            <>
                                <CardHeader>
                                    <CardTitle className="text-xl font-semibold">
                                        {ui.message(
                                            flow.view === 'reset'
                                                ? 'Reset Password'
                                                : flow.view === 'register'
                                                  ? 'Register'
                                                  : 'Login',
                                        )}
                                    </CardTitle>
                                </CardHeader>
                                <CardContent>
                                    <AuthForm
                                        key={flow.view}
                                        register={flow.view === 'register'}
                                        reset={flow.view === 'reset'}
                                    />
                                </CardContent>
                            </>
                        ) : (
                            <CardContent className="space-y-4 pt-6 text-center">
                                <p
                                    role="status"
                                    className="text-sm text-[var(--sa-muted-foreground)]"
                                >
                                    {ui.message(
                                        state === 'denied'
                                            ? 'Access denied.'
                                            : state === 'checking'
                                              ? 'Checking access…'
                                              : 'Could not confirm access. Try again.',
                                    )}
                                </p>
                                {state !== 'checking' && (
                                    <ShadcnButton
                                        onClick={() =>
                                            session.status === 'error'
                                                ? void session.store?.refresh()
                                                : void access.refetch()
                                        }
                                    >
                                        {ui.message('Try again')}
                                    </ShadcnButton>
                                )}
                            </CardContent>
                        )}
                    </Card>
                </main>
                {footer}
            </div>
        )
    }

    return (
        <AdminShell
            user={session.user}
            pendingCount={pendingCount}
            pendingReportsCount={pendingReportsCount}
            theme={theme}
            onToggleTheme={toggleTheme}
            onBackToMap={() => flow.close()}
            footer={footer}
        >
            <AdminWork
                key={`${session.epoch}:${session.scope?.publicId}:${route.pathname}`}
                admin={admin}
            >
                {route.pathname === '/admin/overview' ? (
                    <OverviewDashboard />
                ) : route.pathname === '/admin/reports' ? (
                    <ReportsQueue />
                ) : route.pathname === '/admin/usr' ? (
                    <Users />
                ) : route.pathname === '/admin/log' ? (
                    <AuditLog />
                ) : (
                    <Moderation all={route.pathname === '/admin/all'} />
                )}
            </AdminWork>
        </AdminShell>
    )
}
