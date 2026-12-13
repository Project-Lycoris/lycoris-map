import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router'
import {
    ArrowLeft,
    Ban,
    Check,
    ExternalLink,
    MapPin,
    Pencil,
    RefreshCw,
    RotateCcw,
    Search,
    X,
} from 'lucide-react'
import { ApiError } from '@/shared/api/ApiError'
import type { Marker } from '@/shared/api/markers'
import { markerTextSchema, type MarkerText } from '@/shared/api/markerWrites'
import { FacilityTags } from '@/features/places/FacilityTags'
import { VenueTag } from '@/features/places/VenueTag'
import { categoryLabels, openingHours, publicImageUrl } from '@/features/places/model'
import { AdminPhoto } from './AdminPhoto'
import { cn } from '@/shared/lib/cn'
import {
    Alert,
    Badge,
    Card,
    CardContent,
    CardFooter,
    CardHeader,
    Input,
    NativeSelect,
    ShadcnButton,
    Skeleton,
} from './shadcn/primitives'
import { useAdminUi } from './ui'
import { useAdminWork } from './work'
import * as api from './api'
import { draftFromMarker, MarkerFields } from './MarkerEditor'
import { PlaceMapPreview } from './PlaceMapPreview'
import { ModerationTimeline } from './ModerationTimeline'
import { RejectPanel } from './ReviewDetail'
import { Pagination } from './Pagination'
import { markerItem, type ReviewItem } from './reviewModel'
import { refreshModeration } from './refresh'
import { moderationError, useUndoQueue } from './undoQueue'
import { UndoNotifications } from './UndoNotifications'
import { fullTime, relativeTime } from './time'
import { localizedReason } from './reason'

const categories = ['accessible_toilet', 'baby_room', 'friendly_clinic', 'self_definition'] as const
const statusOptions = [
    ['', 'All statuses'],
    ['PENDING', 'Pending'],
    ['APPROVED', 'Approved'],
    ['REJECTED', 'Rejected'],
] as const
const deactivatedOptions = [
    ['', 'All places'],
    ['false', 'Active only'],
    ['true', 'Disabled only'],
] as const
const sortOptions = [
    ['updated_desc', 'Recently updated'],
    ['created_desc', 'Newest created'],
    ['created_asc', 'Oldest created'],
] as const

