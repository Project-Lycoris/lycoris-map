import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '@/shared/api/ApiError'
import type { Language } from '@/shared/i18n'
import * as api from './api'
import type { ReviewItem } from './reviewModel'
import type { AdminRun } from './useAdminAccess'

export type QueueEntry = {
    id: string
    items: ReviewItem[]
    decision: 'approve' | 'reject'
    reason: string | undefined
    skipped: number
    skippedUnverified: number
    batch: boolean
    deadline: number
    status: 'pending' | 'sending' | 'failed' | 'done'
    error: string | undefined
    summary: QueueSummary | undefined
}

export type ScheduleInput = {
    items: ReviewItem[]
    decision: 'approve' | 'reject'
    reason?: string | undefined
    /** Out-of-date proposals that were skipped before submission. */
    skipped?: number | undefined
    /** Proposals skipped because baseline verification has not succeeded yet. */
    skippedUnverified?: number | undefined
    /** Keep the batch endpoint even when only one item remains. */
    batch?: boolean | undefined
}

export type QueueSummary = {
    ok: number
    failed: number
    failures: string[]
    skipped: number
    skippedUnverified?: number | undefined
}

const plural: Record<ReviewItem['kind'], 'markers' | 'edits' | 'images'> = {
    marker: 'markers',
    edit: 'edits',
    image: 'images',
}

export function moderationError(error: unknown): string {
    if (error instanceof ApiError && error.status === 409)
        return 'The item changed. Review the refreshed list.'
    if (!(error instanceof ApiError) || error.status === 0 || error.status >= 500)
        return 'The outcome could not be confirmed. Refresh and inspect the item before trying again.'
    return 'The request failed. Refresh and try again.'
}

function singlePath(entry: QueueEntry, language: Language): string {
    const item = entry.items[0]!
    return `${api.moderationPath(plural[item.kind], item.id, entry.decision, {
        versionChecked: item.kind === 'marker',
    })}?lang=${language}`
}

function singleBody(entry: QueueEntry): api.ModerationPayload | undefined {
    const item = entry.items[0]!
    const body: api.ModerationPayload = {}
    if (entry.reason?.trim()) body.reason = entry.reason.trim()
    if (item.kind === 'marker') body.expectedVersion = item.marker.version
    return Object.keys(body).length ? body : undefined
}

function batchBody(entry: QueueEntry, items: ReviewItem[]) {
    return {
        items: items.map((item) => ({
            kind: item.kind,
            id: item.id,
            decision: entry.decision,
            ...(entry.reason?.trim() ? { reason: entry.reason.trim() } : {}),
            ...(item.kind === 'marker' ? { expectedVersion: item.marker.version } : {}),
        })),
    }
}

/**
 * Conservative cap under the Fetch Standard's 65,536-byte cumulative in-flight
 * keepalive body budget, leaving headroom for concurrent requests.
 */
export const KEEPALIVE_BYTE_BUDGET = 60_000

const textEncoder = new TextEncoder()
let inFlightKeepaliveBytes = 0

function utf8Bytes(value: string): number {
    return textEncoder.encode(value).byteLength
}

function dispatchKeepaliveFetch(url: string, init: RequestInit, size: number) {
    inFlightKeepaliveBytes += size
    try {
        void Promise.resolve(fetch(url, init))
            .catch(() => undefined)
            .finally(() => {
                inFlightKeepaliveBytes = Math.max(0, inFlightKeepaliveBytes - size)
            })
    } catch {
        inFlightKeepaliveBytes = Math.max(0, inFlightKeepaliveBytes - size)
    }
}

function pendingKeepaliveBytes(requests: QueueEntry[]): number {
    let total = 0
    for (const entry of requests) {
        if (entry.items.length === 1 && !entry.batch) {
            const body = singleBody(entry)
            if (body) total += utf8Bytes(JSON.stringify(body))
        } else {
            for (let offset = 0; offset < entry.items.length; offset += 50) {
                const body = batchBody(entry, entry.items.slice(offset, offset + 50))
                total += utf8Bytes(JSON.stringify(body))
            }
        }
    }
    return total
}

/**
 * `request` cannot use `keepalive` (its deadline adapter aborts the body read),
 * so page-hide flushes go through a deliberately small fetch that keeps the
 * same-origin Origin header, cookies, JSON headers and contract paths.
 *
 * Respects both the 50-item API cap and Fetch's 64 KiB cumulative in-flight
 * keepalive byte budget (including earlier keepalive requests still in flight);
 * returns any entries/items that could not fit so the caller retains them
 * instead of silently dropping decisions.
 */
