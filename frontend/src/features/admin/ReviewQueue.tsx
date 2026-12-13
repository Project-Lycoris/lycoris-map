import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router'
import { Dialog } from 'radix-ui'
import { ArrowLeft, Check, Keyboard, MapPin, RefreshCw, Search, X } from 'lucide-react'
import { CategoryBadge } from '@/shared/ui/design-primitives'
import { categoryBadges, categoryLabels, publicImageUrl } from '@/features/places/model'
import { AdminPhoto } from './AdminPhoto'
import { ApiError } from '@/shared/api/ApiError'
import { readAccountPlace } from '@/shared/api/privatePlaces'
import type { MarkerText } from '@/shared/api/markerWrites'
import { cn } from '@/shared/lib/cn'
import { useAdminShellTheme } from './shadcn/AdminShell'
import {
    Badge,
    Card,
    Checkbox,
    Input,
    Kbd,
    NativeSelect,
    ShadcnButton,
    Skeleton,
} from './shadcn/primitives'
import { useAdminUi } from './ui'
import { useAdminWork } from './work'
import * as api from './api'
import { ReviewDetail } from './ReviewDetail'
import { fullTime, relativeTime } from './time'
import {
    editItem,
    editVerdictMismatch,
    imageItem,
    isEditProposalPermanentlyStale,
    isEditProposalStale,
    itemMatches,
    kindLabel,
    markerItem,
    type ReviewItem,
    type ReviewKind,
} from './reviewModel'
import { useUndoQueue } from './undoQueue'
import { UndoNotifications } from './UndoNotifications'
import { refreshModeration } from './refresh'

const quickBatchReasons = [
    'Information is inaccurate',
    'Duplicate place',
    'Wrong location',
    'Inappropriate photo',
    'Unrelated to accessibility or friendly facilities',
]

type SortOrder = 'oldest' | 'newest'
type Filter = 'all' | ReviewKind

function isWideViewport() {
    if (typeof window === 'undefined') return true
    return typeof window.matchMedia === 'function'
        ? window.matchMedia('(min-width: 1024px)').matches
        : window.innerWidth >= 1024
}