export function AllPlaces() {
    const ui = useAdminUi(),
        work = useAdminWork(),
        client = useQueryClient(),
        [params, setParams] = useSearchParams()
    const [search, setSearch] = useState(() => params.get('q') ?? params.get('markerId') ?? '')
    const [removed, setRemoved] = useState<Set<number>>(() => new Set())
    const [rejecting, setRejecting] = useState(false)
    const [editSession, setEditSession] = useState<{
        id: number
        markerId: number
        baseVersion: number
    } | null>(null)
    const editSessionSeq = useRef(0)
    const editSessionRef = useRef<{
        id: number
        markerId: number
        baseVersion: number
    } | null>(null)
    editSessionRef.current = editSession
    const [toggling, setToggling] = useState(false)
    const listRef = useRef<HTMLUListElement | null>(null)
    const mobileBackRef = useRef<HTMLButtonElement | null>(null)
    const [savingMarkers, setSavingMarkers] = useState<Map<number, number>>(() => new Map())
    const changeSavingCount = useCallback((markerId: number, delta: 1 | -1) => {
        setSavingMarkers((previous) => {
            const next = new Map(previous)
            const count = (next.get(markerId) ?? 0) + delta
            if (count > 0) next.set(markerId, count)
            else next.delete(markerId)
            return next
        })
    }, [])

    const q = (params.get('q') ?? '').trim()
    const page = Math.max(0, Number(params.get('page') ?? '0') || 0)
    const status = (params.get('status') ?? '') as '' | 'PENDING' | 'APPROVED' | 'REJECTED'
    const category = params.get('category') ?? ''
    const deactivated = params.get('deactivated') ?? ''
    const sort = (params.get('sort') ?? 'updated_desc') as
        'updated_desc' | 'created_desc' | 'created_asc'

    const setParam = useCallback(
        (changes: Record<string, string>) => {
            const next = new URLSearchParams(params)
            for (const [key, value] of Object.entries(changes)) {
                if (value) next.set(key, value)
                else next.delete(key)
            }
            setParams(next, { replace: true })
        },
        [params, setParams],
    )

    const lastUrlQuery = useRef(params.get('q') ?? '')
    useEffect(() => {
        const externalQ = params.get('q') ?? ''
        if (externalQ !== lastUrlQuery.current) {
            lastUrlQuery.current = externalQ
            setSearch(externalQ)
        }
    }, [params])

    useEffect(() => {
        const trimmed = search.trim()
        if ((params.get('q') ?? '') === trimmed) return
        const timer = window.setTimeout(() => {
            lastUrlQuery.current = trimmed
            setParam({ q: trimmed, page: '' })
        }, 300)
        return () => window.clearTimeout(timer)
    }, [search, params, setParam])

    // Audit-log links carry an id. Resolve that initial filter before fetching,
    // so an unfiltered response cannot briefly replace the requested detail.
    const jumped = useRef(false)
    useEffect(() => {
        if (jumped.current) return
        jumped.current = true
        const markerId = params.get('markerId')
        if (markerId && !params.get('q')) setParam({ q: markerId, page: '' })
    }, [params, setParam])

    const query = useQuery({
        enabled: jumped.current || !params.get('markerId') || params.has('q'),
        queryKey: [
            ...work.prefix,
            'all-search',
            { q, page, status, category, deactivated, sort },
            ui.language,
        ],
        gcTime: 0,
        retry: false,
        queryFn: ({ signal }) =>
            work.run(
                (s) =>
                    api.searchMarkers(
                        {
                            page,
                            size: 20,
                            q: q || undefined,
                            status: status || undefined,
                            category: category || undefined,
                            deactivated: deactivated === '' ? undefined : deactivated === 'true',
                            sort,
                            language: ui.language,
                        },
                        s,
                    ),
                signal,
            ),
    })
    const missing = query.isError && api.isMissingRoute(query.error)
    const items = useMemo(() => query.data?.items ?? [], [query.data])
    const visible = useMemo(() => items.filter((item) => !removed.has(item.id)), [items, removed])
    const rawMarkerId = params.get('markerId')
    const parsedMarkerId =
        rawMarkerId != null && /^(?:0|-?[1-9]\d*)$/.test(rawMarkerId) ? Number(rawMarkerId) : NaN
    const selectedId = Number.isSafeInteger(parsedMarkerId) ? parsedMarkerId : null
    const selected = visible.find((item) => item.id === selectedId) ?? null
    const totalPages = Math.max(1, query.data?.totalPages ?? 1)
    const [conflictedVersions, setConflictedVersions] = useState<Map<number, number>>(
        () => new Map(),
    )
    const conflictedVersionsRef = useRef<Map<number, number>>(new Map())
    const recordConflictedVersionSync = useCallback((markerId: number, version: number) => {
        const existing = conflictedVersionsRef.current.get(markerId)
        if (existing === undefined || version > existing) {
            conflictedVersionsRef.current.set(markerId, version)
        }
    }, [])
    const selectedIdRef = useRef<number | null>(selectedId)
    selectedIdRef.current = selectedId
    const selectedVersionRef = useRef<number | null>(selected?.version ?? null)
    selectedVersionRef.current = selected?.version ?? null
    const cancelConflictedRef = useRef<
        ((predicate: (item: ReviewItem, decision: 'approve' | 'reject') => boolean) => void) | null
    >(null)
    const selectedVersionConflicted =
        selected != null && (conflictedVersions.get(selected.id) ?? -Infinity) >= selected.version

    const restore = useCallback((list: ReviewItem[]) => {
        setRemoved((previous) => {
            const next = new Set(previous)
            for (const item of list) next.delete(item.id)
            return next
        })
    }, [])
    const commit = useCallback(
        async (list: ReviewItem[] = []) => {
            await refreshModeration(client, work.prefix, work.session.scope)
            // All-status results still contain the reviewed place with its new status.
            restore(list)
        },
        [client, work.prefix, work.session.scope, restore],
    )
    const handleConflict = useCallback(
        (list: ReviewItem[], shouldRefresh: boolean, sourceEditSessionId?: number) => {
            const batchMaxVersions = new Map<number, number>()
            for (const item of list) {
                if (item.kind !== 'marker') continue
                const existing = batchMaxVersions.get(item.marker.id)
                if (existing === undefined || item.marker.version > existing)
                    batchMaxVersions.set(item.marker.id, item.marker.version)
            }
            for (const [markerId, version] of batchMaxVersions) {
                recordConflictedVersionSync(markerId, version)
            }
            setConflictedVersions((previous) => {
                let changed = false
                const next = new Map(previous)
                for (const [markerId, version] of batchMaxVersions) {
                    const existing = next.get(markerId)
                    if (existing === undefined || version > existing) {
                        next.set(markerId, version)
                        changed = true
                    }
                }
                return changed ? next : previous
            })
            if (batchMaxVersions.size) {
                cancelConflictedRef.current?.((queued) => {
                    if (queued.kind !== 'marker') return false
                    const maxVersion = batchMaxVersions.get(queued.marker.id)
                    return maxVersion !== undefined && queued.marker.version <= maxVersion
                })
                const activeEdit = editSessionRef.current
                if (
                    activeEdit !== null &&
                    batchMaxVersions.has(activeEdit.markerId) &&
                    activeEdit.baseVersion <=
                        (batchMaxVersions.get(activeEdit.markerId) ?? -Infinity) &&
                    (sourceEditSessionId === undefined || sourceEditSessionId === activeEdit.id)
                ) {
                    setEditSession(null)
                }
                if (
                    selectedIdRef.current !== null &&
                    batchMaxVersions.has(selectedIdRef.current) &&
                    (selectedVersionRef.current === null ||
                        selectedVersionRef.current <=
                            (batchMaxVersions.get(selectedIdRef.current) ?? -Infinity))
                ) {
                    setRejecting(false)
                }
            }
            if (!shouldRefresh) return
            return refreshModeration(client, work.prefix, work.session.scope)
        },
        [client, recordConflictedVersionSync, work.prefix, work.session.scope],
    )
    // This view is keyed by account, so the owner is fixed for its lifetime.
    const owner = useRef(work.session.scope).current
    const undo = useUndoQueue({
        run: work.run,
        isCurrent: () => !!owner && !!work.session.store?.isCurrent(owner),
        language: 'zh',
        actorPublicId: owner?.publicId,
        onRestore: restore,
        onCommit: commit,
        onConflict: handleConflict,
    })
    cancelConflictedRef.current = undo.cancelConflicted

    const toggleActive = async (marker: api.AdminMarker, action: 'disable' | 'restore') => {
        if (toggling) return
        setToggling(true)
        try {
            await work.run((signal) =>
                action === 'restore'
                    ? api.restoreMarker(marker.id, signal)
                    : api.deactivateMarker(marker.id, signal),
            )
        } finally {
            setToggling(false)
            void commit()
        }
    }

    const decide = (
        marker: api.AdminMarker,
        decision: 'approve' | 'reject',
        reason?: string,
        expectedVersion?: number,
    ) => {
        const version = expectedVersion ?? marker.version
        if ((conflictedVersions.get(marker.id) ?? -Infinity) >= version) return
        const versioned =
            expectedVersion !== undefined ? { ...marker, version: expectedVersion } : marker
        setRemoved((previous) => new Set([...previous, marker.id]))
        undo.schedule({ items: [markerItem(versioned)], decision, reason })
        setRejecting(false)
        setEditSession(null)
    }

    useEffect(() => {
        setEditSession(null)
        setRejecting(false)
    }, [selectedId])

    const statusText = missing
        ? 'Server update required to browse all places'
        : query.isError
          ? 'The request failed. Refresh and try again.'
          : query.isFetching
            ? 'Loading places…'
            : !visible.length
              ? 'No items.'
              : ''

    return (
        <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
                        {ui.message('All places')}
                    </h2>
                    <p className="mt-0.5 text-sm text-[var(--sa-muted-foreground)]">
                        {ui.message('Browse, filter, and moderate all submitted places')}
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
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-12">
                    <label className="grid gap-1 text-xs font-medium text-[var(--sa-muted-foreground)] sm:col-span-2 lg:col-span-4">
                        <span>{ui.message('Search')}</span>
                        <div className="relative">
                            <Search
                                className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[var(--sa-muted-foreground)]"
                                aria-hidden="true"
                            />
                            <Input
                                type="search"
                                className="pl-9"
                                value={search}
                                maxLength={255}
                                placeholder={ui.message('Search title, submitter or place ID')}
                                onChange={(event) => setSearch(event.target.value)}
                            />
                        </div>
                    </label>
                    <label className="grid gap-1 text-xs font-medium text-[var(--sa-muted-foreground)] lg:col-span-2">
                        <span>{ui.message('Review status')}</span>
                        <NativeSelect
                            value={status}
                            onChange={(e) => setParam({ status: e.target.value, page: '' })}
                        >
                            {statusOptions.map(([value, label]) => (
                                <option key={value} value={value}>
                                    {ui.message(label)}
                                </option>
                            ))}
                        </NativeSelect>
                    </label>
                    <label className="grid gap-1 text-xs font-medium text-[var(--sa-muted-foreground)] lg:col-span-2">
                        <span>{ui.message('Category')}</span>
                        <NativeSelect
                            value={category}
                            onChange={(e) => setParam({ category: e.target.value, page: '' })}
                        >
                            <option value="">{ui.message('All categories')}</option>
                            {categories.map((value) => (
                                <option key={value} value={value}>
                                    {ui.message(categoryLabels[value])}
                                </option>
                            ))}
                        </NativeSelect>
                    </label>
                    <label className="grid gap-1 text-xs font-medium text-[var(--sa-muted-foreground)] lg:col-span-2">
                        <span>{ui.message('Disable state')}</span>
                        <NativeSelect
                            value={deactivated}
                            onChange={(e) => setParam({ deactivated: e.target.value, page: '' })}
                        >
                            {deactivatedOptions.map(([value, label]) => (
                                <option key={value} value={value}>
                                    {ui.message(label)}
                                </option>
                            ))}
                        </NativeSelect>
                    </label>
                    <label className="grid gap-1 text-xs font-medium text-[var(--sa-muted-foreground)] lg:col-span-2">
                        <span>{ui.message('Sort')}</span>
                        <NativeSelect
                            value={sort}
                            onChange={(e) => setParam({ sort: e.target.value, page: '' })}
                        >
                            {sortOptions.map(([value, label]) => (
                                <option key={value} value={value}>
                                    {ui.message(label)}
                                </option>
                            ))}
                        </NativeSelect>
                    </label>
                </div>
            </Card>

            <div
                role="status"
                aria-live="polite"
                className={cn(
                    missing
                        ? 'rounded-lg border border-[var(--sa-warning-border)] bg-[var(--sa-warning-soft)] px-4 py-3 text-sm text-[var(--sa-warning-text)]'
                        : query.isError
                          ? 'rounded-lg border border-[var(--sa-destructive-border)] bg-[var(--sa-destructive-soft)] px-4 py-3 text-sm text-[var(--sa-destructive-text)]'
                          : 'text-sm text-[var(--sa-muted-foreground)]',
                    !statusText && 'sr-only',
                )}
            >
                {statusText ? ui.message(statusText) : ''}
            </div>

            <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(320px,390px)_minmax(0,1fr)]">
                <Card className={cn('overflow-hidden', selected ? 'hidden lg:block' : 'block')}>
                    {query.isPending && !query.isError ? (
                        <div className="divide-y divide-[var(--sa-border)]">
                            {[0, 1, 2, 3, 4].map((row) => (
                                <div key={row} className="flex items-center gap-3 p-3.5">
                                    <Skeleton className="h-11 w-11 shrink-0 rounded-lg" />
                                    <div className="min-w-0 flex-1 space-y-1.5">
                                        <Skeleton className="h-4 w-4/5" />
                                        <Skeleton className="h-3 w-3/5" />
                                    </div>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <ul
                            ref={listRef}
                            className="divide-y divide-[var(--sa-border)] lg:max-h-[calc(100dvh-18rem)] lg:overflow-y-auto"
                            aria-label={ui.message('All places')}
                        >
                            {visible.map((marker) => {
                                const image = publicImageUrl(marker.markImage)
                                const isSelected = selected?.id === marker.id
                                return (
                                    <li
                                        key={marker.id}
                                        aria-current={isSelected || undefined}
                                        className={cn(
                                            'transition-colors hover:bg-[var(--sa-muted)]/45',
                                            isSelected &&
                                                'bg-[var(--sa-accent)]/80 shadow-[inset_3px_0_0_var(--sa-primary)]',
                                        )}
                                    >
                                        <button
                                            type="button"
                                            className="flex w-full cursor-pointer items-start gap-3 px-3.5 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--sa-ring)]"
                                            data-key={marker.id}
                                            aria-current={isSelected || undefined}
                                            onClick={() => {
                                                setParam({ markerId: String(marker.id) })
                                                const narrow =
                                                    typeof window.matchMedia === 'function'
                                                        ? !window.matchMedia('(min-width: 1024px)')
                                                              .matches
                                                        : window.innerWidth < 1024
                                                if (narrow) {
                                                    requestAnimationFrame(() =>
                                                        mobileBackRef.current?.focus(),
                                                    )
                                                }
                                            }}
                                        >
                                            {image ? (
                                                <AdminPhoto
                                                    className="h-11 w-11 shrink-0 rounded-lg border border-[var(--sa-border)] object-cover"
                                                    src={image}
                                                    variant="thumb"
                                                    alt=""
                                                    loading="lazy"
                                                />
                                            ) : (
                                                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-[var(--sa-border)] bg-[var(--sa-muted)] px-1 text-center text-[10px] leading-tight text-[var(--sa-muted-foreground)]">
                                                    <span aria-hidden="true">
                                                        {ui.message(
                                                            categoryLabels[marker.category],
                                                        )}
                                                    </span>
                                                </span>
                                            )}
                                            <span className="min-w-0 flex-1 space-y-1">
                                                <span className="block truncate text-sm font-medium text-[var(--sa-foreground)]">
                                                    {marker.title}
                                                </span>
                                                <span className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--sa-muted-foreground)]">
                                                    <span>
                                                        {ui.message(
                                                            categoryLabels[marker.category],
                                                        )}
                                                    </span>
                                                    <span>·</span>
                                                    <MarkerStatus marker={marker} />
                                                    <span>·</span>
                                                    <time
                                                        dateTime={marker.updatedAt}
                                                        title={fullTime(
                                                            marker.updatedAt,
                                                            ui.language,
                                                        )}
                                                    >
                                                        {relativeTime(
                                                            marker.updatedAt,
                                                            ui.language,
                                                        )}
                                                    </time>
                                                </span>
                                            </span>
                                        </button>
                                    </li>
                                )
                            })}
                        </ul>
                    )}
                    {!visible.length && !query.isPending && !query.isError && (
                        <div className="px-4 py-12 text-center text-sm text-[var(--sa-muted-foreground)]">
                            {ui.message('No items.')}
                        </div>
                    )}
                </Card>

                <div className={cn('min-w-0 space-y-3', selected ? 'block' : 'hidden lg:block')}>
                    <div className="lg:hidden">
                        <ShadcnButton
                            ref={mobileBackRef}
                            variant="outline"
                            size="sm"
                            onClick={() => {
                                const previousId = selected?.id
                                setParam({ markerId: '' })
                                requestAnimationFrame(() => {
                                    const row = previousId
                                        ? listRef.current?.querySelector<HTMLButtonElement>(
                                              `button[data-key="${previousId}"]`,
                                          )
                                        : null
                                    if (row) row.focus()
                                    else document.getElementById('admin-title')?.focus()
                                })
                            }}
                        >
                            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{ui.message('Back to list')}</span>
                        </ShadcnButton>
                    </div>
                    {selected ? (
                        <AllPlaceDetail
                            key={selected.id}
                            marker={selected}
                            rejecting={rejecting}
                            editSession={editSession}
                            savingEdit={(savingMarkers.get(selected.id) ?? 0) > 0}
                            busy={work.busy || toggling}
                            versionConflicted={selectedVersionConflicted}
                            conflictedMarkerVersion={conflictedVersions.get(selected.id)}
                            isVersionConflicted={(version) =>
                                (conflictedVersionsRef.current.get(selected.id) ?? -Infinity) >=
                                version
                            }
                            onVersionConflictSync={(version) =>
                                recordConflictedVersionSync(selected.id, version)
                            }
                            onSaveStart={(markerId) => changeSavingCount(markerId, 1)}
                            onSaveEnd={(markerId) => changeSavingCount(markerId, -1)}
                            onReject={() => {
                                if (!selectedVersionConflicted) {
                                    setEditSession(null)
                                    setRejecting(true)
                                }
                            }}
                            onCancelReject={() => setRejecting(false)}
                            onRejectConfirm={(reason, expectedVersion) =>
                                decide(selected, 'reject', reason, expectedVersion)
                            }
                            onApprove={() => decide(selected, 'approve')}
                            onEdit={() => {
                                if (!selectedVersionConflicted && !selected.deactivated) {
                                    setRejecting(false)
                                    setEditSession((current) =>
                                        current && current.markerId === selected.id
                                            ? current
                                            : {
                                                  id: ++editSessionSeq.current,
                                                  markerId: selected.id,
                                                  baseVersion: selected.version,
                                              },
                                    )
                                }
                            }}
                            onCloseEdit={(markerId, sessionId) => {
                                if (
                                    selectedIdRef.current === markerId &&
                                    editSessionRef.current?.id === sessionId
                                ) {
                                    setEditSession(null)
                                }
                            }}
                            onSaved={(markerId, updated) => {
                                if (updated && updated.id === markerId) {
                                    client.setQueriesData<api.AdminMarkerPage>(
                                        { queryKey: [...work.prefix, 'all-search'] },
                                        (page) => {
                                            if (!page) return page
                                            let changed = false
                                            const nextItems = page.items.map((item) => {
                                                if (
                                                    item.id === markerId &&
                                                    updated.version >= item.version
                                                ) {
                                                    changed = true
                                                    return {
                                                        ...item,
                                                        ...updated,
                                                        reviewNote: item.reviewNote,
                                                    }
                                                }
                                                return item
                                            })
                                            return changed ? { ...page, items: nextItems } : page
                                        },
                                    )
                                }
                                if (selectedIdRef.current === markerId) setRejecting(false)
                                void commit()
                            }}
                            onEditConflict={(marker, sessionId) => {
                                void handleConflict([markerItem(marker)], true, sessionId)
                            }}
                            onToggleActive={toggleActive}
                        />
                    ) : (
                        <aside aria-label={ui.message('Details')}>
                            <Card className="flex min-h-72 flex-col items-center justify-center gap-2.5 p-8 text-center">
                                <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--sa-muted)] text-[var(--sa-muted-foreground)]">
                                    <MapPin className="h-5 w-5" aria-hidden="true" />
                                </span>
                                <p className="text-sm text-[var(--sa-muted-foreground)]">
                                    {ui.message('Select a place from the list to view details.')}
                                </p>
                            </Card>
                        </aside>
                    )}
                </div>
            </div>

            <div className="flex flex-col items-center justify-between gap-2 pt-1 sm:flex-row">
                <p className="text-xs text-[var(--sa-muted-foreground)] tabular-nums">
                    {(query.data?.totalElements ?? 0).toLocaleString()} {ui.message('places')}
                </p>
                <Pagination
                    page={Math.min(page, totalPages - 1)}
                    total={totalPages}
                    busy={query.isFetching}
                    change={(value) => setParam({ page: value <= 0 ? '' : String(value) })}
                />
            </div>
            <UndoNotifications entries={undo.entries} undo={undo.undo} dismiss={undo.dismiss} />
        </section>
    )
}