export function sendKeepalive(requests: QueueEntry[], language: Language): QueueEntry[] {
    let remainingBytes = Math.max(0, KEEPALIVE_BYTE_BUDGET - inFlightKeepaliveBytes)
    const unflushed: QueueEntry[] = []
    for (const entry of requests) {
        if (entry.items.length === 1 && !entry.batch) {
            const body = singleBody(entry)
            const serialized = body ? JSON.stringify(body) : ''
            const size = serialized ? utf8Bytes(serialized) : 0
            if (size > remainingBytes) {
                unflushed.push({ ...entry, status: 'pending' })
                continue
            }
            remainingBytes -= size
            dispatchKeepaliveFetch(
                singlePath(entry, language),
                {
                    method: 'POST',
                    credentials: 'include',
                    keepalive: true,
                    headers: {
                        Accept: 'application/json, text/plain, */*',
                        ...(serialized ? { 'Content-Type': 'application/json' } : {}),
                    },
                    ...(serialized ? { body: serialized } : {}),
                },
                size,
            )
        } else {
            // Pack items into chunks that satisfy both <= 50 items and the remaining
            // cumulative keepalive byte budget.
            let cursor = 0
            while (cursor < entry.items.length) {
                const firstChunk = entry.items.slice(cursor, cursor + 1)
                const firstBody = batchBody(entry, firstChunk)
                const firstJson = JSON.stringify(firstBody)
                const firstBytes = utf8Bytes(firstJson)
                if (firstBytes > remainingBytes) break

                let lo = 1
                let hi = Math.min(50, entry.items.length - cursor)
                let bestBody = firstBody
                let bestJson = firstJson
                let bestBytes = firstBytes
                while (lo < hi) {
                    const mid = Math.ceil((lo + hi) / 2)
                    const candidateBody = batchBody(entry, entry.items.slice(cursor, cursor + mid))
                    const candidateJson = JSON.stringify(candidateBody)
                    const candidateBytes = utf8Bytes(candidateJson)
                    if (candidateBytes <= remainingBytes) {
                        lo = mid
                        bestBody = candidateBody
                        bestJson = candidateJson
                        bestBytes = candidateBytes
                    } else {
                        hi = mid - 1
                    }
                }
                remainingBytes -= bestBytes
                cursor += lo
                dispatchKeepaliveFetch(
                    api.batchModerationPath(bestBody.items),
                    {
                        method: 'POST',
                        credentials: 'include',
                        keepalive: true,
                        headers: {
                            Accept: 'application/json, text/plain, */*',
                            'Content-Type': 'application/json',
                        },
                        body: bestJson,
                    },
                    bestBytes,
                )
            }
            if (cursor < entry.items.length) {
                unflushed.push({
                    ...entry,
                    status: 'pending',
                    items: entry.items.slice(cursor),
                })
            }
        }
    }
    return unflushed
}