export function ReviewQueue() {
    const ui = useAdminUi(),
        work = useAdminWork(),
        client = useQueryClient(),
        [params, setParams] = useSearchParams(),
        [search, setSearch] = useState(''),
        [filter, setFilter] = useState<Filter>('all'),
        [sort, setSort] = useState<SortOrder>('oldest'),
        [selected, setSelected] = useState<string | null>(() => params.get('item')),
        [removed, setRemoved] = useState<Set<string>>(() => new Set()),
        [checked, setChecked] = useState<Map<string, ReviewItem>>(() => new Map()),
        [batchReject, setBatchReject] = useState(false),
        [batchReason, setBatchReason] = useState(''),
        [rejectRequest, setRejectRequest] = useState(0),
        [editRequest, setEditRequest] = useState(0),
        [overlayOpen, setOverlayOpen] = useState(false),
        [help, setHelp] = useState(false)

    const listSuccessGeneration = useRef(0)
    const query = useQuery({
        queryKey: [...work.prefix, 'review', ui.language],
        gcTime: 0,
        retry: false,
        queryFn: ({ signal }): Promise<ReviewItem[]> =>
            work.run(async (s) => {
                const [markers, edits, images] = await Promise.all([
                    api.readPendingMarkers(s),
                    api.readEdits(s),
                    api.readImages(s),
                ])
                listSuccessGeneration.current += 1
                return [
                    ...markers.map(markerItem),
                    ...edits.map(editItem),
                    ...images.map(imageItem),
                ]
            }, signal),
    })

    const all = useMemo(() => query.data ?? [], [query.data])
    const editBaselines = useMemo(
        () =>
            all.filter(
                (item): item is Extract<ReviewItem, { kind: 'edit' }> =>
                    item.kind === 'edit' &&
                    !isEditProposalPermanentlyStale(item.edit) &&
                    (item.edit.baseMarkerVersion != null ||
                        item.edit.baseContentCurrent != null ||
                        item.key === selected ||
                        checked.has(item.key)),
            ),
        [all, selected, checked],
    )
    const baselineQueries = useQueries({
        queries: editBaselines.map((item) => ({
            queryKey: [...work.prefix, 'current', item.markerId, 'zh'],
            gcTime: 0,
            retry: false,
            queryFn: ({ signal }: { signal: AbortSignal }) =>
                work.run((s) => readAccountPlace(String(item.markerId), 'zh', s), signal),
        })),
    })
    const [refetchedListVersions, setRefetchedListVersions] = useState<Map<string, number>>(
        () => new Map(),
    )
    const [failedListVersions, setFailedListVersions] = useState<Map<string, number>>(
        () => new Map(),
    )
    const [refetchedDetailVersions, setRefetchedDetailVersions] = useState<Map<string, number>>(
        () => new Map(),
    )
    const [failedDetailVersions, setFailedDetailVersions] = useState<Map<string, number>>(
        () => new Map(),
    )
    const [conflictedMarkerVersions, setConflictedMarkerVersions] = useState<Map<number, number>>(
        () => new Map(),
    )
    const [conflictedEditVersions, setConflictedEditVersions] = useState<Map<string, number>>(
        () => new Map(),
    )
    const [conflictedLegacyEditsAt, setConflictedLegacyEditsAt] = useState<Map<string, number>>(
        () => new Map(),
    )
    const cancelConflictedRef = useRef<
        ((predicate: (item: ReviewItem, decision: 'approve' | 'reject') => boolean) => void) | null
    >(null)
    const refetchingListVersions = useRef<Map<string, number>>(new Map())
    const refetchingDetailVersions = useRef<Map<string, number>>(new Map())
    const staleKeys = new Set<string>()
    const verifyingKeys = new Set<string>()
    const blockedApproveKeys = new Set<string>()
    const conflictedMarkerKeys = new Set<string>()
    const pendingListRefetches: [string, number][] = []
    const pendingDetailRefetches: [string, number, number][] = []
    for (const item of all) {
        if (item.kind === 'marker') {
            const rejectedVersion = conflictedMarkerVersions.get(item.marker.id)
            if (rejectedVersion !== undefined && item.marker.version <= rejectedVersion) {
                conflictedMarkerKeys.add(item.key)
                blockedApproveKeys.add(item.key)
            }
        } else if (item.kind === 'edit') {
            if (isEditProposalPermanentlyStale(item.edit)) {
                staleKeys.add(item.key)
                blockedApproveKeys.add(item.key)
            } else if (item.edit.currentMarkerVersion == null) {
                const rejectedGen = conflictedLegacyEditsAt.get(item.key)
                if (rejectedGen !== undefined && listSuccessGeneration.current <= rejectedGen) {
                    verifyingKeys.add(item.key)
                    blockedApproveKeys.add(item.key)
                }
            }
        }
    }
    editBaselines.forEach((item, index) => {
        if (isEditProposalPermanentlyStale(item.edit)) {
            staleKeys.add(item.key)
            blockedApproveKeys.add(item.key)
            return
        }
        const baseline = baselineQueries[index]
        const rejectedEditVersion = conflictedEditVersions.get(item.key)
        const observedEditVersion = item.edit.currentMarkerVersion ?? baseline?.data?.version
        if (
            rejectedEditVersion !== undefined &&
            (observedEditVersion === undefined || observedEditVersion <= rejectedEditVersion)
        ) {
            verifyingKeys.add(item.key)
            blockedApproveKeys.add(item.key)
            return
        }
        if (!baseline || baseline.isPending || baseline.isError) {
            verifyingKeys.add(item.key)
            blockedApproveKeys.add(item.key)
            return
        }
        const mismatch = editVerdictMismatch(item.edit, baseline.data)
        if (mismatch === 'list') {
            const seenVersion = baseline.data!.version
            verifyingKeys.add(item.key)
            blockedApproveKeys.add(item.key)
            if (
                failedListVersions.get(item.key) !== seenVersion &&
                refetchedListVersions.get(item.key) !== seenVersion &&
                refetchingListVersions.current.get(item.key) !== seenVersion
            ) {
                pendingListRefetches.push([item.key, seenVersion])
            }
            return
        } else if (mismatch === 'detail') {
            const listVersion = item.edit.currentMarkerVersion!
            verifyingKeys.add(item.key)
            blockedApproveKeys.add(item.key)
            if (
                failedDetailVersions.get(item.key) !== listVersion &&
                refetchedDetailVersions.get(item.key) !== listVersion &&
                refetchingDetailVersions.current.get(item.key) !== listVersion
            ) {
                pendingDetailRefetches.push([item.key, listVersion, index])
            }
            return
        }
        if (isEditProposalStale(item.edit, baseline.data)) {
            staleKeys.add(item.key)
            blockedApproveKeys.add(item.key)
        }
    })
    const listRefetchSignature = pendingListRefetches.map(([k, v]) => `${k}:${v}`).join(',')
    useEffect(() => {
        if (!pendingListRefetches.length) return
        const batch = [...pendingListRefetches]
        for (const [key, version] of batch) refetchingListVersions.current.set(key, version)
        void query.refetch().then((result) => {
            if (result.isError) {
                for (const [key] of batch) refetchingListVersions.current.delete(key)
                setFailedListVersions((previous) => {
                    const next = new Map(previous)
                    for (const [key, version] of batch) next.set(key, version)
                    return next
                })
                return
            }
            setRefetchedListVersions((previous) => {
                const next = new Map(previous)
                for (const [key, version] of batch) next.set(key, version)
                return next
            })
        })
        // Trigger once per distinct (item, observedDetailVersion) disagreement signature.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [listRefetchSignature])
    const detailRefetchSignature = pendingDetailRefetches.map(([k, v]) => `${k}:${v}`).join(',')
    useEffect(() => {
        if (!pendingDetailRefetches.length) return
        const batch = [...pendingDetailRefetches]
        for (const [key, version] of batch) refetchingDetailVersions.current.set(key, version)
        for (const [key, version, index] of batch) {
            const baseline = baselineQueries[index]
            if (!baseline) continue
            void baseline.refetch().then((result) => {
                if (result.isError) {
                    refetchingDetailVersions.current.delete(key)
                    setFailedDetailVersions((previous) => {
                        const next = new Map(previous)
                        next.set(key, version)
                        return next
                    })
                    return
                }
                setRefetchedDetailVersions((previous) => {
                    const next = new Map(previous)
                    next.set(key, version)
                    return next
                })
            })
        }
        // Trigger once per distinct (item, observedListVersion) disagreement signature.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [detailRefetchSignature])

    const resetVerdictTrackers = useCallback(() => {
        refetchingListVersions.current.clear()
        refetchingDetailVersions.current.clear()
        setRefetchedListVersions(new Map())
        setFailedListVersions(new Map())
        setRefetchedDetailVersions(new Map())
        setFailedDetailVersions(new Map())
    }, [])

    const handleRefresh = () => {
        resetVerdictTrackers()
        void query.refetch()
        void client.invalidateQueries({ queryKey: [...work.prefix, 'current'] })
    }
    const queue = useMemo(() => all.filter((item) => !removed.has(item.key)), [all, removed])
    const counts = useMemo(() => {
        const searched = queue.filter((item) => itemMatches(item, search))
        return {
            all: searched.length,
            marker: searched.filter((item) => item.kind === 'marker').length,
            edit: searched.filter((item) => item.kind === 'edit').length,
            image: searched.filter((item) => item.kind === 'image').length,
        }
    }, [queue, search])
    const filtered = useMemo(() => {
        const searched = queue.filter(
            (item) => itemMatches(item, search) && (filter === 'all' || item.kind === filter),
        )
        searched.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id)
        return sort === 'oldest' ? searched : searched.reverse()
    }, [queue, search, filter, sort])

    const searchRef = useRef(search)
    searchRef.current = search
    const filterRef = useRef(filter)
    filterRef.current = filter
    const filteredRef = useRef(filtered)
    filteredRef.current = filtered
    const selectedRef = useRef(selected)
    selectedRef.current = selected

    const restore = useCallback((items: ReviewItem[], options?: { select?: boolean }) => {
        setRemoved((previous) => {
            const next = new Set(previous)
            for (const item of items) next.delete(item.key)
            return next
        })
        setSelected((previous) => {
            // Only take over selection on explicit user undo, or on desktop when nothing is
            // selected (on narrow screens `null` means the reviewer is viewing the list pane).
            if (!options?.select) {
                if (previous !== null) return previous
                const wide =
                    typeof window.matchMedia === 'function'
                        ? window.matchMedia('(min-width: 1024px)').matches
                        : window.innerWidth >= 1024
                if (!wide) return previous
            }
            const firstVisible = items.find(
                (item) =>
                    itemMatches(item, searchRef.current) &&
                    (filterRef.current === 'all' || item.kind === filterRef.current),
            )
            return firstVisible ? firstVisible.key : previous
        })
    }, [])
    const commit = useCallback(
        (items: ReviewItem[]) => {
            setChecked((previous) => {
                if (!items.some((item) => previous.has(item.key))) return previous
                const next = new Map(previous)
                for (const item of items) next.delete(item.key)
                return next
            })
            return refreshModeration(client, work.prefix, work.session.scope)
        },
        [client, work.prefix, work.session.scope],
    )
    const handleConflict = useCallback(
        (items: ReviewItem[], shouldRefresh: boolean) => {
            const batchMarkerMaxVersions = new Map<number, number>()
            const batchEditMaxVersions = new Map<string, number | null>()
            for (const item of items) {
                if (item.kind === 'marker') {
                    const existing = batchMarkerMaxVersions.get(item.marker.id)
                    if (existing === undefined || item.marker.version > existing)
                        batchMarkerMaxVersions.set(item.marker.id, item.marker.version)
                } else if (item.kind === 'edit') {
                    const seenVersion = item.edit.currentMarkerVersion ?? null
                    const existing = batchEditMaxVersions.get(item.key)
                    if (existing === undefined) {
                        batchEditMaxVersions.set(item.key, seenVersion)
                    } else if (
                        seenVersion === null ||
                        (existing !== null && seenVersion > existing)
                    ) {
                        batchEditMaxVersions.set(item.key, seenVersion)
                    }
                }
            }
            setConflictedMarkerVersions((previous) => {
                let changed = false
                const next = new Map(previous)
                for (const [markerId, version] of batchMarkerMaxVersions) {
                    const existing = next.get(markerId)
                    if (existing === undefined || version > existing) {
                        next.set(markerId, version)
                        changed = true
                    }
                }
                return changed ? next : previous
            })
            setConflictedEditVersions((previous) => {
                let changed = false
                const next = new Map(previous)
                for (const item of items) {
                    if (item.kind !== 'edit') continue
                    if (item.edit.currentMarkerVersion == null) continue
                    const seenVersion = item.edit.currentMarkerVersion
                    const existing = next.get(item.key)
                    if (existing === undefined || seenVersion > existing) {
                        next.set(item.key, seenVersion)
                        changed = true
                    }
                }
                return changed ? next : previous
            })
            setConflictedLegacyEditsAt((previous) => {
                let changed = false
                const next = new Map(previous)
                const currentGen = listSuccessGeneration.current
                for (const item of items) {
                    if (item.kind !== 'edit') continue
                    if (item.edit.currentMarkerVersion != null) continue
                    if (item.edit.baseMarkerVersion === null) continue
                    const existing = next.get(item.key)
                    if (existing === undefined || currentGen > existing) {
                        next.set(item.key, currentGen)
                        changed = true
                    }
                }
                return changed ? next : previous
            })
            cancelConflictedRef.current?.((queued, decision) => {
                if (queued.kind === 'marker') {
                    const maxVersion = batchMarkerMaxVersions.get(queued.marker.id)
                    return maxVersion !== undefined && queued.marker.version <= maxVersion
                }
                if (queued.kind === 'edit') {
                    // Rejecting a stale pending edit proposal is always valid on the backend;
                    // only queued edit approvals depend on the proposal baseline.
                    if (decision !== 'approve') return false
                    if (!batchEditMaxVersions.has(queued.key)) return false
                    const maxVersion = batchEditMaxVersions.get(queued.key)
                    return (
                        maxVersion == null ||
                        queued.edit.currentMarkerVersion == null ||
                        queued.edit.currentMarkerVersion <= maxVersion
                    )
                }
                return false
            })
            setChecked((previous) => {
                if (!items.some((item) => previous.has(item.key))) return previous
                const next = new Map(previous)
                for (const item of items) next.delete(item.key)
                return next
            })
            resetVerdictTrackers()
            if (!shouldRefresh) return
            return refreshModeration(client, work.prefix, work.session.scope)
        },
        [client, resetVerdictTrackers, work.prefix, work.session.scope],
    )
    // This view is keyed by account, so the owner is fixed for its lifetime.
    const owner = useRef(work.session.scope).current
    const undo = useUndoQueue({
        run: work.run,
        isCurrent: () => !!owner && !!work.session.store?.isCurrent(owner),
        // Pending submissions are authored in Chinese; keep the existing
        // moderation `lang` semantics independent of the dashboard locale.
        language: 'zh',
        actorPublicId: owner?.publicId,
        onRestore: restore,
        onCommit: commit,
        onConflict: handleConflict,
    })
    cancelConflictedRef.current = undo.cancelConflicted

    const clearedItemRef = useRef<string | null>(null)
    const manuallyClearedRef = useRef(false)
    const lastUrlItemRef = useRef<string | null>(params.get('item'))
    const lastSelectedRef = useRef<string | null>(selected)
    const mobileBackRef = useRef<HTMLButtonElement | null>(null)

    useEffect(() => {
        const fromUrl = params.get('item')
        const urlChanged = fromUrl !== lastUrlItemRef.current
        lastUrlItemRef.current = fromUrl

        if (!fromUrl) clearedItemRef.current = null

        if (urlChanged) {
            if (fromUrl && fromUrl !== clearedItemRef.current) {
                manuallyClearedRef.current = false
                const match = filtered.find((item) => item.key === fromUrl)
                if (match) {
                    if (match.key !== selected) setSelected(match.key)
                    return
                }
            } else if (!fromUrl && !isWideViewport()) {
                if (selected !== null) setSelected(null)
                return
            }
        }

        if (selected && filtered.some((item) => item.key === selected)) return

        const effectiveFromUrl = fromUrl && fromUrl !== clearedItemRef.current ? fromUrl : null
        const fromQuery = filtered.find((item) => item.key === effectiveFromUrl)
        // Narrow screens start on the list so the first item is not opened
        // before the reviewer chooses one; desktop master-detail selects it
        // unless the reviewer explicitly went back to the list.
        const target =
            fromQuery ?? (isWideViewport() && !manuallyClearedRef.current ? filtered[0] : undefined)
        setSelected(target?.key ?? null)
    }, [filtered, selected, params])

    useEffect(() => {
        const selectedChanged = selected !== lastSelectedRef.current
        lastSelectedRef.current = selected
        if (!selectedChanged || !selected) return
        if (params.get('item') === selected) return
        const next = new URLSearchParams(params)
        next.set('item', selected)
        lastUrlItemRef.current = selected
        setParams(next, { replace: true })
    }, [selected, params, setParams])

    useEffect(() => {
        if (checked.size === 0) {
            setBatchReject(false)
            setBatchReason('')
        }
    }, [checked.size])

    useEffect(() => {
        setChecked((previous) => {
            const keys = new Set(queue.map((item) => item.key))
            let changed = false
            const next = new Map<string, ReviewItem>()
            for (const [key, captured] of previous) {
                if (keys.has(key)) next.set(key, captured)
                else changed = true
            }
            return changed ? next : previous
        })
    }, [queue])

    const handleOverlayChange = useCallback((open: boolean) => setOverlayOpen(open), [])

    const selectedItem = filtered.find((item) => item.key === selected) ?? null

    const removeAndSelectNext = (items: ReviewItem[], options?: { onlyIfSelected?: string }) => {
        const keys = new Set(items.map((item) => item.key))
        const currentFiltered = filteredRef.current
        const currentSelected = selectedRef.current
        const index = currentFiltered.findIndex((item) => item.key === currentSelected)
        const remaining = currentFiltered.filter((item) => !keys.has(item.key))
        const next = remaining[Math.min(Math.max(index, 0), Math.max(remaining.length - 1, 0))]
        setRemoved((previous) => new Set([...previous, ...keys]))
        setChecked((previous) => {
            if (!items.some((item) => previous.has(item.key))) return previous
            const nextChecked = new Map(previous)
            for (const key of keys) nextChecked.delete(key)
            return nextChecked
        })
        if (options?.onlyIfSelected === undefined || currentSelected === options.onlyIfSelected) {
            setSelected(next?.key ?? null)
        }
    }

    const approve = (item: ReviewItem) => {
        if (blockedApproveKeys.has(item.key)) return
        removeAndSelectNext([item])
        undo.schedule({ items: [item], decision: 'approve' })
    }
    const reject = (item: ReviewItem, reason: string, expectedVersion?: number) => {
        if (item.kind === 'marker') {
            const targetVersion = expectedVersion ?? item.marker.version
            if (
                conflictedMarkerKeys.has(item.key) ||
                (conflictedMarkerVersions.get(item.marker.id) ?? -Infinity) >= targetVersion
            )
                return
        }
        const versioned =
            item.kind === 'marker' && expectedVersion !== undefined
                ? { ...item, marker: { ...item.marker, version: expectedVersion } }
                : item
        removeAndSelectNext([versioned])
        undo.schedule({ items: [versioned], decision: 'reject', reason })
    }
    const approveWithChanges = async (
        item: ReviewItem,
        changes: MarkerText,
        expectedVersion?: number,
    ) => {
        try {
            await work.run((signal) =>
                api.moderate(
                    item.kind === 'marker' ? 'markers' : 'edits',
                    item.id,
                    'approve',
                    'zh',
                    signal,
                    {
                        changes,
                        ...(item.kind === 'marker'
                            ? { expectedVersion: expectedVersion ?? item.marker.version }
                            : {}),
                    },
                ),
            )
        } catch (error) {
            if (error instanceof ApiError && error.status === 409) {
                const conflictedItem =
                    item.kind === 'marker' && expectedVersion !== undefined
                        ? { ...item, marker: { ...item.marker, version: expectedVersion } }
                        : item
                await handleConflict([conflictedItem], true)
            }
            throw error
        }
        removeAndSelectNext([item], { onlyIfSelected: item.key })
        commit([item])
    }
    // Include every checked item still in the queue (matching the banner's `checked.size`),
    // even if the reviewer switched filters or search after checking earlier items.
    const selectedItems = useMemo(() => {
        const items = queue
            .map((item) => checked.get(item.key))
            .filter((item): item is ReviewItem => item !== undefined)
        items.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id)
        return sort === 'oldest' ? items : items.reverse()
    }, [queue, checked, sort])
    const isCapturedMarkerConflicted = (item: ReviewItem) =>
        item.kind === 'marker' &&
        (conflictedMarkerVersions.get(item.marker.id) ?? -Infinity) >= item.marker.version
    const bulk = (decision: 'approve' | 'reject', reason?: string) => {
        if (!selectedItems.length) return
        const items =
            decision === 'approve'
                ? selectedItems.filter(
                      (item) =>
                          !blockedApproveKeys.has(item.key) && !isCapturedMarkerConflicted(item),
                  )
                : selectedItems.filter(
                      (item) =>
                          !conflictedMarkerKeys.has(item.key) && !isCapturedMarkerConflicted(item),
                  )
        const skipped =
            decision === 'approve'
                ? selectedItems.filter((item) => staleKeys.has(item.key)).length
                : 0
        const skippedUnverified =
            decision === 'approve'
                ? selectedItems.filter(
                      (item) =>
                          !staleKeys.has(item.key) &&
                          (blockedApproveKeys.has(item.key) || isCapturedMarkerConflicted(item)),
                  ).length
                : selectedItems.length - items.length
        if (items.length) {
            removeAndSelectNext(items)
            undo.schedule({ items, decision, reason, skipped, skippedUnverified, batch: true })
        } else if (skipped || skippedUnverified) {
            undo.report({ ok: 0, failed: 0, failures: [], skipped, skippedUnverified })
        }
        setChecked(new Map())
        setBatchReject(false)
        setBatchReason('')
    }

    const toggleChecked = (item: ReviewItem) =>
        setChecked((previous) => {
            const next = new Map(previous)
            if (next.has(item.key)) next.delete(item.key)
            else next.set(item.key, item)
            return next
        })
    const toggleSelectAllFiltered = () =>
        setChecked((previous) => {
            if (allFilteredChecked) {
                const next = new Map(previous)
                for (const item of filtered) next.delete(item.key)
                return next
            }
            const next = new Map(previous)
            for (const item of filtered) {
                // Keep already-captured snapshots so a background refresh cannot
                // silently advance the expectedVersion of an item the reviewer already checked.
                if (!next.has(item.key)) next.set(item.key, item)
            }
            return next
        })
    const select = (key: string, options?: { focusBackOnNarrow?: boolean }) => {
        clearedItemRef.current = null
        manuallyClearedRef.current = false
        setSelected(key)
        if (options?.focusBackOnNarrow && !isWideViewport()) {
            requestAnimationFrame(() => mobileBackRef.current?.focus())
        }
    }
    const allFilteredChecked =
        filtered.length > 0 && filtered.every((item) => checked.has(item.key))

    useEffect(() => {
        const keydown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
            if (event.isComposing) return
            const target = event.target
            if (
                target instanceof HTMLElement &&
                (target.matches('input, textarea, select, [contenteditable="true"]') ||
                    target.closest('[contenteditable="true"]'))
            )
                return
            // Never fire review shortcuts while any external dialog (such as Cmd+K,
            // mobile navigation drawer, or confirmation alertdialog) is open.
            if (
                document.querySelector(
                    '[role="dialog"]:not([data-shortcut-help]), [role="alertdialog"]',
                )
            )
                return
            const key = event.key
            // A reason form or in-place editor owns the keyboard; only Escape
            // (handled by that panel) may act while it is open.
            if (overlayOpen) return
            if (key === '?' || (key === '/' && event.shiftKey)) {
                event.preventDefault()
                setHelp((value) => !value)
                return
            }
            if (key === 'Escape') {
                if (help) setHelp(false)
                if (batchReject) setBatchReject(false)
                return
            }
            if (help || batchReject) return
            if (key === 'z' || key === 'Z') {
                event.preventDefault()
                if (!event.repeat) undo.undoLatest()
                return
            }
            if (key === 'j' || key === 'J' || key === 'ArrowDown') {
                event.preventDefault()
                const index = filtered.findIndex((item) => item.key === selected)
                const next = filtered[Math.min(index + 1, filtered.length - 1)]
                if (next) select(next.key)
                return
            }
            if (key === 'k' || key === 'K' || key === 'ArrowUp') {
                event.preventDefault()
                const index = filtered.findIndex((item) => item.key === selected)
                const next = filtered[Math.max(index - 1, 0)]
                if (next) select(next.key)
                return
            }
            if (!selectedItem) return
            // Decision keys act once per press. Auto-repeat would approve each newly
            // selected item while the key is held.
            if (event.repeat && 'aArReExXzZ'.includes(key)) {
                event.preventDefault()
                return
            }
            if (key === 'a' || key === 'A') {
                event.preventDefault()
                if (!blockedApproveKeys.has(selectedItem.key)) approve(selectedItem)
                return
            }
            if (key === 'r' || key === 'R') {
                event.preventDefault()
                if (!conflictedMarkerKeys.has(selectedItem.key))
                    setRejectRequest((value) => value + 1)
                return
            }
            if (key === 'e' || key === 'E') {
                if (selectedItem.kind === 'image' || blockedApproveKeys.has(selectedItem.key))
                    return
                event.preventDefault()
                setEditRequest((value) => value + 1)
                return
            }
            if (key === 'x' || key === 'X') {
                event.preventDefault()
                toggleChecked(selectedItem)
            }
        }
        window.addEventListener('keydown', keydown)
        return () => window.removeEventListener('keydown', keydown)
    })

    const listRef = useRef<HTMLUListElement>(null)

    useEffect(() => {
        if (!selected || !listRef.current) return
        const row = listRef.current.querySelector<HTMLElement>(
            `[data-key="${CSS.escape(selected)}"]`,
        )
        row?.scrollIntoView?.({ block: 'nearest' })
    }, [selected])

    const statusText = query.isError
        ? 'The request failed. Refresh and try again.'
        : query.isFetching
          ? 'Loading places…'
          : !queue.length
            ? 'No items.'
            : ''

    return (
        <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
                        {ui.message('Review')}
                    </h2>
                    <p className="mt-0.5 text-sm text-[var(--sa-muted-foreground)]">
                        {ui.message('Review pending places, edit proposals, and photos')}
                    </p>
                </div>
                <div className="flex items-center gap-2">
                    <ShadcnButton
                        variant="outline"
                        size="sm"
                        className="hidden sm:inline-flex"
                        aria-label={ui.message('Keyboard shortcuts')}
                        onClick={() => setHelp((value) => !value)}
                    >
                        <Keyboard className="h-3.5 w-3.5" aria-hidden="true" />
                        <Kbd aria-hidden="true">?</Kbd>
                    </ShadcnButton>
                    <ShadcnButton
                        variant="outline"
                        size="sm"
                        disabled={query.isFetching}
                        onClick={handleRefresh}
                    >
                        <RefreshCw
                            className={cn('h-3.5 w-3.5', query.isFetching && 'animate-spin')}
                            aria-hidden="true"
                        />
                        <span>{ui.message('Refresh')}</span>
                    </ShadcnButton>
                </div>
            </div>

            {/* Filter & Search Toolbar (satnaing/shadcn-admin DataTableToolbar style) */}
            <Card className="p-3 sm:p-4">
                <div className="flex flex-col gap-3 xl:flex-row xl:flex-wrap xl:items-center xl:justify-between">
                    <div
                        className="grid grid-cols-2 gap-1 rounded-lg border border-[var(--sa-border)] bg-[var(--sa-muted)] p-1 sm:flex sm:flex-wrap sm:items-center"
                        role="group"
                        aria-label={ui.message('Filter by type')}
                    >
                        {(
                            [
                                ['all', 'All', counts.all],
                                ['marker', 'New place', counts.marker],
                                ['edit', 'Content changes', counts.edit],
                                ['image', 'Photo submission', counts.image],
                            ] as const
                        ).map(([value, label, count]) => (
                            <button
                                key={value}
                                type="button"
                                aria-pressed={filter === value}
                                onClick={() => setFilter(value)}
                                className={cn(
                                    'shrink-0 cursor-pointer rounded-md px-3 py-1.5 text-center text-xs font-medium whitespace-nowrap transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sa-ring)]',
                                    filter === value
                                        ? 'bg-[var(--sa-background)] text-[var(--sa-foreground)] shadow-xs'
                                        : 'text-[var(--sa-muted-foreground)] hover:text-[var(--sa-foreground)]',
                                )}
                            >
                                {ui.message(label)} ({count})
                            </button>
                        ))}
                    </div>

                    <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_168px] xl:min-w-[340px] xl:flex-1 xl:max-w-md">
                        <label className="relative block">
                            <span className="sr-only">{ui.message('Search')}</span>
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
                        </label>
                        <label className="block">
                            <span className="sr-only">{ui.message('Sort')}</span>
                            <NativeSelect
                                value={sort}
                                onChange={(event) =>
                                    setSort(event.target.value === 'newest' ? 'newest' : 'oldest')
                                }
                            >
                                <option value="oldest">{ui.message('Oldest first')}</option>
                                <option value="newest">{ui.message('Newest first')}</option>
                            </NativeSelect>
                        </label>
                    </div>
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

            {checked.size > 0 && (
                <Card
                    className="space-y-3 border-[var(--sa-primary)]/30 bg-[var(--sa-muted)]/40 p-3 sm:p-4"
                    role="region"
                    aria-label={ui.message('Bulk actions')}
                >
                    <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="default" className="tabular-nums">
                            {checked.size} {ui.message('selected')}
                        </Badge>
                        <ShadcnButton variant="default" size="sm" onClick={() => bulk('approve')}>
                            <Check className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{ui.message('Approve')}</span>
                        </ShadcnButton>
                        <ShadcnButton
                            variant="destructive"
                            size="sm"
                            onClick={() => setBatchReject((value) => !value)}
                        >
                            <X className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{ui.message('Reject')}</span>
                        </ShadcnButton>
                        <ShadcnButton
                            variant="ghost"
                            size="sm"
                            onClick={() => setChecked(new Map())}
                        >
                            {ui.message('Clear selection')}
                        </ShadcnButton>
                        <label className="ml-auto flex cursor-pointer items-center gap-2 text-xs text-[var(--sa-muted-foreground)]">
                            <Checkbox
                                checked={allFilteredChecked}
                                onChange={toggleSelectAllFiltered}
                            />
                            <span>
                                {ui.message('Select all filtered')} ({filtered.length})
                            </span>
                        </label>
                    </div>
                    {batchReject && (
                        <div className="space-y-3 border-t border-[var(--sa-border)] pt-3">
                            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                                <label className="grid flex-1 gap-1.5 text-xs font-medium text-[var(--sa-foreground)]">
                                    <span>{ui.message('Shared reason (optional)')}</span>
                                    <Input
                                        value={batchReason}
                                        maxLength={500}
                                        onChange={(event) => setBatchReason(event.target.value)}
                                    />
                                </label>
                                <div className="flex items-center gap-2">
                                    <ShadcnButton
                                        variant="destructive"
                                        size="sm"
                                        onClick={() => bulk('reject', batchReason)}
                                    >
                                        {ui.message('Confirm reject')}
                                    </ShadcnButton>
                                    <ShadcnButton
                                        variant="outline"
                                        size="sm"
                                        onClick={() => setBatchReject(false)}
                                    >
                                        {ui.message('Cancel')}
                                    </ShadcnButton>
                                </div>
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                                {quickBatchReasons
                                    .filter(
                                        (value) =>
                                            value !== 'Inappropriate photo' ||
                                            selectedItems.some((item) => item.kind === 'image'),
                                    )
                                    .map((value) => (
                                        <ShadcnButton
                                            key={value}
                                            variant={batchReason === value ? 'default' : 'outline'}
                                            size="xs"
                                            aria-pressed={batchReason === value}
                                            onClick={() =>
                                                setBatchReason(batchReason === value ? '' : value)
                                            }
                                        >
                                            {ui.message(value)}
                                        </ShadcnButton>
                                    ))}
                            </div>
                        </div>
                    )}
                </Card>
            )}

            {/* Responsive Master-Detail Grid (desktop 2-col, mobile list <-> detail) */}
            <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(320px,390px)_minmax(0,1fr)]">
                <Card className={cn('overflow-hidden', selectedItem ? 'hidden lg:block' : 'block')}>
                    {checked.size === 0 && (
                        <div className="flex items-center justify-between border-b border-[var(--sa-border)] bg-[var(--sa-muted)]/40 px-3.5 py-2.5">
                            <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--sa-muted-foreground)]">
                                <Checkbox
                                    checked={allFilteredChecked}
                                    disabled={!filtered.length}
                                    onChange={toggleSelectAllFiltered}
                                />
                                <span>
                                    {ui.message('Select all filtered')} ({filtered.length})
                                </span>
                            </label>
                        </div>
                    )}

                    {query.isPending && !query.isError ? (
                        <div className="divide-y divide-[var(--sa-border)]">
                            {[0, 1, 2, 3].map((row) => (
                                <div key={row} className="flex items-center gap-3 p-3.5">
                                    <Skeleton className="h-4 w-4 rounded" />
                                    <Skeleton className="h-11 w-11 shrink-0 rounded-lg" />
                                    <div className="min-w-0 flex-1 space-y-1.5">
                                        <Skeleton className="h-3.5 w-16" />
                                        <Skeleton className="h-4 w-4/5" />
                                        <Skeleton className="h-3 w-1/2" />
                                    </div>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <ul
                            className="divide-y divide-[var(--sa-border)] lg:max-h-[calc(100dvh-16rem)] lg:overflow-y-auto"
                            ref={listRef}
                            aria-label={ui.message('Review queue')}
                        >
                            {filtered.map((item) => {
                                const title =
                                    item.kind === 'marker' ? item.marker.title : item.title
                                const image =
                                    item.kind === 'image'
                                        ? publicImageUrl(item.image.imageUrl)
                                        : item.kind === 'marker'
                                          ? publicImageUrl(item.marker.markImage)
                                          : null
                                const category =
                                    item.kind === 'marker'
                                        ? item.marker.category
                                        : item.kind === 'edit'
                                          ? item.edit.category
                                          : null
                                const badge = category ? categoryBadges[category] : null
                                const isSelected = selected === item.key
                                return (
                                    <li
                                        key={item.key}
                                        aria-current={isSelected || undefined}
                                        className={cn(
                                            'flex items-start gap-2.5 px-3 py-3 transition-colors hover:bg-[var(--sa-muted)]/45',
                                            isSelected &&
                                                'bg-[var(--sa-accent)]/80 shadow-[inset_3px_0_0_var(--sa-primary)]',
                                        )}
                                    >
                                        <label className="-m-1.5 flex shrink-0 cursor-pointer items-center justify-center p-2 pt-2.5">
                                            <Checkbox
                                                aria-label={`${ui.message('Select')} ${title}`}
                                                checked={checked.has(item.key)}
                                                onChange={() => toggleChecked(item)}
                                            />
                                        </label>
                                        <button
                                            type="button"
                                            className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sa-ring)] focus-visible:rounded-md"
                                            data-key={item.key}
                                            aria-current={isSelected || undefined}
                                            onClick={() =>
                                                select(item.key, { focusBackOnNarrow: true })
                                            }
                                        >
                                            {image ? (
                                                <AdminPhoto
                                                    className="h-11 w-11 shrink-0 rounded-lg border border-[var(--sa-border)] object-cover"
                                                    src={image}
                                                    variant="thumb"
                                                    alt=""
                                                    loading="lazy"
                                                />
                                            ) : badge ? (
                                                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-[var(--sa-border)] bg-[var(--sa-muted)]">
                                                    <CategoryBadge category={badge} />
                                                </span>
                                            ) : category ? (
                                                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-[var(--sa-border)] bg-[var(--sa-muted)] px-1 text-center text-[10px] leading-tight text-[var(--sa-muted-foreground)]">
                                                    <span aria-hidden="true">
                                                        {ui.message(categoryLabels[category])}
                                                    </span>
                                                </span>
                                            ) : (
                                                <span
                                                    className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-[var(--sa-border)] bg-[var(--sa-muted)] text-[var(--sa-muted-foreground)]"
                                                    aria-hidden="true"
                                                >
                                                    <MapPin className="h-4 w-4" />
                                                </span>
                                            )}
                                            <span className="min-w-0 flex-1 space-y-1">
                                                <span className="flex flex-wrap items-center gap-1.5">
                                                    <Badge
                                                        variant="outline"
                                                        className="px-1.5 py-0 text-[10px]"
                                                    >
                                                        {ui.message(kindLabel(item.kind))}
                                                    </Badge>
                                                    {staleKeys.has(item.key) && (
                                                        <Badge
                                                            variant="warning"
                                                            className="px-1.5 py-0 text-[10px]"
                                                        >
                                                            {ui.message('Out of date')}
                                                        </Badge>
                                                    )}
                                                </span>
                                                <span className="block truncate text-sm font-medium text-[var(--sa-foreground)]">
                                                    {title}
                                                </span>
                                                <span className="block truncate text-xs text-[var(--sa-muted-foreground)]">
                                                    {item.submitter} ·{' '}
                                                    <time
                                                        dateTime={item.createdAt}
                                                        title={fullTime(
                                                            item.createdAt,
                                                            ui.language,
                                                        )}
                                                    >
                                                        {relativeTime(item.createdAt, ui.language)}
                                                    </time>
                                                </span>
                                            </span>
                                        </button>
                                    </li>
                                )
                            })}
                        </ul>
                    )}

                    {!filtered.length && !query.isPending && !query.isError && (
                        <div className="flex flex-col items-center justify-center gap-1.5 px-4 py-12 text-center">
                            <p className="text-sm font-medium text-[var(--sa-muted-foreground)]">
                                {ui.message('No matching items.')}
                            </p>
                        </div>
                    )}
                </Card>

                <div
                    className={cn('min-w-0 space-y-3', selectedItem ? 'block' : 'hidden lg:block')}
                >
                    <div className="lg:hidden">
                        <ShadcnButton
                            ref={mobileBackRef}
                            variant="outline"
                            size="sm"
                            onClick={() => {
                                const previousKey = selected
                                clearedItemRef.current = previousKey
                                manuallyClearedRef.current = true
                                setSelected(null)
                                const next = new URLSearchParams(params)
                                next.delete('item')
                                lastUrlItemRef.current = null
                                setParams(next, { replace: true })
                                requestAnimationFrame(() => {
                                    const row = previousKey
                                        ? Array.from(
                                              listRef.current?.querySelectorAll<HTMLButtonElement>(
                                                  'button[data-key]',
                                              ) ?? [],
                                          ).find((button) => button.dataset.key === previousKey)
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
                    <ReviewDetail
                        item={selectedItem}
                        onApprove={approve}
                        onReject={reject}
                        onApproveWithChanges={approveWithChanges}
                        onOverlayChange={handleOverlayChange}
                        rejectRequest={rejectRequest}
                        editRequest={editRequest}
                        verifying={selectedItem ? verifyingKeys.has(selectedItem.key) : false}
                        versionConflicted={
                            selectedItem ? conflictedMarkerKeys.has(selectedItem.key) : false
                        }
                        conflictedMarkerVersion={
                            selectedItem?.kind === 'marker'
                                ? conflictedMarkerVersions.get(selectedItem.marker.id)
                                : undefined
                        }
                    />
                </div>
            </div>

            <UndoNotifications entries={undo.entries} undo={undo.undo} dismiss={undo.dismiss} />
            <ShortcutHelp open={help} onOpenChange={setHelp} />
        </section>
    )
}

function ShortcutHelp({
    open,
    onOpenChange,
}: {
    open: boolean
    onOpenChange: (open: boolean) => void
}) {
    const ui = useAdminUi()
    const theme = useAdminShellTheme()
    const shortcuts: [string, string][] = [
        ['J / ↓', 'Next item'],
        ['K / ↑', 'Previous item'],
        ['A', 'Approve'],
        ['R', 'Reject'],
        ['E', 'Modify and approve'],
        ['X', 'Select item'],
        ['Z', 'Undo last action'],
        ['?', 'Keyboard shortcuts'],
    ]
    return (
        <Dialog.Root open={open} onOpenChange={onOpenChange}>
            <Dialog.Portal>
                <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[1px]" />
                <Dialog.Content
                    data-shortcut-help="true"
                    aria-describedby={undefined}
                    className={cn(
                        'shadcn-admin fixed top-1/2 left-1/2 z-50 min-h-0 w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 space-y-4 rounded-xl border border-[var(--sa-border)] bg-[var(--sa-card)] p-5 text-[var(--sa-card-foreground)] shadow-xl outline-none',
                        theme === 'dark' && 'dark',
                    )}
                    lang={ui.language}
                >
                    <div className="flex items-center justify-between gap-2">
                        <Dialog.Title className="text-base font-semibold">
                            {ui.message('Keyboard shortcuts')}
                        </Dialog.Title>
                        <Dialog.Close asChild>
                            <ShadcnButton
                                variant="ghost"
                                size="icon"
                                aria-label={ui.message('Close')}
                            >
                                <X className="h-4 w-4" />
                            </ShadcnButton>
                        </Dialog.Close>
                    </div>
                    <dl className="divide-y divide-[var(--sa-border)] text-sm">
                        {shortcuts.map(([key, label]) => (
                            <div key={key} className="flex items-center justify-between gap-4 py-2">
                                <dt>
                                    <Kbd>{key}</Kbd>
                                </dt>
                                <dd className="text-[var(--sa-muted-foreground)]">
                                    {ui.message(label)}
                                </dd>
                            </div>
                        ))}
                    </dl>
                    <div className="flex justify-end">
                        <Dialog.Close asChild>
                            <ShadcnButton variant="outline" size="sm">
                                {ui.message('Close')}
                            </ShadcnButton>
                        </Dialog.Close>
                    </div>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    )
}
