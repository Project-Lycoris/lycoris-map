import { Link, useSearchParams } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, RefreshCw } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { Badge, Card, ShadcnButton, Skeleton } from './shadcn/primitives'
import { useAdminUi } from './ui'
import { useAdminWork } from './work'
import * as api from './api'
import { Pagination } from './Pagination'
import { fullTime, relativeTime } from './time'
import { localizedReason } from './reason'

function actionBadgeVariant(action: string): 'success' | 'destructive' | 'warning' | 'secondary' {
    if (action.includes('approve') || action.includes('restore') || action === 'report_resolve')
        return 'success'
    if (action.includes('reject') || action.includes('disable') || action.includes('deactivate'))
        return 'destructive'
    if (action.includes('reset') || action.includes('edit')) return 'warning'
    return 'secondary'
}

export function AuditLog() {
    const ui = useAdminUi(),
        work = useAdminWork(),
        [params, setParams] = useSearchParams()
    const page = Math.max(0, Number(params.get('page') ?? '0') || 0)
    const query = useQuery({
        queryKey: [...work.prefix, 'events', 'log', page],
        gcTime: 0,
        retry: false,
        queryFn: ({ signal }) =>
            work.run((s) => api.readModerationEvents({ page, size: 50 }, s), signal),
    })
    const missing = query.isError && api.isMissingRoute(query.error)
    const totalPages = Math.max(1, query.data?.totalPages ?? 1)
    const destination = (event: api.ModerationEvent) =>
        event.targetKind === 'user'
            ? `/admin/usr?q=${encodeURIComponent(String(event.targetId))}`
            : `/admin/all?markerId=${encodeURIComponent(String(event.markerId ?? event.targetId))}`
    const statusText = missing
        ? 'Server update required to view moderation history'
        : query.isError
          ? 'The request failed. Refresh and try again.'
          : query.isFetching
            ? 'Loading places…'
            : !query.data?.items.length
              ? 'No items.'
              : ''

    return (
        <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
                        {ui.message('Records')}
                    </h2>
                    <p className="mt-0.5 text-sm text-[var(--sa-muted-foreground)]">
                        {ui.message('Recent moderation actions across places and accounts')}
                    </p>
                </div>
                <ShadcnButton
                    variant="outline"
                    size="sm"
                    disabled={query.isFetching}
                    onClick={() => void query.refetch()}
                >
                    <RefreshCw
                        className={cn('h-3.5 w-3.5', query.isFetching && 'animate-spin')}
                        aria-hidden="true"
                    />
                    <span>{ui.message('Refresh')}</span>
                </ShadcnButton>
            </div>

            <div
                role="status"
                aria-live="polite"
                className={cn(
                    missing
                        ? 'rounded-lg border border-[var(--sa-warning-border)] bg-[var(--sa-warning-soft)] px-4 py-3 text-sm text-[var(--sa-warning-text)]'
                        : query.isError
                          ? 'flex items-center justify-between gap-3 rounded-lg border border-[var(--sa-destructive-border)] bg-[var(--sa-destructive-soft)] px-4 py-3 text-sm text-[var(--sa-destructive-text)]'
                          : 'text-sm text-[var(--sa-muted-foreground)]',
                    !statusText && 'sr-only',
                )}
            >
                <span>{statusText ? ui.message(statusText) : ''}</span>
                {!missing && query.isError && (
                    <ShadcnButton variant="outline" size="sm" onClick={() => void query.refetch()}>
                        {ui.message('Retry')}
                    </ShadcnButton>
                )}
            </div>

            {query.isPending && !query.isError && (
                <Card className="divide-y divide-[var(--sa-border)]">
                    {[0, 1, 2, 3, 4].map((row) => (
                        <div key={row} className="flex items-center justify-between gap-4 p-4">
                            <div className="flex items-center gap-3">
                                <Skeleton className="h-5 w-16" />
                                <Skeleton className="h-5 w-20" />
                                <Skeleton className="h-4 w-48" />
                            </div>
                            <Skeleton className="h-4 w-16" />
                        </div>
                    ))}
                </Card>
            )}

            {query.data && !!query.data.items.length && (
                <Card className="overflow-hidden">
                    <div
                        className="hidden border-b border-[var(--sa-border)] bg-[var(--sa-muted)]/50 px-4 py-2.5 text-xs font-medium text-[var(--sa-muted-foreground)] lg:grid lg:grid-cols-[112px_132px_minmax(0,1fr)_104px_20px] lg:items-center lg:gap-4"
                        aria-hidden="true"
                    >
                        <span>{ui.message('Actor')}</span>
                        <span>{ui.message('Action')}</span>
                        <span>{ui.message('Target')}</span>
                        <span className="text-right">{ui.message('Time')}</span>
                        <span />
                    </div>
                    <ul
                        className="divide-y divide-[var(--sa-border)]"
                        aria-label={ui.message('Moderation history')}
                    >
                        {query.data.items.map((event) => {
                            const targetDetail =
                                event.targetKind === 'user'
                                    ? event.targetLabel
                                        ? ` · ${event.targetLabel}`
                                        : ''
                                    : event.markerTitle
                                      ? ` · ${event.markerTitle}`
                                      : ''
                            return (
                                <li key={event.id}>
                                    <Link
                                        to={destination(event)}
                                        className="grid w-full grid-cols-1 gap-1.5 px-4 py-3 text-left text-inherit no-underline transition-colors hover:bg-[var(--sa-muted)]/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--sa-ring)] lg:grid-cols-[112px_132px_minmax(0,1fr)_104px_20px] lg:items-center lg:gap-4"
                                    >
                                        <span className="truncate text-sm font-medium text-[var(--sa-foreground)]">
                                            {event.actorUsername}
                                        </span>
                                        <span className="block">
                                            <Badge variant={actionBadgeVariant(event.action)}>
                                                {ui.message(
                                                    api.moderationActionLabel(event.action),
                                                )}
                                            </Badge>
                                        </span>
                                        <span className="block min-w-0 space-y-0.5">
                                            <span className="block truncate text-sm text-[var(--sa-foreground)]">
                                                {ui.message(
                                                    api.moderationTargetLabel(event.targetKind),
                                                )}
                                                {targetDetail}
                                            </span>
                                            {event.note && (
                                                <span className="block truncate text-xs text-[var(--sa-muted-foreground)]">
                                                    {localizedReason(event.note, ui.message)}
                                                </span>
                                            )}
                                        </span>
                                        <time
                                            className="text-xs text-[var(--sa-muted-foreground)] tabular-nums lg:text-right"
                                            dateTime={event.createdAt}
                                            title={fullTime(event.createdAt, ui.language)}
                                        >
                                            {relativeTime(event.createdAt, ui.language)}
                                        </time>
                                        <ChevronRight
                                            className="hidden h-4 w-4 text-[var(--sa-muted-foreground)] lg:block"
                                            aria-hidden="true"
                                        />
                                    </Link>
                                </li>
                            )
                        })}
                    </ul>
                </Card>
            )}

            <div className="flex flex-col items-center justify-between gap-2 pt-1 sm:flex-row">
                <p className="text-xs text-[var(--sa-muted-foreground)] tabular-nums">
                    {(query.data?.totalElements ?? 0).toLocaleString()} {ui.message('items')}
                </p>
                <Pagination
                    page={Math.min(page, totalPages - 1)}
                    total={totalPages}
                    busy={query.isFetching}
                    change={(value) =>
                        setParams(
                            (current) => {
                                const next = new URLSearchParams(current)
                                if (value <= 0) next.delete('page')
                                else next.set('page', String(value))
                                return next
                            },
                            { replace: true },
                        )
                    }
                />
            </div>
        </section>
    )
}