export function useUndoQueue({
    run,
    isCurrent,
    language,
    onRestore,
    onCommit,
    onConflict,
}: {
    run: AdminRun
    /** Whether the account that made these decisions is still the signed-in account. */
    isCurrent: () => boolean
    language: Language
    onRestore: (items: ReviewItem[]) => void
    onCommit: (items: ReviewItem[]) => Promise<unknown> | void
    onConflict?: (items: ReviewItem[], shouldRefresh: boolean) => Promise<unknown> | void
}) {
    const [version, setVersion] = useState(0)
    const entries = useRef<QueueEntry[]>([])
    const timers = useRef(new Map<string, number>())
    const dispatchedCounts = useRef(new Map<string, number>())
    const counter = useRef(0)
    const runRef = useRef(run)
    const isCurrentRef = useRef(isCurrent)
    const languageRef = useRef(language)
    runRef.current = run
    isCurrentRef.current = isCurrent
    languageRef.current = language

    const bump = useCallback(() => setVersion((value) => value + 1), [])

    const drop = useCallback(
        (id: string) => {
            const timer = timers.current.get(id)
            if (timer !== undefined) window.clearTimeout(timer)
            timers.current.delete(id)
            entries.current = entries.current.filter((entry) => entry.id !== id)
            bump()
        },
        [bump],
    )

    const execute = useCallback(
        async (entry: QueueEntry) => {
            if (
                entry.status !== 'pending' ||
                !entries.current.includes(entry) ||
                !entry.items.length
            )
                return
            timers.current.delete(entry.id)
            entry.status = 'sending'
            bump()
            const fail = async (error: unknown) => {
                entry.status = 'failed'
                entry.error = moderationError(error)
                bump()
                if (error instanceof ApiError && error.status === 409 && onConflict) {
                    try {
                        await onConflict(entry.items, true)
                    } catch {
                        /* always restore even if the conflict refresh fails */
                    }
                }
                onRestore(entry.items)
            }
            if (entry.items.length === 1 && !entry.batch) {
                dispatchedCounts.current.set(entry.id, 0)
                let dispatchedItem: ReviewItem | null = null
                try {
                    await runRef.current(
                        (signal) => {
                            const currentItem = entry.items[0]
                            if (!currentItem) return Promise.resolve()
                            dispatchedItem = currentItem
                            dispatchedCounts.current.set(entry.id, 1)
                            return api.moderate(
                                plural[currentItem.kind],
                                currentItem.id,
                                entry.decision,
                                languageRef.current,
                                signal,
                                {
                                    reason: entry.reason,
                                    ...(currentItem.kind === 'marker'
                                        ? { expectedVersion: currentItem.marker.version }
                                        : {}),
                                },
                            )
                        },
                        undefined,
                    )
                    drop(entry.id)
                    if (dispatchedItem) void onCommit([dispatchedItem])
                } catch (error) {
                    if (entry.items.length) await fail(error)
                    else drop(entry.id)
                } finally {
                    dispatchedCounts.current.delete(entry.id)
                }
                return
            }
            try {
                const failures: string[] = []
                const okItems: ReviewItem[] = []
                const failedItems: ReviewItem[] = []
                const conflictItems: ReviewItem[] = []
                dispatchedCounts.current.set(entry.id, 0)
                try {
                    let offset = 0
                    while (offset < entry.items.length) {
                        let chunk: ReviewItem[] = []
                        let results: api.BatchResult[]
                        try {
                            const response = await runRef.current(
                                (signal) => {
                                    // Select the chunk and advance dispatchedCounts only after the
                                    // session lock is acquired and account ownership is verified,
                                    // so conflicts arriving while queued can still prune this chunk.
                                    chunk = entry.items.slice(offset, offset + 50)
                                    offset += chunk.length
                                    dispatchedCounts.current.set(entry.id, offset)
                                    if (!chunk.length) return Promise.resolve({ results: [] })
                                    return api.batchModerate(
                                        chunk.map((item) => ({
                                            kind: item.kind,
                                            id: item.id,
                                            decision: entry.decision,
                                            ...(entry.reason?.trim()
                                                ? { reason: entry.reason.trim() }
                                                : {}),
                                            ...(item.kind === 'marker'
                                                ? { expectedVersion: item.marker.version }
                                                : {}),
                                        })),
                                        signal,
                                    )
                                },
                                undefined,
                            )
                            results = response.results
                        } catch (error) {
                            if (!chunk.length) {
                                chunk = entry.items.slice(offset)
                                offset = entry.items.length
                                dispatchedCounts.current.set(entry.id, offset)
                            }
                            if (!chunk.length) break
                            if (error instanceof ApiError && error.status === 409)
                                conflictItems.push(...chunk)
                            failures.push(moderationError(error))
                            failedItems.push(...chunk)
                            continue
                        }
                        if (!chunk.length) break
                        const failedKeys = new Set<string>()
                        const conflictKeys = new Set<string>()
                        for (const result of results) {
                            if (result.ok)
                                okItems.push(
                                    ...chunk.filter(
                                        (item) => item.key === `${result.kind}-${result.id}`,
                                    ),
                                )
                            else {
                                if (result.status === 409)
                                    conflictKeys.add(`${result.kind}-${result.id}`)
                                failedKeys.add(`${result.kind}-${result.id}`)
                                failures.push(
                                    result.message ||
                                        moderationError(
                                            new ApiError(result.status ?? 0, result.message ?? ''),
                                        ),
                                )
                            }
                        }
                        conflictItems.push(...chunk.filter((item) => conflictKeys.has(item.key)))
                        failedItems.push(...chunk.filter((item) => failedKeys.has(item.key)))
                    }
                } finally {
                    dispatchedCounts.current.delete(entry.id)
                }
                entry.status = 'done'
                entry.summary = {
                    ok: okItems.length,
                    failed: failedItems.length,
                    failures,
                    skipped: entry.skipped,
                    skippedUnverified: entry.skippedUnverified,
                }
                bump()
                if (okItems.length) {
                    if (conflictItems.length && onConflict) {
                        try {
                            await onConflict(conflictItems, false)
                        } catch {
                            /* continue committing and restoring */
                        }
                    }
                    try {
                        await onCommit(okItems)
                    } catch {
                        /* always restore failed items even if refresh fails */
                    }
                    if (failedItems.length) onRestore(failedItems)
                } else if (conflictItems.length && onConflict) {
                    try {
                        await onConflict(conflictItems, true)
                    } catch {
                        /* always restore failed items even if conflict refresh fails */
                    }
                    if (failedItems.length) onRestore(failedItems)
                } else if (failedItems.length) {
                    onRestore(failedItems)
                }
            } catch (error) {
                entry.status = 'failed'
                entry.error = moderationError(error)
                bump()
                if (error instanceof ApiError && error.status === 409 && onConflict) {
                    try {
                        await onConflict(entry.items, true)
                    } catch {
                        /* always restore even if conflict refresh fails */
                    }
                }
                onRestore(entry.items)
            }
        },
        [bump, drop, onCommit, onConflict, onRestore],
    )
    const executeRef = useRef(execute)
    executeRef.current = execute

    const schedule = useCallback(
        (input: ScheduleInput) => {
            const entry: QueueEntry = {
                id: `op-${++counter.current}`,
                items: input.items,
                decision: input.decision,
                reason: input.reason,
                skipped: input.skipped ?? 0,
                skippedUnverified: input.skippedUnverified ?? 0,
                batch: input.batch ?? false,
                deadline: Date.now() + 5000,
                status: 'pending',
                error: undefined,
                summary: undefined,
            }
            entries.current = [...entries.current, entry]
            bump()
            timers.current.set(
                entry.id,
                window.setTimeout(() => void execute(entry), 5000),
            )
            return entry.id
        },
        [bump, execute],
    )

    const undo = useCallback(
        (id: string) => {
            const entry = entries.current.find((value) => value.id === id)
            if (!entry || entry.status !== 'pending') return false
            drop(id)
            onRestore(entry.items)
            return true
        },
        [drop, onRestore],
    )

    const undoLatest = useCallback(() => {
        const entry = [...entries.current].reverse().find((value) => value.status === 'pending')
        return entry ? undo(entry.id) : false
    }, [undo])

    /**
     * Sends decisions still inside their undo window. Decisions belong to the account
     * that made them: after sign-out or an account switch they are discarded, never sent
     * with the next account's Cookie. Leaving the document needs `keepalive`; in-app
     * navigation keeps the page alive, so it uses the owner-checked private request path,
     * where a concurrent sign-out aborts instead of racing it.
     */
    const flush = useCallback(
        (leavingPage = true) => {
            const pending = entries.current.filter((entry) => entry.status === 'pending')
            const sendingSlices: { entry: QueueEntry; dispatched: number; slice: QueueEntry }[] = []
            if (leavingPage) {
                for (const entry of entries.current) {
                    if (entry.status !== 'sending') continue
                    const dispatched = dispatchedCounts.current.get(entry.id)
                    if (dispatched !== undefined && dispatched < entry.items.length) {
                        sendingSlices.push({
                            entry,
                            dispatched,
                            slice: { ...entry, items: entry.items.slice(dispatched) },
                        })
                    }
                }
            }
            if (!pending.length && !sendingSlices.length) return
            for (const entry of pending) {
                const timer = timers.current.get(entry.id)
                if (timer !== undefined) window.clearTimeout(timer)
                timers.current.delete(entry.id)
            }
            if (!isCurrentRef.current()) {
                const pendingSet = new Set(pending)
                entries.current = entries.current.filter((entry) => !pendingSet.has(entry))
                for (const { entry, dispatched } of sendingSlices) {
                    entry.items = entry.items.slice(0, dispatched)
                }
                bump()
                return
            }
            if (!leavingPage) {
                for (const entry of pending) void executeRef.current(entry)
                return
            }
            const toFlush = [...pending, ...sendingSlices.map((item) => item.slice)]
            const unflushed = sendKeepalive(toFlush, languageRef.current)
            const unflushedById = new Map(unflushed.map((entry) => [entry.id, entry]))
            const sendingById = new Map(sendingSlices.map((item) => [item.entry.id, item]))
            for (const { entry, dispatched } of sendingSlices) {
                const remaining = unflushedById.get(entry.id)
                entry.items = remaining
                    ? [...entry.items.slice(0, dispatched), ...remaining.items]
                    : entry.items.slice(0, dispatched)
            }
            const retainedPending = unflushed.filter((entry) => !sendingById.has(entry.id))
            const pendingSet = new Set(pending)
            entries.current = [
                ...entries.current.filter((entry) => !pendingSet.has(entry)),
                ...retainedPending,
            ]
            for (const entry of retainedPending) {
                const delay = Math.max(0, entry.deadline - Date.now())
                timers.current.set(
                    entry.id,
                    window.setTimeout(() => void executeRef.current(entry), delay),
                )
            }
            bump()
        },
        // Stable on purpose: the cleanup below must run only on unmount, not whenever
        // a callback identity changes inside the undo window.
        [bump],
    )

    useEffect(() => {
        const hide = () => flush(true)
        const beforeUnload = (event: BeforeUnloadEvent) => {
            if (!isCurrentRef.current()) return
            const unsent: QueueEntry[] = []
            for (const entry of entries.current) {
                if (entry.status === 'pending') {
                    unsent.push(entry)
                } else if (entry.status === 'sending') {
                    const dispatched = dispatchedCounts.current.get(entry.id)
                    if (dispatched !== undefined && dispatched < entry.items.length) {
                        unsent.push({ ...entry, items: entry.items.slice(dispatched) })
                    }
                }
            }
            if (
                unsent.length &&
                inFlightKeepaliveBytes + pendingKeepaliveBytes(unsent) > KEEPALIVE_BYTE_BUDGET
            ) {
                event.preventDefault()
                event.returnValue = ''
            }
        }
        window.addEventListener('pagehide', hide)
        window.addEventListener('beforeunload', beforeUnload)
        return () => {
            window.removeEventListener('pagehide', hide)
            window.removeEventListener('beforeunload', beforeUnload)
            flush(false)
        }
    }, [flush])

    const report = useCallback(
        (summary: QueueSummary) => {
            entries.current = [
                ...entries.current,
                {
                    id: `op-${++counter.current}`,
                    items: [],
                    decision: 'reject',
                    reason: undefined,
                    skipped: summary.skipped,
                    skippedUnverified: summary.skippedUnverified ?? 0,
                    batch: false,
                    deadline: Date.now(),
                    status: 'done',
                    error: undefined,
                    summary,
                },
            ]
            bump()
        },
        [bump],
    )

    const cancelConflicted = useCallback(
        (predicate: (item: ReviewItem, decision: 'approve' | 'reject') => boolean) => {
            const restored: ReviewItem[] = []
            let changed = false
            const nextEntries: QueueEntry[] = []
            for (const entry of entries.current) {
                if (entry.status === 'sending') {
                    const dispatched = dispatchedCounts.current.get(entry.id)
                    if (dispatched !== undefined && dispatched < entry.items.length) {
                        const alreadySent = entry.items.slice(0, dispatched)
                        const keptUnsent: ReviewItem[] = []
                        let prunedCount = 0
                        for (const item of entry.items.slice(dispatched)) {
                            if (predicate(item, entry.decision)) {
                                restored.push(item)
                                prunedCount += 1
                            } else {
                                keptUnsent.push(item)
                            }
                        }
                        if (prunedCount > 0) {
                            entry.items = [...alreadySent, ...keptUnsent]
                            entry.skippedUnverified += prunedCount
                            changed = true
                        }
                    }
                    nextEntries.push(entry)
                    continue
                }
                if (entry.status !== 'pending') {
                    nextEntries.push(entry)
                    continue
                }
                const kept: ReviewItem[] = []
                for (const item of entry.items) {
                    if (predicate(item, entry.decision)) {
                        restored.push(item)
                        changed = true
                    } else {
                        kept.push(item)
                    }
                }
                if (kept.length === 0) {
                    const timer = timers.current.get(entry.id)
                    if (timer !== undefined) window.clearTimeout(timer)
                    timers.current.delete(entry.id)
                    entry.items = []
                    changed = true
                } else {
                    if (kept.length !== entry.items.length) {
                        entry.skippedUnverified += entry.items.length - kept.length
                        entry.items = kept
                    }
                    nextEntries.push(entry)
                }
            }
            if (changed) {
                entries.current = nextEntries
                bump()
            }
            if (restored.length) onRestore(restored)
        },
        [bump, onRestore],
    )

    return {
        entries: entries.current,
        version,
        schedule,
        report,
        undo,
        undoLatest,
        cancelConflicted,
        dismiss: drop,
        flush,
    }
}