function MarkerStatus({ marker }: { marker: api.AdminMarker }) {
    const ui = useAdminUi()
    if (marker.deactivated)
        return (
            <Badge variant="outline" className="px-1.5 py-0 text-[11px]">
                {ui.message('Disabled')}
            </Badge>
        )
    const label =
        marker.reviewStatus === 'PENDING'
            ? 'Pending'
            : marker.reviewStatus === 'APPROVED'
              ? 'Approved'
              : 'Rejected'
    const variant =
        marker.reviewStatus === 'APPROVED'
            ? 'success'
            : marker.reviewStatus === 'PENDING'
              ? 'warning'
              : 'destructive'
    return (
        <Badge variant={variant} className="px-1.5 py-0 text-[11px]">
            {ui.message(label)}
        </Badge>
    )
}

function AllPlaceDetail({
    marker,
    rejecting,
    editSession,
    savingEdit,
    busy,
    versionConflicted,
    conflictedMarkerVersion,
    isVersionConflicted,
    onVersionConflictSync,
    onSaveStart,
    onSaveEnd,
    onReject,
    onCancelReject,
    onRejectConfirm,
    onApprove,
    onEdit,
    onCloseEdit,
    onSaved,
    onEditConflict,
    onToggleActive,
}: {
    marker: api.AdminMarker
    rejecting: boolean
    editSession: { id: number; markerId: number; baseVersion: number } | null
    savingEdit: boolean
    busy: boolean
    versionConflicted: boolean
    conflictedMarkerVersion: number | undefined
    isVersionConflicted: (version: number) => boolean
    onVersionConflictSync: (version: number) => void
    onSaveStart: (markerId: number) => void
    onSaveEnd: (markerId: number) => void
    onReject: () => void
    onCancelReject: () => void
    onRejectConfirm: (reason: string, expectedVersion?: number) => void
    onApprove: () => void
    onEdit: () => void
    onCloseEdit: (markerId: number, sessionId: number) => void
    onSaved: (markerId: number, updated?: Marker) => void
    onEditConflict: (marker: api.AdminMarker, sessionId: number) => void
    onToggleActive: (marker: api.AdminMarker, action: 'disable' | 'restore') => Promise<unknown>
}) {
    const ui = useAdminUi()
    const [confirmAction, setConfirmAction] = useState<'disable' | 'restore' | null>(null)
    const [error, setError] = useState('')
    const editSessionIdRef = useRef<number | null>(editSession?.id ?? null)
    editSessionIdRef.current = editSession?.id ?? null
    useEffect(() => {
        setConfirmAction(null)
    }, [marker.deactivated])
    const confirmValid =
        (confirmAction === 'disable' && marker.deactivated === false) ||
        (confirmAction === 'restore' && marker.deactivated === true)
    const image = publicImageUrl(marker.markImage)
    return (
        <aside className="review-detail" aria-label={ui.message('Details')}>
            <Card className="overflow-clip">
                <CardHeader className="space-y-2 border-b border-[var(--sa-border)] pb-4">
                    <div className="flex flex-wrap items-center gap-2">
                        <MarkerStatus marker={marker} />
                    </div>
                    <h2 className="text-lg font-semibold leading-snug tracking-tight break-words sm:text-xl">
                        {marker.title}
                    </h2>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--sa-muted-foreground)]">
                        <span className="font-mono">#{marker.id}</span>
                        <span>·</span>
                        <span>
                            {ui.message('Submitted by')} {marker.username}
                        </span>
                        <span>·</span>
                        <time
                            dateTime={marker.updatedAt}
                            title={fullTime(marker.updatedAt, ui.language)}
                        >
                            {relativeTime(marker.updatedAt, ui.language)}
                        </time>
                    </div>
                </CardHeader>
                <CardContent className="space-y-4 pt-5">
                    {marker.reviewNote && (
                        <Alert
                            variant="destructive"
                            className="break-words [overflow-wrap:anywhere]"
                        >
                            {ui.message('Rejection reason')}:{' '}
                            {localizedReason(marker.reviewNote, ui.message)}
                        </Alert>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                        <FacilityTags place={marker} />
                        <VenueTag place={marker} />
                        <Badge variant="outline">
                            {ui.message(categoryLabels[marker.category])}
                        </Badge>
                        <Badge variant="secondary">
                            {ui.message(marker.isPublic ? 'Public' : 'Private')}
                        </Badge>
                    </div>
                    {marker.description && (
                        <p className="rounded-lg bg-[var(--sa-muted)]/50 p-3 text-sm leading-relaxed break-words whitespace-pre-wrap text-[var(--sa-foreground)] [overflow-wrap:anywhere]">
                            {marker.description}
                        </p>
                    )}
                    <dl className="grid grid-cols-1 gap-3 rounded-lg border border-[var(--sa-border)] p-3.5 text-sm sm:grid-cols-2">
                        <div>
                            <dt className="text-xs font-medium text-[var(--sa-muted-foreground)]">
                                {ui.message('Opening hours')}
                            </dt>
                            <dd className="mt-0.5 font-medium">
                                {openingHours(marker, ui.language)}
                            </dd>
                        </div>
                        <div>
                            <dt className="text-xs font-medium text-[var(--sa-muted-foreground)]">
                                {ui.message('Opening hours note')}
                            </dt>
                            <dd className="mt-0.5 break-words">{marker.openingHoursNote || '—'}</dd>
                        </div>
                        <div className="sm:col-span-2">
                            <dt className="text-xs font-medium text-[var(--sa-muted-foreground)]">
                                {ui.message('Coordinates')}
                            </dt>
                            <dd className="mt-0.5 font-mono text-xs text-[var(--sa-muted-foreground)]">
                                {marker.lat}, {marker.lng}
                            </dd>
                        </div>
                    </dl>
                    <div className="space-y-2">
                        <PlaceMapPreview lat={marker.lat} lng={marker.lng} title={marker.title} />
                        <a
                            href={`/maps?markerId=${marker.id}`}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--sa-border)] bg-[var(--sa-background)] px-3 text-xs font-medium text-[var(--sa-foreground)] no-underline transition-colors hover:bg-[var(--sa-accent)]"
                        >
                            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{ui.message('Open in map')}</span>
                        </a>
                    </div>
                    {image && (
                        <a
                            href={image}
                            target="_blank"
                            rel="noreferrer"
                            className="block w-fit overflow-hidden rounded-lg border border-[var(--sa-border)]"
                        >
                            <AdminPhoto
                                className="max-h-72 max-w-full object-contain"
                                src={image}
                                variant="detail"
                                alt={ui.message('Photo')}
                            />
                        </a>
                    )}
                    <ModerationTimeline markerId={marker.id} />
                </CardContent>
                <CardFooter className="sticky bottom-0 z-10 rounded-b-xl bg-[var(--sa-card)]/95 backdrop-blur-sm">
                    {!marker.deactivated && marker.reviewStatus !== 'APPROVED' && (
                        <ShadcnButton
                            variant="default"
                            size="sm"
                            onClick={() => {
                                setError('')
                                onApprove()
                            }}
                            disabled={versionConflicted || savingEdit}
                        >
                            <Check className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{ui.message('Approve')}</span>
                        </ShadcnButton>
                    )}
                    {!marker.deactivated && marker.reviewStatus === 'PENDING' && (
                        <ShadcnButton
                            variant="destructive"
                            size="sm"
                            onClick={() => {
                                setError('')
                                onReject()
                            }}
                            disabled={versionConflicted}
                        >
                            <X className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{ui.message('Reject')}</span>
                        </ShadcnButton>
                    )}
                    <ShadcnButton
                        variant="outline"
                        size="sm"
                        onClick={() => {
                            setError('')
                            onEdit()
                        }}
                        disabled={!!marker.deactivated || versionConflicted}
                    >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{ui.message('Edit')}</span>
                    </ShadcnButton>
                    <ShadcnButton
                        variant={marker.deactivated ? 'outline' : 'secondary'}
                        size="sm"
                        disabled={busy || marker.deactivated === undefined}
                        onClick={() => {
                            setError('')
                            setConfirmAction(marker.deactivated ? 'restore' : 'disable')
                        }}
                    >
                        {marker.deactivated ? (
                            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                            <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        <span>
                            {ui.message(
                                marker.deactivated === undefined
                                    ? 'Server update required'
                                    : marker.deactivated
                                      ? 'Restore'
                                      : 'Disable',
                            )}
                        </span>
                    </ShadcnButton>
                </CardFooter>
                {rejecting && !versionConflicted && (
                    <div className="border-t border-[var(--sa-border)] p-4 sm:p-5">
                        <RejectPanel
                            item={markerItem(marker)}
                            conflictedMarkerVersion={conflictedMarkerVersion}
                            close={onCancelReject}
                            submit={onRejectConfirm}
                        />
                    </div>
                )}
                {editSession !== null &&
                    editSession.markerId === marker.id &&
                    !marker.deactivated && (
                        <div className="border-t border-[var(--sa-border)] p-4 sm:p-5">
                            <AllPlaceEditor
                                key={editSession.id}
                                marker={marker}
                                conflictedMarkerVersion={conflictedMarkerVersion}
                                isVersionConflicted={isVersionConflicted}
                                onConflictSync={onVersionConflictSync}
                                onSaveStart={() => onSaveStart(marker.id)}
                                onSaveEnd={() => onSaveEnd(marker.id)}
                                close={() => onCloseEdit(marker.id, editSession.id)}
                                saved={(updated) => onSaved(marker.id, updated)}
                                onConflict={(message, baseVersion) => {
                                    if (editSessionIdRef.current === editSession.id) {
                                        setConfirmAction(null)
                                        setError(message)
                                    }
                                    onEditConflict(
                                        { ...marker, version: baseVersion },
                                        editSession.id,
                                    )
                                }}
                            />
                        </div>
                    )}
                {confirmValid && confirmAction && (
                    <div className="border-t border-[var(--sa-border)] p-4 sm:p-5">
                        <section
                            className="space-y-3 rounded-lg border border-[var(--sa-warning-border)] bg-[var(--sa-warning-soft)]/50 p-4"
                            role="alertdialog"
                            aria-modal="false"
                            aria-labelledby="disable-title"
                        >
                            <h3 id="disable-title" className="text-sm font-semibold">
                                {ui.message(confirmAction === 'restore' ? 'Restore' : 'Disable')}
                            </h3>
                            <p className="text-sm text-[var(--sa-muted-foreground)]">
                                {ui.message(
                                    confirmAction === 'restore'
                                        ? 'Restore this place with its previous visibility and review status?'
                                        : 'This hides the place from the map. All data is kept and can be restored.',
                                )}
                            </p>
                            <div className="flex flex-wrap items-center gap-2">
                                <ShadcnButton
                                    variant={
                                        confirmAction === 'disable' ? 'destructive' : 'default'
                                    }
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => {
                                        const intended = confirmAction
                                        setConfirmAction(null)
                                        onToggleActive(marker, intended).catch((reason: unknown) =>
                                            setError(moderationError(reason)),
                                        )
                                    }}
                                >
                                    {ui.message('Confirm')}
                                </ShadcnButton>
                                <ShadcnButton
                                    variant="outline"
                                    size="sm"
                                    onClick={() => setConfirmAction(null)}
                                >
                                    {ui.message('Cancel')}
                                </ShadcnButton>
                            </div>
                        </section>
                    </div>
                )}
                {error && (
                    <div className="border-t border-[var(--sa-border)] p-4 sm:p-5">
                        <Alert variant="destructive" role="alert">
                            {ui.message(error)}
                        </Alert>
                    </div>
                )}
            </Card>
        </aside>
    )
}

