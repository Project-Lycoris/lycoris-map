import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import {
    ArrowLeft,
    Ban,
    CheckCircle2,
    ExternalLink,
    Flag,
    RefreshCw,
    Search,
    XCircle,
} from 'lucide-react'
import { REPORT_REASON_LABELS, type ReportReason } from '@/shared/api/reports'
import { cn } from '@/shared/lib/cn'
import {
    Alert,
    Badge,
    Card,
    CardContent,
    CardFooter,
    CardHeader,
    Input,
    ShadcnButton,
    Skeleton,
    Textarea,
} from './shadcn/primitives'
import { useAdminUi } from './ui'
import { useAdminWork } from './work'
import * as api from './api'
import { Pagination } from './Pagination'
import { PlaceMapPreview } from './PlaceMapPreview'
import { ModerationTimeline } from './ModerationTimeline'
import { fullTime, relativeTime } from './time'

type StatusFilter = 'PENDING' | 'RESOLVED' | 'DISMISSED' | 'ALL'

const STATUS_TABS: { value: StatusFilter; labelKey: string }[] = [
    { value: 'PENDING', labelKey: 'Pending' },
    { value: 'RESOLVED', labelKey: 'Resolved' },
    { value: 'DISMISSED', labelKey: 'Dismissed' },
    { value: 'ALL', labelKey: 'All' },
]

function statusBadgeVariant(status: api.AdminReportStatus): 'warning' | 'success' | 'secondary' {
    if (status === 'PENDING') return 'warning'
    if (status === 'RESOLVED') return 'success'
    return 'secondary'
}

function statusLabelKey(status: api.AdminReportStatus): string {
    if (status === 'PENDING') return 'Pending'
    if (status === 'RESOLVED') return 'Resolved'
    return 'Dismissed'
}

function reasonBadgeVariant(reason: ReportReason): 'destructive' | 'warning' | 'secondary' {
    if (reason === 'permanently_closed' || reason === 'inappropriate') return 'destructive'
    if (reason === 'wrong_location' || reason === 'duplicate') return 'warning'
    return 'secondary'
}

