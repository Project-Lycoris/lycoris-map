import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router'
import { DesignButton } from '@/shared/ui/design-primitives'
import { ApiError } from '@/shared/api/ApiError'
import type { Marker } from '@/shared/api/markers'
import { markerTextSchema, type MarkerText } from '@/shared/api/markerWrites'
import { FacilityTags } from '@/features/places/FacilityTags'
import { VenueTag } from '@/features/places/VenueTag'
import { categoryLabels, openingHours, publicImageUrl } from '@/features/places/model'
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

    return (
        <section className="admin-content all-places">
            <div className="admin-toolbar all-places-filters">
                <label className="admin-field all-search">
                    {ui.message('Search')}
                    <input
                        type="search"
                        value={search}
                        maxLength={255}
                        placeholder={ui.message('Search title, submitter or place ID')}
                        onChange={(event) => setSearch(event.target.value)}
                    />
                </label>
                <label className="admin-field">
                    {ui.message('Review status')}
                    <select
                        value={status}
                        onChange={(e) => setParam({ status: e.target.value, page: '' })}
                    >
                        {statusOptions.map(([value, label]) => (
                            <option key={value} value={value}>
                                {ui.message(label)}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="admin-field">
                    {ui.message('Category')}
                    <select
                        value={category}
                        onChange={(e) => setParam({ category: e.target.value, page: '' })}
                    >
                        <option value="">{ui.message('All categories')}</option>
                        {categories.map((value) => (
                            <option key={value} value={value}>
                                {ui.message(categoryLabels[value])}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="admin-field">
                    {ui.message('Disable state')}
                    <select
                        value={deactivated}
                        onChange={(e) => setParam({ deactivated: e.target.value, page: '' })}
                    >
                        {deactivatedOptions.map(([value, label]) => (
                            <option key={value} value={value}>
                                {ui.message(label)}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="admin-field">
                    {ui.message('Sort')}
                    <select
                        value={sort}
                        onChange={(e) => setParam({ sort: e.target.value, page: '' })}
                    >
                        {sortOptions.map(([value, label]) => (
                            <option key={value} value={value}>
                                {ui.message(label)}
                            </option>
                        ))}
                    </select>
                </label>
                <DesignButton disabled={query.isFetching} onClick={() => void query.refetch()}>
                    {ui.message('Refresh')}
                </DesignButton>
            </div>
            <p role="status">
                {ui.message(
                    missing
                        ? 'Server update required to browse all places'
                        : query.isError
                          ? 'The request failed. Refresh and try again.'
                          : query.isFetching
                            ? 'Loading places…'
                            : !visible.length
                              ? 'No items.'
                              : '',
                )}
            </p>
            <div className={`review-master ${selected ? 'has-selection' : ''}`}>
                <div className="review-list-pane">
                    <ul className="review-list" aria-label={ui.message('All places')}>
                        {visible.map((marker) => {
                            const image = publicImageUrl(marker.markImage)
                            return (
                                <li
                                    key={marker.id}
                                    aria-current={selected?.id === marker.id || undefined}
                                >
                                    <button
                                        type="button"
                                        className="review-row"
                                        data-key={marker.id}
                                        aria-current={selected?.id === marker.id || undefined}
                                        onClick={() => setParam({ markerId: String(marker.id) })}
                                    >
                                        {image ? (
                                            <img
                                                className="review-thumb"
                                                src={image}
                                                alt=""
                                                loading="lazy"
                                            />
                                        ) : (
                                            <span className="review-thumb review-thumb-badge">
                                                <span
                                                    className="review-thumb-text"
                                                    aria-hidden="true"
                                                >
                                                    {ui.message(categoryLabels[marker.category])}
                                                </span>
                                            </span>
                                        )}
                                        <span className="review-row-text">
                                            <span className="review-row-title">{marker.title}</span>
                                            <span className="review-row-meta">
                                                {ui.message(categoryLabels[marker.category])}
                                                {' · '}
                                                <MarkerStatus marker={marker} />
                                                {' · '}
                                                <time
                                                    dateTime={marker.updatedAt}
                                                    title={fullTime(marker.updatedAt, ui.language)}
                                                >
                                                    {relativeTime(marker.updatedAt, ui.language)}
                                                </time>
                                            </span>
                                        </span>
                                    </button>
                                </li>
                            )
                        })}
                    </ul>
                    {!visible.length && !query.isPending && !query.isError && (
                        <p className="review-empty">{ui.message('No items.')}</p>
                    )}
                </div>
                <div className="review-detail-pane">
                    <DesignButton
                        className="review-back"
                        onClick={() => setParam({ markerId: '' })}
                    >
                        {ui.message('Back to list')}
                    </DesignButton>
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
                        <aside className="review-detail review-detail-empty" aria-label="Details" />
                    )}
                </div>
            </div>
            <div className="all-places-pager">
                <Pagination
                    page={Math.min(page, totalPages - 1)}
                    total={totalPages}
                    busy={query.isFetching}
                    change={(value) => setParam({ page: value <= 0 ? '' : String(value) })}
                />
                <p>
                    {Math.min(page, totalPages - 1) + 1} / {totalPages} ·{' '}
                    {query.data?.totalElements ?? 0} {ui.message('places')}
                </p>
            </div>
            <UndoNotifications entries={undo.entries} undo={undo.undo} dismiss={undo.dismiss} />
        </section>
    )
}

function MarkerStatus({ marker }: { marker: api.AdminMarker }) {
    const ui = useAdminUi()
    if (marker.deactivated)
        return <span className="marker-status status-disabled">{ui.message('Disabled')}</span>
    const label =
        marker.reviewStatus === 'PENDING'
            ? 'Pending'
            : marker.reviewStatus === 'APPROVED'
              ? 'Approved'
              : 'Rejected'
    return (
        <span className={`marker-status status-${marker.reviewStatus.toLowerCase()}`}>
            {ui.message(label)}
        </span>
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
            <header className="review-detail-header">
                <p className="review-kind">
                    <MarkerStatus marker={marker} />
                </p>
                <h2>{marker.title}</h2>
                <p className="admin-meta">
                    #{marker.id} · {ui.message('Submitted by')} {marker.username}
                </p>
                <p className="admin-meta">
                    <time
                        dateTime={marker.updatedAt}
                        title={fullTime(marker.updatedAt, ui.language)}
                    >
                        {relativeTime(marker.updatedAt, ui.language)}
                    </time>
                </p>
            </header>
            <div className="review-detail-body">
                {marker.reviewNote && (
                    <p className="review-note">
                        {ui.message('Rejection reason')}:{' '}
                        {localizedReason(marker.reviewNote, ui.message)}
                    </p>
                )}
                <div className="review-tags">
                    <FacilityTags place={marker} />
                    <VenueTag place={marker} />
                    <span>{ui.message(categoryLabels[marker.category])}</span>
                    <span>{ui.message(marker.isPublic ? 'Public' : 'Private')}</span>
                </div>
                {marker.description && <p className="admin-description">{marker.description}</p>}
                <dl className="review-facts">
                    <div>
                        <dt>{ui.message('Opening hours')}</dt>
                        <dd>{openingHours(marker, ui.language)}</dd>
                    </div>
                    <div>
                        <dt>{ui.message('Opening hours note')}</dt>
                        <dd>{marker.openingHoursNote || '—'}</dd>
                    </div>
                    <div>
                        <dt>{ui.message('Coordinates')}</dt>
                        <dd>
                            {marker.lat}, {marker.lng}
                        </dd>
                    </div>
                </dl>
                <PlaceMapPreview lat={marker.lat} lng={marker.lng} title={marker.title} />
                <a href={`/maps?markerId=${marker.id}`} target="_blank" rel="noreferrer">
                    {ui.message('Open in map')}
                </a>
                {image && (
                    <a href={image} target="_blank" rel="noreferrer">
                        <img className="admin-photo" src={image} alt={ui.message('Photo')} />
                    </a>
                )}
                <ModerationTimeline markerId={marker.id} />
            </div>
            <footer className="review-detail-actions">
                {!marker.deactivated && marker.reviewStatus !== 'APPROVED' && (
                    <DesignButton
                        onClick={() => {
                            setError('')
                            onApprove()
                        }}
                        disabled={versionConflicted || savingEdit}
                    >
                        {ui.message('Approve')}
                    </DesignButton>
                )}
                {!marker.deactivated && marker.reviewStatus === 'PENDING' && (
                    <DesignButton
                        onClick={() => {
                            setError('')
                            onReject()
                        }}
                        disabled={versionConflicted}
                    >
                        {ui.message('Reject')}
                    </DesignButton>
                )}
                <DesignButton
                    onClick={() => {
                        setError('')
                        onEdit()
                    }}
                    disabled={!!marker.deactivated || versionConflicted}
                >
                    {ui.message('Edit')}
                </DesignButton>
                <DesignButton
                    disabled={busy || marker.deactivated === undefined}
                    onClick={() => {
                        setError('')
                        setConfirmAction(marker.deactivated ? 'restore' : 'disable')
                    }}
                >
                    {ui.message(
                        marker.deactivated === undefined
                            ? 'Server update required'
                            : marker.deactivated
                              ? 'Restore'
                              : 'Disable',
                    )}
                </DesignButton>
            </footer>
            {rejecting && !versionConflicted && (
                <RejectPanel
                    item={markerItem(marker)}
                    conflictedMarkerVersion={conflictedMarkerVersion}
                    close={onCancelReject}
                    submit={onRejectConfirm}
                />
            )}
            {editSession !== null && editSession.markerId === marker.id && !marker.deactivated && (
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
                        onEditConflict({ ...marker, version: baseVersion }, editSession.id)
                    }}
                />
            )}
            {confirmValid && confirmAction && (
                <section
                    className="review-reject"
                    role="alertdialog"
                    aria-modal="false"
                    aria-labelledby="disable-title"
                >
                    <h3 id="disable-title">
                        {ui.message(confirmAction === 'restore' ? 'Restore' : 'Disable')}
                    </h3>
                    <p>
                        {ui.message(
                            confirmAction === 'restore'
                                ? 'Restore this place with its previous visibility and review status?'
                                : 'This hides the place from the map. All data is kept and can be restored.',
                        )}
                    </p>
                    <div className="admin-actions">
                        <DesignButton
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
                        </DesignButton>
                        <DesignButton onClick={() => setConfirmAction(null)}>
                            {ui.message('Cancel')}
                        </DesignButton>
                    </div>
                </section>
            )}
            {error && <p role="alert">{ui.message(error)}</p>}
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
        <section className="review-editor" aria-label={ui.message('Edit place content')}>
            <h3>
                {ui.message('Edit place content')} · #{marker.id}
            </h3>
            <form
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
                <div className="admin-actions">
                    <DesignButton type="submit" disabled={saving || baseConflicted}>
                        {ui.message('Save')}
                    </DesignButton>
                    <DesignButton onClick={close}>{ui.message('Cancel')}</DesignButton>
                </div>
                {baseConflicted && (
                    <p role="alert">{ui.message('The item changed. Review the refreshed list.')}</p>
                )}
                {!baseConflicted && error && <p role="alert">{ui.message(error)}</p>}
            </form>
            {pending && !baseConflicted && (
                <section
                    className="review-inline-confirm"
                    role="alertdialog"
                    aria-modal="false"
                    aria-labelledby="edit-confirm-title"
                >
                    <h4 id="edit-confirm-title">
                        {ui.message('Edit place content')} · {pending.title}
                    </h4>
                    <p>
                        {ui.message('This saves changes while keeping the current review status.')}
                    </p>
                    <div className="admin-actions">
                        <DesignButton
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
                        </DesignButton>
                        <DesignButton onClick={() => setPending(null)}>
                            {ui.message('Cancel')}
                        </DesignButton>
                    </div>
                </section>
            )}
        </section>
    )
}