export function AllPlaceEditor({
    marker,
    conflictedMarkerVersion,
    isVersionConflicted,
    onConflictSync,
    onSaveStart,
    onSaveEnd,
    close,
    saved,
    onConflict,
}: {
    marker: api.AdminMarker
    conflictedMarkerVersion?: number | undefined
    isVersionConflicted?: ((version: number) => boolean) | undefined
    onConflictSync?: ((baseVersion: number) => void) | undefined
    onSaveStart?: (() => void) | undefined
    onSaveEnd?: (() => void) | undefined
    close: () => void
    saved?: (updated?: Marker) => void
    onConflict?: (message: string, baseVersion: number) => void
}) {
    const ui = useAdminUi(),
        work = useAdminWork(),
        [baseVersion] = useState<number>(() => marker.version),
        [draft, setDraft] = useState<MarkerText>(() => draftFromMarker(marker)),
        [pending, setPending] = useState<MarkerText | null>(null),
        [error, setError] = useState(''),
        [saving, setSaving] = useState(false)
    const isVersionConflictedRef = useRef(isVersionConflicted)
    isVersionConflictedRef.current = isVersionConflicted
    const onConflictSyncRef = useRef(onConflictSync)
    onConflictSyncRef.current = onConflictSync
    const onSaveStartRef = useRef(onSaveStart)
    onSaveStartRef.current = onSaveStart
    const onSaveEndRef = useRef(onSaveEnd)
    onSaveEndRef.current = onSaveEnd
    const baseConflicted =
        conflictedMarkerVersion !== undefined && baseVersion <= conflictedMarkerVersion
    useEffect(() => {
        if (baseConflicted) setPending(null)
    }, [baseConflicted])
    return (
        <section
            className="space-y-4 rounded-lg border border-[var(--sa-border)] bg-[var(--sa-muted)]/40 p-4"
            aria-label={ui.message('Edit place content')}
        >
            <h3 className="text-sm font-semibold">
                {ui.message('Edit place content')} · #{marker.id}
            </h3>
            <form
                className="space-y-4"
                onSubmit={(event) => {
                    event.preventDefault()
                    if (baseConflicted) return
                    const result = markerTextSchema.safeParse(draft)
                    if (!result.success) {
                        setError('Check the title and both opening times.')
                        return
                    }
                    setError('')
                    setPending(result.data)
                }}
            >
                <MarkerFields draft={draft} setDraft={setDraft} disabled={saving} />
                <div className="flex flex-wrap items-center gap-2 pt-1">
                    <ShadcnButton type="submit" size="sm" disabled={saving || baseConflicted}>
                        {ui.message('Save')}
                    </ShadcnButton>
                    <ShadcnButton variant="outline" size="sm" onClick={close}>
                        {ui.message('Cancel')}
                    </ShadcnButton>
                </div>
                {baseConflicted && (
                    <Alert variant="destructive" role="alert">
                        {ui.message('The item changed. Review the refreshed list.')}
                    </Alert>
                )}
                {!baseConflicted && error && (
                    <Alert variant="destructive" role="alert">
                        {ui.message(error)}
                    </Alert>
                )}
            </form>
            {pending && !baseConflicted && (
                <section
                    className="space-y-3 rounded-lg border border-[var(--sa-warning-border)] bg-[var(--sa-background)] p-4 shadow-xs"
                    role="alertdialog"
                    aria-modal="false"
                    aria-labelledby="edit-confirm-title"
                >
                    <h4 id="edit-confirm-title" className="text-sm font-semibold">
                        {ui.message('Edit place content')} · {pending.title}
                    </h4>
                    <p className="text-sm text-[var(--sa-muted-foreground)]">
                        {ui.message('This saves changes while keeping the current review status.')}
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                        <ShadcnButton
                            size="sm"
                            disabled={saving || baseConflicted}
                            onClick={() => {
                                if (baseConflicted || isVersionConflictedRef.current?.(baseVersion))
                                    return
                                setSaving(true)
                                onSaveStartRef.current?.()
                                let abortedByConflict = false
                                work.run((signal) => {
                                    // Recheck the synchronous conflict ref after acquiring the
                                    // session lock so a queued Confirm cannot send a stale PATCH
                                    // after an earlier edit session already received 409.
                                    if (isVersionConflictedRef.current?.(baseVersion)) {
                                        abortedByConflict = true
                                        return Promise.resolve(null)
                                    }
                                    return api
                                        .editMarker(marker.id, pending, signal, {
                                            expectedVersion: baseVersion,
                                        })
                                        .catch((reason: unknown) => {
                                            if (
                                                reason instanceof ApiError &&
                                                reason.status === 409
                                            ) {
                                                onConflictSyncRef.current?.(baseVersion)
                                            }
                                            throw reason
                                        })
                                })
                                    .then((result) => {
                                        setPending(null)
                                        if (abortedByConflict || result === null) return
                                        saved?.(result)
                                        close()
                                    })
                                    .catch((reason: unknown) => {
                                        setPending(null)
                                        if (reason instanceof ApiError && reason.status === 409) {
                                            const message = moderationError(reason)
                                            if (onConflict) onConflict(message, baseVersion)
                                            else setError(message)
                                            return
                                        }
                                        if (
                                            reason instanceof ApiError &&
                                            api.isMissingRoute(reason) &&
                                            !reason.body
                                        ) {
                                            setError('Server update required')
                                            return
                                        }
                                        setError(moderationError(reason))
                                    })
                                    .finally(() => {
                                        setSaving(false)
                                        onSaveEndRef.current?.()
                                    })
                            }}
                        >
                            {ui.message('Confirm')}
                        </ShadcnButton>
                        <ShadcnButton variant="outline" size="sm" onClick={() => setPending(null)}>
                            {ui.message('Cancel')}
                        </ShadcnButton>
                    </div>
                </section>
            )}
        </section>
    )
}