export function ReportsQueue() {
    const ui = useAdminUi()
    const work = useAdminWork()
    const [params, setParams] = useSearchParams()

    const rawStatus = (params.get('status') ?? 'PENDING').toUpperCase()
    const status: StatusFilter =
        rawStatus === 'RESOLVED' || rawStatus === 'DISMISSED' || rawStatus === 'ALL'
            ? rawStatus
            : 'PENDING'
    const q = (params.get('q') ?? '').trim()
    const page = Math.max(0, Number(params.get('page') ?? '0') || 0)
    const reportIdParam = Number(params.get('reportId') ?? '')
    const urlSelectedId =
        Number.isSafeInteger(reportIdParam) && reportIdParam > 0 ? reportIdParam : null

    const [searchInput, setSearchInput] = useState(q)
    const [selectedId, setSelectedId] = useState<number | null>(urlSelectedId)
    const [mobileDetailOpen, setMobileDetailOpen] = useState(urlSelectedId !== null)
    const [note, setNote] = useState('')
    const clearedIdRef = useRef<number | null>(null)
    const mobileBackRef = useRef<HTMLButtonElement | null>(null)
    const listHeadingRef = useRef<HTMLHeadingElement | null>(null)

    useEffect(() => {
        setSearchInput(q)
    }, [q])

    const setParam = useCallback(
        (changes: Record<string, string>) => {
            setParams(
                (current) => {
                    const next = new URLSearchParams(current)
                    for (const [key, value] of Object.entries(changes)) {
                        if (value) next.set(key, value)
                        else next.delete(key)
                    }
                    return next
                },
                { replace: true },
            )
        },
        [setParams],
    )

    const query = useQuery({
        queryKey: [...work.prefix, 'reports', status, q, page],
        retry: false,
        queryFn: ({ signal }) =>
            work.run((s) => api.readAdminReports({ status, q, page, size: 20 }, s), signal),
    })

    const missing = query.isError && api.isMissingRoute(query.error)
    const items = useMemo(() => query.data?.items ?? [], [query.data])
    const totalPages = Math.max(1, query.data?.totalPages ?? 1)

    // Sync URL `?reportId=` into local selection without overriding explicit "Back to list".
    useEffect(() => {
        if (urlSelectedId === null) {
            clearedIdRef.current = null
            return
        }
        if (clearedIdRef.current === urlSelectedId) return
        setSelectedId(urlSelectedId)
        setMobileDetailOpen(true)
    }, [urlSelectedId])

    // Auto-select first item on desktop ONLY when no explicit `?reportId=` deep link is active.
    // Never silently fall back to `items[0]` for an explicit deep link that is missing from this page.
    const explicitUrlMissing =
        urlSelectedId !== null &&
        clearedIdRef.current !== urlSelectedId &&
        query.isSuccess &&
        !items.some((item) => item.id === urlSelectedId)

    const activeReport = useMemo(() => {
        if (urlSelectedId !== null && clearedIdRef.current !== urlSelectedId) {
            return items.find((item) => item.id === urlSelectedId) ?? null
        }
        if (selectedId !== null) {
            const match = items.find((item) => item.id === selectedId)
            if (match) return match
        }
        return items[0] ?? null
    }, [items, selectedId, urlSelectedId])

    // Step back cleanly when finishing the last item on a page leaves `page >= totalPages`.
    useEffect(() => {
        if (!query.data || page <= 0) return
        if (
            query.data.items.length === 0 &&
            query.data.totalPages > 0 &&
            page >= query.data.totalPages
        ) {
            const clamped = Math.max(0, query.data.totalPages - 1)
            setParam({ page: clamped <= 0 ? '' : String(clamped), reportId: '' })
        }
    }, [query.data, page, setParam])

    useEffect(() => {
        setNote('')
        work.clearConfirmation()
    }, [activeReport?.id])

    const openDetail = (report: api.AdminReportItem) => {
        clearedIdRef.current = null
        setSelectedId(report.id)
        setMobileDetailOpen(true)
        setParam({ reportId: String(report.id) })
        requestAnimationFrame(() => mobileBackRef.current?.focus())
    }

    const backToList = () => {
        clearedIdRef.current = activeReport?.id ?? urlSelectedId
        setMobileDetailOpen(false)
        setParam({ reportId: '' })
        requestAnimationFrame(() => listHeadingRef.current?.focus())
    }

    const submitSearch = (event: React.FormEvent) => {
        event.preventDefault()
        setParam({ q: searchInput.trim(), page: '', reportId: '' })
        setSelectedId(null)
        setMobileDetailOpen(false)
    }

    const handleDismiss = (report: api.AdminReportItem) => {
        const reviewNote = note.trim() || undefined
        void work.mutate(
            (signal) => api.dismissAdminReport(report.id, reviewNote, signal),
            () => {
                setNote('')
                setMobileDetailOpen(false)
                setParam({ reportId: '' })
            },
        )
    }

    const handleResolve = (report: api.AdminReportItem) => {
        const reviewNote = note.trim() || undefined
        void work.mutate(
            (signal) =>
                api.resolveAdminReport(
                    report.id,
                    { note: reviewNote, deactivateMarker: false },
                    signal,
                ),
            () => {
                setNote('')
                setMobileDetailOpen(false)
                setParam({ reportId: '' })
            },
        )
    }

    const requestDisableAndResolve = (report: api.AdminReportItem) => {
        const reviewNote = note.trim() || undefined
        const openCount = Math.max(1, report.openReportCountForMarker)
        const detailText =
            openCount > 1
                ? ui.message(
                      'This hides the place from the map and marks all pending reports for this place as resolved. All place data is kept and can be restored.',
                  )
                : ui.message(
                      'This hides the place from the map and marks this report as resolved. All place data is kept and can be restored.',
                  )
        work.confirm({
            label: `${ui.message('Disable place & resolve')}: ${report.markerTitle}`,
            detail: detailText,
            destructive: true,
            action: (signal) =>
                api.resolveAdminReport(
                    report.id,
                    { note: reviewNote, deactivateMarker: true },
                    signal,
                ),
            onSuccess: () => {
                setNote('')
                setMobileDetailOpen(false)
                setParam({ reportId: '' })
            },
        })
    }

    const statusText = missing
        ? 'Server update required to view user reports'
        : query.isError
          ? 'The request failed. Refresh and try again.'
          : query.isFetching
            ? 'Loading reports…'
            : !items.length
              ? 'No matching reports.'
              : ''

    return (
        <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2
                        ref={listHeadingRef}
                        tabIndex={-1}
                        className="text-xl font-bold tracking-tight outline-none sm:text-2xl"
                    >
                        {ui.message('Reports')}
                    </h2>
                    <p className="mt-0.5 text-sm text-[var(--sa-muted-foreground)]">
                        {ui.message(
                            'Review user-reported issues, dismiss invalid flags, or disable affected places',
                        )}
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

            <Card className="p-3 sm:p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div
                        role="group"
                        aria-label={ui.message('Filter by status')}
                        className="flex flex-wrap items-center gap-1.5"
                    >
                        {STATUS_TABS.map((tab) => {
                            const active = status === tab.value
                            const countSuffix =
                                tab.value === 'PENDING' &&
                                typeof query.data?.pendingCount === 'number'
                                    ? ` (${query.data.pendingCount})`
                                    : ''
                            return (
                                <button
                                    key={tab.value}
                                    type="button"
                                    aria-pressed={active}
                                    onClick={() => {
                                        setParam({
                                            status: tab.value === 'PENDING' ? '' : tab.value,
                                            page: '',
                                            reportId: '',
                                        })
                                        setSelectedId(null)
                                        setMobileDetailOpen(false)
                                    }}
                                    className={cn(
                                        'cursor-pointer rounded-full border px-3 py-1.5 text-xs font-medium transition-colors',
                                        active
                                            ? 'border-[var(--sa-primary)] bg-[var(--sa-primary)] text-[var(--sa-primary-foreground)]'
                                            : 'border-[var(--sa-border)] bg-[var(--sa-background)] text-[var(--sa-foreground)] hover:bg-[var(--sa-accent)]',
                                    )}
                                >
                                    {ui.message(tab.labelKey)}
                                    {countSuffix}
                                </button>
                            )
                        })}
                    </div>

                    <form
                        onSubmit={submitSearch}
                        className="flex w-full items-center gap-2 sm:w-auto sm:min-w-64"
                    >
                        <div className="relative flex-1">
                            <Search
                                className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--sa-muted-foreground)]"
                                aria-hidden="true"
                            />
                            <Input
                                value={searchInput}
                                onChange={(event) => setSearchInput(event.target.value)}
                                placeholder={ui.message('Search place, reporter, details, or ID')}
                                aria-label={ui.message('Search reports')}
                                className="pl-8 text-base md:text-sm"
                            />
                        </div>
                        <ShadcnButton type="submit" variant="secondary" size="sm">
                            {ui.message('Search')}
                        </ShadcnButton>
                    </form>
                </div>
            </Card>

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
                <div className="grid gap-4 lg:grid-cols-[minmax(320px,380px)_minmax(0,1fr)]">
                    <Card className="divide-y divide-[var(--sa-border)]">
                        {[0, 1, 2, 3].map((row) => (
                            <div key={row} className="space-y-2 p-4">
                                <Skeleton className="h-4 w-28" />
                                <Skeleton className="h-4 w-48" />
                                <Skeleton className="h-3 w-36" />
                            </div>
                        ))}
                    </Card>
                    <Card className="hidden p-5 lg:block">
                        <Skeleton className="h-64 w-full" />
                    </Card>
                </div>
            )}

            {query.data && (items.length > 0 || explicitUrlMissing) && (
                <div className="grid gap-4 lg:grid-cols-[minmax(320px,380px)_minmax(0,1fr)] lg:items-start">
                    <div className={cn('space-y-3', mobileDetailOpen && 'hidden lg:block')}>
                        {items.length > 0 && (
                            <Card className="overflow-hidden">
                                <ul
                                    className="divide-y divide-[var(--sa-border)]"
                                    aria-label={ui.message('Report queue')}
                                >
                                    {items.map((report) => {
                                        const selected = activeReport?.id === report.id
                                        return (
                                            <li key={report.id}>
                                                <button
                                                    type="button"
                                                    aria-current={selected ? 'true' : undefined}
                                                    onClick={() => openDetail(report)}
                                                    className={cn(
                                                        'flex w-full cursor-pointer flex-col gap-1.5 px-4 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--sa-ring)]',
                                                        selected
                                                            ? 'bg-[var(--sa-accent)]/80'
                                                            : 'hover:bg-[var(--sa-muted)]/50',
                                                    )}
                                                >
                                                    <div className="flex flex-wrap items-center gap-1.5">
                                                        <Badge
                                                            variant={reasonBadgeVariant(
                                                                report.reason,
                                                            )}
                                                        >
                                                            {ui.message(
                                                                REPORT_REASON_LABELS[report.reason],
                                                            )}
                                                        </Badge>
                                                        <Badge
                                                            variant={statusBadgeVariant(
                                                                report.status,
                                                            )}
                                                        >
                                                            {ui.message(
                                                                statusLabelKey(report.status),
                                                            )}
                                                        </Badge>
                                                        {report.openReportCountForMarker > 1 && (
                                                            <Badge variant="outline">
                                                                {report.openReportCountForMarker}{' '}
                                                                {ui.message('open')}
                                                            </Badge>
                                                        )}
                                                    </div>
                                                    <div className="truncate text-sm font-semibold text-[var(--sa-foreground)]">
                                                        {report.markerTitle}
                                                    </div>
                                                    {report.detail && (
                                                        <p className="line-clamp-2 text-xs text-[var(--sa-muted-foreground)] break-words">
                                                            {report.detail}
                                                        </p>
                                                    )}
                                                    <div className="flex flex-wrap items-center gap-x-2 text-xs text-[var(--sa-muted-foreground)]">
                                                        <span className="font-mono">
                                                            #{report.markerId}
                                                        </span>
                                                        <span>·</span>
                                                        <span className="truncate">
                                                            {report.reporterUsername}
                                                        </span>
                                                        <span>·</span>
                                                        <time
                                                            dateTime={report.createdAt}
                                                            title={fullTime(
                                                                report.createdAt,
                                                                ui.language,
                                                            )}
                                                        >
                                                            {relativeTime(
                                                                report.createdAt,
                                                                ui.language,
                                                            )}
                                                        </time>
                                                    </div>
                                                </button>
                                            </li>
                                        )
                                    })}
                                </ul>
                            </Card>
                        )}

                        {items.length > 0 && (
                            <div className="flex flex-col items-center justify-between gap-2 pt-1 sm:flex-row">
                                <p className="text-xs text-[var(--sa-muted-foreground)] tabular-nums">
                                    {(query.data.totalElements ?? 0).toLocaleString()}{' '}
                                    {ui.message('items')}
                                </p>
                                <Pagination
                                    page={Math.min(page, totalPages - 1)}
                                    total={totalPages}
                                    busy={query.isFetching}
                                    change={(value) =>
                                        setParam({
                                            page: value <= 0 ? '' : String(value),
                                            reportId: '',
                                        })
                                    }
                                />
                            </div>
                        )}
                    </div>

                    <div className={cn(!mobileDetailOpen && 'hidden lg:block')}>
                        {activeReport ? (
                            <aside aria-label={ui.message('Report details')}>
                                <div className="mb-3 lg:hidden">
                                    <ShadcnButton
                                        ref={mobileBackRef}
                                        variant="outline"
                                        size="sm"
                                        onClick={backToList}
                                    >
                                        <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                                        <span>{ui.message('Back to list')}</span>
                                    </ShadcnButton>
                                </div>
                                <Card className="overflow-clip">
                                    <CardHeader className="space-y-2 border-b border-[var(--sa-border)] pb-4">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <Badge
                                                variant={reasonBadgeVariant(activeReport.reason)}
                                            >
                                                {ui.message(
                                                    REPORT_REASON_LABELS[activeReport.reason],
                                                )}
                                            </Badge>
                                            <Badge
                                                variant={statusBadgeVariant(activeReport.status)}
                                            >
                                                {ui.message(statusLabelKey(activeReport.status))}
                                            </Badge>
                                            {activeReport.markerDeactivated && (
                                                <Badge variant="destructive">
                                                    {ui.message('Disabled')}
                                                </Badge>
                                            )}
                                            {activeReport.openReportCountForMarker > 1 && (
                                                <Badge variant="warning">
                                                    {activeReport.openReportCountForMarker}{' '}
                                                    {ui.message('open reports on this place')}
                                                </Badge>
                                            )}
                                        </div>
                                        <h3 className="text-lg font-semibold leading-snug tracking-tight [overflow-wrap:anywhere] sm:text-xl">
                                            {activeReport.markerTitle}
                                        </h3>
                                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--sa-muted-foreground)]">
                                            <span className="font-mono">
                                                {ui.message('Report')} #{activeReport.id}
                                            </span>
                                            <span>·</span>
                                            <span className="font-mono">
                                                {ui.message('Place')} #{activeReport.markerId}
                                            </span>
                                            <span>·</span>
                                            <span>
                                                {ui.message('Reported by')}{' '}
                                                {activeReport.reporterUsername}
                                            </span>
                                            <span>·</span>
                                            <time
                                                dateTime={activeReport.createdAt}
                                                title={fullTime(
                                                    activeReport.createdAt,
                                                    ui.language,
                                                )}
                                            >
                                                {relativeTime(activeReport.createdAt, ui.language)}
                                            </time>
                                        </div>
                                    </CardHeader>

                                    <CardContent className="space-y-5 pt-5">
                                        <div className="space-y-1.5">
                                            <div className="text-xs font-medium text-[var(--sa-muted-foreground)]">
                                                {ui.message('Reporter notes')}
                                            </div>
                                            {activeReport.detail ? (
                                                <p className="rounded-lg border border-[var(--sa-border)] bg-[var(--sa-muted)]/40 p-3 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
                                                    {activeReport.detail}
                                                </p>
                                            ) : (
                                                <p className="text-sm text-[var(--sa-muted-foreground)]">
                                                    {ui.message('No additional details provided.')}
                                                </p>
                                            )}
                                        </div>

                                        <div className="space-y-2">
                                            <div className="flex flex-wrap items-center justify-between gap-2">
                                                <span className="text-xs font-medium text-[var(--sa-muted-foreground)]">
                                                    {ui.message('Location preview')} (
                                                    {activeReport.markerLat.toFixed(5)},{' '}
                                                    {activeReport.markerLng.toFixed(5)})
                                                </span>
                                                <Link
                                                    to={`/admin/all?markerId=${encodeURIComponent(String(activeReport.markerId))}&lang=${ui.language}`}
                                                    className="inline-flex items-center gap-1 text-xs font-medium text-[var(--sa-foreground)] underline-offset-4 hover:underline"
                                                >
                                                    <span>{ui.message('Inspect place')}</span>
                                                    <ExternalLink
                                                        className="h-3 w-3"
                                                        aria-hidden="true"
                                                    />
                                                </Link>
                                            </div>
                                            <PlaceMapPreview
                                                key={`${activeReport.markerId}:${activeReport.markerLat}:${activeReport.markerLng}`}
                                                lat={activeReport.markerLat}
                                                lng={activeReport.markerLng}
                                                title={activeReport.markerTitle}
                                            />
                                        </div>

                                        {activeReport.status === 'PENDING' ? (
                                            <div className="space-y-1.5">
                                                <label
                                                    htmlFor={`report-note-${activeReport.id}`}
                                                    className="block text-xs font-medium text-[var(--sa-muted-foreground)]"
                                                >
                                                    {ui.message('Resolution note (optional)')}
                                                </label>
                                                <Textarea
                                                    id={`report-note-${activeReport.id}`}
                                                    value={note}
                                                    maxLength={500}
                                                    disabled={work.busy}
                                                    className="text-base md:text-sm"
                                                    placeholder={ui.message(
                                                        'Record verification result or moderation note…',
                                                    )}
                                                    onChange={(event) =>
                                                        setNote(event.target.value)
                                                    }
                                                />
                                            </div>
                                        ) : (
                                            <Alert>
                                                <div className="space-y-1 text-xs">
                                                    <div className="font-medium text-[var(--sa-foreground)]">
                                                        {ui.message('Handled by')}{' '}
                                                        {activeReport.reviewedBy ?? '—'}
                                                        {activeReport.reviewedAt && (
                                                            <>
                                                                {' · '}
                                                                <time
                                                                    dateTime={
                                                                        activeReport.reviewedAt
                                                                    }
                                                                    title={fullTime(
                                                                        activeReport.reviewedAt,
                                                                        ui.language,
                                                                    )}
                                                                >
                                                                    {relativeTime(
                                                                        activeReport.reviewedAt,
                                                                        ui.language,
                                                                    )}
                                                                </time>
                                                            </>
                                                        )}
                                                    </div>
                                                    {activeReport.reviewNote && (
                                                        <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-[var(--sa-muted-foreground)]">
                                                            {activeReport.reviewNote}
                                                        </p>
                                                    )}
                                                </div>
                                            </Alert>
                                        )}

                                        <ModerationTimeline markerId={activeReport.markerId} />
                                    </CardContent>

                                    {activeReport.status === 'PENDING' && (
                                        <CardFooter className="sticky bottom-0 z-10 rounded-b-xl bg-[var(--sa-card)]/95 backdrop-blur-sm">
                                            <ShadcnButton
                                                variant="outline"
                                                size="sm"
                                                disabled={work.busy}
                                                onClick={() => handleDismiss(activeReport)}
                                            >
                                                <XCircle
                                                    className="h-3.5 w-3.5"
                                                    aria-hidden="true"
                                                />
                                                <span>{ui.message('Dismiss report')}</span>
                                            </ShadcnButton>
                                            <ShadcnButton
                                                variant="default"
                                                size="sm"
                                                disabled={work.busy}
                                                onClick={() => handleResolve(activeReport)}
                                            >
                                                <CheckCircle2
                                                    className="h-3.5 w-3.5"
                                                    aria-hidden="true"
                                                />
                                                <span>{ui.message('Mark resolved')}</span>
                                            </ShadcnButton>
                                            <ShadcnButton
                                                variant="destructive"
                                                size="sm"
                                                disabled={work.busy}
                                                onClick={() =>
                                                    requestDisableAndResolve(activeReport)
                                                }
                                            >
                                                <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                                                <span>{ui.message('Disable place & resolve')}</span>
                                            </ShadcnButton>
                                        </CardFooter>
                                    )}
                                </Card>
                            </aside>
                        ) : explicitUrlMissing ? (
                            <Card className="flex min-h-72 flex-col items-center justify-center gap-3 p-8 text-center">
                                <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--sa-muted)] text-[var(--sa-muted-foreground)]">
                                    <Flag className="h-5 w-5" aria-hidden="true" />
                                </span>
                                <p className="text-sm font-medium text-[var(--sa-foreground)]">
                                    {ui.message('This report is not in the current list.')} ( #
                                    {urlSelectedId})
                                </p>
                                <div className="flex flex-wrap items-center justify-center gap-2">
                                    {status !== 'ALL' && (
                                        <ShadcnButton
                                            variant="default"
                                            size="sm"
                                            onClick={() => setParam({ status: 'ALL', page: '' })}
                                        >
                                            {ui.message('Show all statuses')}
                                        </ShadcnButton>
                                    )}
                                    <ShadcnButton
                                        variant="outline"
                                        size="sm"
                                        onClick={() => {
                                            clearedIdRef.current = urlSelectedId
                                            setSelectedId(null)
                                            setMobileDetailOpen(false)
                                            setParam({ reportId: '' })
                                        }}
                                    >
                                        {ui.message('Back to list')}
                                    </ShadcnButton>
                                </div>
                            </Card>
                        ) : (
                            <Card className="flex min-h-72 flex-col items-center justify-center gap-2.5 p-8 text-center">
                                <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--sa-muted)] text-[var(--sa-muted-foreground)]">
                                    <Flag className="h-5 w-5" aria-hidden="true" />
                                </span>
                                <p className="text-sm text-[var(--sa-muted-foreground)]">
                                    {ui.message('Select a report from the list to view details.')}
                                </p>
                            </Card>
                        )}
                    </div>
                </div>
            )}
        </section>
    )
}
