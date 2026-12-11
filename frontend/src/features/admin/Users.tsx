import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { KeyRound, RefreshCw, Search, ShieldCheck, UserCheck, UserX } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { Badge, Card, Input, ShadcnButton, Skeleton } from './shadcn/primitives'
import { useAdminWork } from './work'
import { useAdminUi } from './ui'
import * as api from './api'
import { Pagination } from './Moderation'

export function Users() {
    const work = useAdminWork(),
        ui = useAdminUi(),
        [params] = useSearchParams(),
        [search, setSearch] = useState(() => params.get('q') ?? ''),
        [filter, setFilter] = useState({ q: '', page: 0 })
    // Audit-log links arrive with `?q=<publicId>`; keep the field in sync.
    useEffect(() => {
        const fromUrl = params.get('q')
        if (fromUrl !== null && fromUrl !== search) setSearch(fromUrl)
    }, [params])
    useEffect(() => {
        const timer = setTimeout(() => setFilter({ q: search.trim(), page: 0 }), 300)
        return () => clearTimeout(timer)
    }, [search])
    const query = useQuery({
        queryKey: [...work.prefix, 'users', filter],
        retry: false,
        gcTime: 0,
        queryFn: ({ signal }) => work.run((s) => api.readUsers(filter.page, filter.q, s), signal),
    })
    const total = Math.max(1, query.data?.totalPages ?? 1)
    useEffect(() => {
        if (query.data && filter.page >= total)
            setFilter((previous) => ({ ...previous, page: total - 1 }))
    }, [query.data, filter.page, total])
    const action = (user: api.AdminUser, kind: 'disable' | 'restore' | 'reset-password') =>
        work.confirm({
            label: `${ui.message(kind === 'disable' ? 'Disable' : kind === 'restore' ? 'Restore' : 'Reset password')} · ${user.username || user.publicId} #${user.id}`,
            detail: ui.message(
                kind === 'disable'
                    ? 'This disables the account and invalidates its sessions.'
                    : kind === 'reset-password'
                      ? 'This resets the password to the server-configured default and invalidates existing sessions.'
                      : 'Restore this account?',
            ),
            destructive: kind !== 'restore',
            action: (signal) => api.changeUser(user.id, kind, signal),
        })

    const statusText = query.isError
        ? 'The request failed. Refresh and try again.'
        : query.isFetching
          ? 'Please wait…'
          : !query.data?.items.length
            ? 'No items.'
            : ''

    return (
        <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
                        {ui.message('Users')}
                    </h2>
                    <p className="mt-0.5 text-sm text-[var(--sa-muted-foreground)]">
                        {ui.message('Manage accounts, review status, and reset credentials')}
                    </p>
                </div>
                <ShadcnButton
                    variant="outline"
                    size="sm"
                    disabled={work.busy || query.isFetching}
                    onClick={() => void query.refetch()}
                >
                    <RefreshCw
                        className={cn('h-3.5 w-3.5', query.isFetching && 'animate-spin')}
                        aria-hidden="true"
                    />
                    <span>{ui.message('Refresh')}</span>
                </ShadcnButton>
            </div>

            <Card className="p-3 sm:p-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <label className="relative block w-full sm:max-w-sm">
                        <span className="sr-only">{ui.message('Search users')}</span>
                        <Search
                            className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[var(--sa-muted-foreground)]"
                            aria-hidden="true"
                        />
                        <Input
                            type="search"
                            className="pl-9"
                            placeholder={ui.message('Search users')}
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            maxLength={255}
                        />
                    </label>
                    {query.data && (
                        <p className="text-xs text-[var(--sa-muted-foreground)] tabular-nums">
                            {query.data.totalElements.toLocaleString()} {ui.message('items')}
                        </p>
                    )}
                </div>
            </Card>

            <div
                role="status"
                aria-live="polite"
                className={cn(
                    query.isError
                        ? 'rounded-lg border border-[var(--sa-destructive-border)] bg-[var(--sa-destructive-soft)] px-4 py-3 text-sm text-[var(--sa-destructive-text)]'
                        : 'text-sm text-[var(--sa-muted-foreground)]',
                    !statusText && 'sr-only',
                )}
            >
                {statusText ? ui.message(statusText) : ''}
            </div>

            {query.isPending && !query.isError && (
                <Card className="divide-y divide-[var(--sa-border)]">
                    {[0, 1, 2, 3].map((row) => (
                        <div key={row} className="flex items-center justify-between gap-4 p-4">
                            <div className="flex items-center gap-3">
                                <Skeleton className="h-9 w-9 rounded-full" />
                                <div className="space-y-1.5">
                                    <Skeleton className="h-4 w-32" />
                                    <Skeleton className="h-3 w-44" />
                                </div>
                            </div>
                            <Skeleton className="h-8 w-24" />
                        </div>
                    ))}
                </Card>
            )}

            {!query.isError && query.data && query.data.items.length > 0 && (
                <Card className="overflow-hidden">
                    <div
                        className="hidden border-b border-[var(--sa-border)] bg-[var(--sa-muted)]/50 px-4 py-2.5 text-xs font-medium text-[var(--sa-muted-foreground)] xl:grid xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1.25fr)_84px_84px_210px] xl:items-center xl:gap-4"
                        aria-hidden="true"
                    >
                        <span>{ui.message('User')}</span>
                        <span>{ui.message('Email')}</span>
                        <span>{ui.message('Role')}</span>
                        <span>{ui.message('Status')}</span>
                        <span className="text-right">{ui.message('Actions')}</span>
                    </div>
                    <div className="divide-y divide-[var(--sa-border)]">
                        {query.data.items.map((user) => {
                            const displayName = user.nickname || user.username || user.publicId
                            const initials = Array.from(displayName)
                                .slice(0, 2)
                                .join('')
                                .toUpperCase()
                            const isSelf = user.publicId === work.session.user?.publicId
                            return (
                                <article
                                    key={user.id}
                                    className="grid grid-cols-1 gap-3 px-4 py-3.5 transition-colors hover:bg-[var(--sa-muted)]/35 xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1.25fr)_84px_84px_210px] xl:items-center xl:gap-4"
                                >
                                    <div className="flex min-w-0 items-center gap-3">
                                        <span
                                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--sa-secondary)] text-xs font-semibold text-[var(--sa-secondary-foreground)]"
                                            aria-hidden="true"
                                        >
                                            {initials}
                                        </span>
                                        <div className="min-w-0">
                                            <h3 className="truncate text-sm font-medium text-[var(--sa-foreground)]">
                                                {displayName}
                                            </h3>
                                            <p className="truncate text-xs text-[var(--sa-muted-foreground)]">
                                                {user.username || user.publicId} · #{user.id}
                                            </p>
                                        </div>
                                    </div>

                                    <p
                                        className="truncate text-xs text-[var(--sa-muted-foreground)] sm:text-sm"
                                        title={user.email || undefined}
                                    >
                                        {user.email || '—'}
                                    </p>

                                    <div className="flex flex-wrap items-center gap-1.5 xl:contents">
                                        <div>
                                            <Badge
                                                variant={
                                                    user.role === 'ADMIN' ? 'default' : 'secondary'
                                                }
                                            >
                                                {user.role === 'ADMIN' && (
                                                    <ShieldCheck
                                                        className="h-3 w-3"
                                                        aria-hidden="true"
                                                    />
                                                )}
                                                <span>
                                                    {ui.message(
                                                        user.role === 'ADMIN' ? 'Admin' : 'User',
                                                    )}
                                                </span>
                                            </Badge>
                                        </div>
                                        <div>
                                            <Badge
                                                variant={
                                                    user.selfDeleted
                                                        ? 'outline'
                                                        : user.deleted
                                                          ? 'destructive'
                                                          : 'success'
                                                }
                                            >
                                                {ui.message(
                                                    user.selfDeleted
                                                        ? 'Self-deleted'
                                                        : user.deleted
                                                          ? 'Disabled'
                                                          : 'Active',
                                                )}
                                            </Badge>
                                        </div>
                                    </div>

                                    <div className="flex flex-wrap items-center gap-2 xl:justify-end">
                                        <ShadcnButton
                                            variant={user.deleted ? 'outline' : 'destructive'}
                                            size="sm"
                                            disabled={
                                                work.busy ||
                                                user.selfDeleted ||
                                                (!user.deleted && isSelf)
                                            }
                                            onClick={() =>
                                                action(user, user.deleted ? 'restore' : 'disable')
                                            }
                                        >
                                            {user.deleted ? (
                                                <UserCheck
                                                    className="h-3.5 w-3.5"
                                                    aria-hidden="true"
                                                />
                                            ) : (
                                                <UserX className="h-3.5 w-3.5" aria-hidden="true" />
                                            )}
                                            <span>
                                                {ui.message(user.deleted ? 'Restore' : 'Disable')}
                                            </span>
                                        </ShadcnButton>
                                        <ShadcnButton
                                            variant="outline"
                                            size="sm"
                                            disabled={work.busy || user.deleted}
                                            onClick={() => action(user, 'reset-password')}
                                        >
                                            <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                                            <span>{ui.message('Reset password')}</span>
                                        </ShadcnButton>
                                    </div>
                                </article>
                            )
                        })}
                    </div>
                </Card>
            )}

            <div className="flex flex-col items-center justify-between gap-2 pt-1 sm:flex-row">
                <p className="text-xs text-[var(--sa-muted-foreground)] tabular-nums">
                    {(query.data?.totalElements ?? 0).toLocaleString()} {ui.message('items')}
                </p>
                <Pagination
                    page={filter.page}
                    total={total}
                    busy={work.busy || query.isFetching}
                    change={(page) => setFilter({ ...filter, page })}
                />
            </div>
        </section>
    )
}
