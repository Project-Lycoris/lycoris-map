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

function singlePath(entry: QueueEntry, language: Language, forceV2 = false): string {
    const item = entry.items[0]!
    return `${api.moderationPath(plural[item.kind], item.id, entry.decision, {
        versionChecked: item.kind === 'marker',
        forceV2,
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

/**
 * Maximum time a surviving page waits for a keepalive response and body stream
 * before aborting, releasing the shared byte budget, and reporting an unconfirmed
 * outcome. When a tab actually unloads, JS timers stop firing and the browser
 * completes the keepalive request natively.
 */
export const KEEPALIVE_RESPONSE_TIMEOUT_MS = 15_000

const textEncoder = new TextEncoder()
let inFlightKeepaliveBytes = 0
const activeUnsentReporters = new Set<() => number>()

function handleDocumentBeforeUnload(event: BeforeUnloadEvent) {
    let totalUnsentBytes = 0
    for (const report of activeUnsentReporters) {
        totalUnsentBytes += report()
    }
    if (
        totalUnsentBytes > 0 &&
        inFlightKeepaliveBytes + totalUnsentBytes > KEEPALIVE_BYTE_BUDGET
    ) {
        event.preventDefault()
        event.returnValue = ''
    }
}

function registerUnsentReporter(report: () => number): () => void {
    if (activeUnsentReporters.size === 0) {
        window.addEventListener('beforeunload', handleDocumentBeforeUnload)
    }
    activeUnsentReporters.add(report)
    let active = true
    return () => {
        if (!active) return
        active = false
        activeUnsentReporters.delete(report)
        if (activeUnsentReporters.size === 0) {
            window.removeEventListener('beforeunload', handleDocumentBeforeUnload)
        }
    }
}

function utf8Bytes(value: string): number {
    return textEncoder.encode(value).byteLength
}

type KeepaliveChunkOutcome = {
    okItems: ReviewItem[]
    failedItems: ReviewItem[]
    conflictItems: ReviewItem[]
    failures: string[]
}

type KeepaliveDispatch = {
    entry: QueueEntry
    items: ReviewItem[]
    outcome: Promise<KeepaliveChunkOutcome>
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
        signal.addEventListener('abort', onAbort, { once: true })
        promise.then(
            (value) => {
                signal.removeEventListener('abort', onAbort)
                resolve(value)
            },
            (error) => {
                signal.removeEventListener('abort', onAbort)
                reject(error)
            },
        )
    })
}

async function readBodyToCompletion(
    response: Response,
    signal: AbortSignal,
): Promise<{ ok: true; text: string } | { ok: false }> {
    try {
        const text = await raceAbort(Promise.resolve(response.text()), signal)
        return { ok: true, text }
    } catch {
        try {
            void response.body?.cancel?.().catch(() => undefined)
        } catch {
            /* ignore stream cancel failure */
        }
        return { ok: false }
    }
}

/**
 * Dispatches a keepalive fetch and holds `inFlightKeepaliveBytes` through response
 * body completion (matching Fetch Standard `#fetch-finale`), never releasing on
 * headers alone. Bounds surviving-page waits with `KEEPALIVE_RESPONSE_TIMEOUT_MS`
 * so a stalled response cannot lock the shared byte budget indefinitely.
 */
type KeepaliveFetchResult = {
    response?: Response | undefined
    bodyText?: string | undefined
    bodyComplete: boolean
    error?: unknown
}

function dispatchKeepaliveFetch(
    url: string,
    init: RequestInit,
    size: number,
): Promise<KeepaliveFetchResult> {
    inFlightKeepaliveBytes += size
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), KEEPALIVE_RESPONSE_TIMEOUT_MS)
    return (async (): Promise<KeepaliveFetchResult> => {
        try {
            const response = await raceAbort(
                Promise.resolve(fetch(url, { ...init, signal: controller.signal })),
                controller.signal,
            )
            if (!response) return { bodyComplete: false }
            const body = await readBodyToCompletion(response, controller.signal)
            return body.ok
                ? { response, bodyText: body.text, bodyComplete: true }
                : { response, bodyComplete: false }
        } catch (error) {
            return { bodyComplete: false, error }
        } finally {
            window.clearTimeout(timer)
            inFlightKeepaliveBytes = Math.max(0, inFlightKeepaliveBytes - size)
        }
    })()
}

function interpretSingleKeepalive(
    items: ReviewItem[],
    result: KeepaliveFetchResult,
): KeepaliveChunkOutcome {
    // Single-item moderation endpoints never embed failures inside a 2xx response,
    // so 2xx headers confirm the mutation even if the response body stalls on a surviving page.
    if (result.response?.ok) {
        return { okItems: items, failedItems: [], conflictItems: [], failures: [] }
    }
    if (!result.bodyComplete) {
        return {
            okItems: [],
            failedItems: items,
            conflictItems: [],
            failures: [
                'The outcome could not be confirmed. Refresh and inspect the item before trying again.',
            ],
        }
    }
    const apiError = result.response
        ? new ApiError(result.response.status, result.bodyText || `HTTP ${result.response.status}`)
        : result.error
    return {
        okItems: [],
        failedItems: items,
        conflictItems: result.response?.status === 409 ? items : [],
        failures: [moderationError(apiError)],
    }
}

function unconfirmedBatchOutcome(chunk: ReviewItem[]): KeepaliveChunkOutcome {
    return {
        okItems: [],
        failedItems: chunk,
        conflictItems: [],
        failures: [
            'The outcome could not be confirmed. Refresh and inspect the item before trying again.',
        ],
    }
}

function interpretBatchKeepalive(
    chunk: ReviewItem[],
    result: KeepaliveFetchResult,
): KeepaliveChunkOutcome {
    if (!result.bodyComplete) return unconfirmedBatchOutcome(chunk)
    if (!result.response?.ok) {
        const apiError = result.response
            ? new ApiError(
                  result.response.status,
                  result.bodyText || `HTTP ${result.response.status}`,
              )
            : result.error
        return {
            okItems: [],
            failedItems: chunk,
            conflictItems: result.response?.status === 409 ? chunk : [],
            failures: [moderationError(apiError)],
        }
    }
    // Batch moderation always returns HTTP 200 with per-item outcomes in JSON `{ results: [...] }`.
    // If the body stream failed, timed out, was empty, or did not match the schema, never fabricate success.
    const text = result.bodyText?.trim()
    if (!text) return unconfirmedBatchOutcome(chunk)
    try {
        const parsed = api.batchResultSchema.safeParse(JSON.parse(text))
        if (!parsed.success) return unconfirmedBatchOutcome(chunk)
        const chunkKeys = new Set(chunk.map((item) => item.key))
        const okKeys = new Set<string>()
        const seenKeys = new Set<string>()
        const failedKeys = new Set<string>()
        const conflictKeys = new Set<string>()
        const failures: string[] = []
        for (const itemResult of parsed.data.results) {
            const key = `${itemResult.kind}-${itemResult.id}`
            if (!chunkKeys.has(key)) continue
            seenKeys.add(key)
            if (itemResult.ok) {
                okKeys.add(key)
            } else {
                if (itemResult.status === 409) conflictKeys.add(key)
                if (!failedKeys.has(key)) {
                    failedKeys.add(key)
                    failures.push(
                        itemResult.message ||
                            moderationError(
                                new ApiError(itemResult.status ?? 0, itemResult.message ?? ''),
                            ),
                    )
                }
            }
        }
        const okItems = chunk.filter((item) => okKeys.has(item.key) && !failedKeys.has(item.key))
        const missingItems = chunk.filter((item) => !seenKeys.has(item.key))
        if (missingItems.length) {
            failures.push(
                'The outcome could not be confirmed. Refresh and inspect the item before trying again.',
            )
        }
        return {
            okItems,
            failedItems: [...chunk.filter((item) => failedKeys.has(item.key)), ...missingItems],
            conflictItems: chunk.filter((item) => conflictKeys.has(item.key)),
            failures,
        }
    } catch {
        return unconfirmedBatchOutcome(chunk)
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

function dispatchKeepalive(
    requests: QueueEntry[],
    language: Language,
    actorPublicId?: string,
): { unflushed: QueueEntry[]; dispatches: KeepaliveDispatch[] } {
    let remainingBytes = Math.max(0, KEEPALIVE_BYTE_BUDGET - inFlightKeepaliveBytes)
    const unflushed: QueueEntry[] = []
    const dispatches: KeepaliveDispatch[] = []
    const forceV2 = !!actorPublicId
    const actorHeaders = actorPublicId ? { 'X-Lycoris-Actor': actorPublicId } : {}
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
            const sentItems = [...entry.items]
            const outcome = dispatchKeepaliveFetch(
                singlePath(entry, language, forceV2),
                {
                    method: 'POST',
                    credentials: 'include',
                    keepalive: true,
                    headers: {
                        Accept: 'application/json, text/plain, */*',
                        ...actorHeaders,
                        ...(serialized ? { 'Content-Type': 'application/json' } : {}),
                    },
                    ...(serialized ? { body: serialized } : {}),
                },
                size,
            ).then((result) => interpretSingleKeepalive(sentItems, result))
            dispatches.push({ entry, items: sentItems, outcome })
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
                const sentChunk = entry.items.slice(cursor, cursor + lo)
                remainingBytes -= bestBytes
                cursor += lo
                const outcome = dispatchKeepaliveFetch(
                    api.batchModerationPath(bestBody.items, { forceV2 }),
                    {
                        method: 'POST',
                        credentials: 'include',
                        keepalive: true,
                        headers: {
                            Accept: 'application/json, text/plain, */*',
                            ...actorHeaders,
                            'Content-Type': 'application/json',
                        },
                        body: bestJson,
                    },
                    bestBytes,
                ).then((result) => interpretBatchKeepalive(sentChunk, result))
                dispatches.push({ entry, items: sentChunk, outcome })
            }
            if (cursor < entry.items.length) {
                unflushed.push({
                    ...entry,
                    batch: entry.batch || cursor > 0,
                    status: 'pending',
                    items: entry.items.slice(cursor),
                })
            }
        }
    }
    return { unflushed, dispatches }
}

/**
 * `request` cannot use `keepalive` (its deadline adapter aborts the body read),
 * so page-hide flushes go through a deliberately small fetch that keeps the
 * same-origin Origin header, cookies, JSON headers and contract paths.
 *
 * Respects both the 50-item API cap and Fetch's 64 KiB cumulative in-flight
 * keepalive byte budget (including earlier keepalive requests whose bodies are
 * still completing); returns any entries/items that could not fit so the caller
 * retains them instead of silently dropping decisions.
 */
export function sendKeepalive(
    requests: QueueEntry[],
    language: Language,
    actorPublicId?: string,
): QueueEntry[] {
    return dispatchKeepalive(requests, language, actorPublicId).unflushed
}

export function useUndoQueue({
    run,
    isCurrent,
    language,
    actorPublicId,
    onRestore,
    onCommit,
    onConflict,
}: {
    run: AdminRun
    /** Whether the account that made these decisions is still the signed-in account. */
    isCurrent: () => boolean
    language: Language
    /** Originating administrator publicId sent via X-Lycoris-Actor on keepalive flushes. */
    actorPublicId?: string | undefined
    onRestore: (items: ReviewItem[], options?: { select?: boolean }) => void
    onCommit: (items: ReviewItem[]) => Promise<unknown> | void
    onConflict?: (items: ReviewItem[], shouldRefresh: boolean) => Promise<unknown> | void
}) {
    const [version, setVersion] = useState(0)
    const mountedRef = useRef(true)
    const entries = useRef<QueueEntry[]>([])
    const timers = useRef(new Map<string, number>())
    const dispatchedCounts = useRef(new Map<string, number>())
    const inFlightNormal = useRef(new Set<string>())
    const completedNormalOutcomes = useRef(new Map<string, KeepaliveChunkOutcome[]>())
    const keepaliveOutcomes = useRef(new Map<string, Promise<KeepaliveChunkOutcome>[]>())
    const reconciledByKeepalive = useRef(new Set<string>())
    const detachListenersRef = useRef<(() => void) | null>(null)
    const counter = useRef(0)
    const runRef = useRef(run)
    const isCurrentRef = useRef(isCurrent)
    const languageRef = useRef(language)
    const actorPublicIdRef = useRef(actorPublicId)
    const onRestoreRef = useRef(onRestore)
    const onCommitRef = useRef(onCommit)
    const onConflictRef = useRef(onConflict)
    runRef.current = run
    isCurrentRef.current = isCurrent
    languageRef.current = language
    actorPublicIdRef.current = actorPublicId
    onRestoreRef.current = onRestore
    onCommitRef.current = onCommit
    onConflictRef.current = onConflict

    const bump = useCallback(() => {
        if (mountedRef.current) setVersion((value) => value + 1)
    }, [])

    const hasUnsentWork = useCallback(() => {
        for (const entry of entries.current) {
            if (entry.status === 'pending') return true
            if (entry.status === 'sending') {
                const dispatched = dispatchedCounts.current.get(entry.id)
                if (dispatched !== undefined && dispatched < entry.items.length) return true
            }
        }
        return false
    }, [])

    const maybeDetachListeners = useCallback(() => {
        if (!mountedRef.current && !hasUnsentWork()) {
            detachListenersRef.current?.()
            detachListenersRef.current = null
        }
    }, [hasUnsentWork])

    const applyOutcomeCallbacks = useCallback(
        async (outcome: KeepaliveChunkOutcome) => {
            const conflictKeys = new Set(outcome.conflictItems.map((item) => item.key))
            const nonConflictFailed = outcome.failedItems.filter(
                (item) => !conflictKeys.has(item.key),
            )
            const conflictFailed = outcome.failedItems.filter((item) => conflictKeys.has(item.key))
            // Restore ordinary (non-conflict) failures immediately so they never stay hidden
            // behind an unrelated refresh or session lock; keep waiting for refresh only on conflicts.
            if (nonConflictFailed.length) onRestoreRef.current(nonConflictFailed)
            if (outcome.okItems.length) {
                if (outcome.conflictItems.length && onConflictRef.current) {
                    try {
                        await onConflictRef.current(outcome.conflictItems, false)
                    } catch {
                        /* continue committing and restoring */
                    }
                }
                try {
                    await onCommitRef.current(outcome.okItems)
                } catch {
                    /* always restore conflicted items even if refresh fails */
                }
                if (conflictFailed.length) onRestoreRef.current(conflictFailed)
            } else if (outcome.conflictItems.length && onConflictRef.current) {
                try {
                    await onConflictRef.current(outcome.conflictItems, true)
                } catch {
                    /* always restore conflicted items even if conflict refresh fails */
                }
                if (conflictFailed.length) onRestoreRef.current(conflictFailed)
            } else if (conflictFailed.length) {
                onRestoreRef.current(conflictFailed)
            }
        },
        [],
    )

    const reconcileKeepaliveOnly = useCallback(
        (meta: QueueEntry, promises: Promise<KeepaliveChunkOutcome>[]) => {
            if (!promises.length) return
            void Promise.all(promises).then(async (settled) => {
                const merged: KeepaliveChunkOutcome = {
                    okItems: [],
                    failedItems: [],
                    conflictItems: [],
                    failures: [],
                }
                for (const part of settled) {
                    merged.okItems.push(...part.okItems)
                    merged.failedItems.push(...part.failedItems)
                    merged.conflictItems.push(...part.conflictItems)
                    merged.failures.push(...part.failures)
                }
                if (mountedRef.current && isCurrentRef.current()) {
                    if (
                        meta.batch ||
                        merged.okItems.length + merged.failedItems.length > 1 ||
                        meta.skipped > 0 ||
                        meta.skippedUnverified > 0
                    ) {
                        entries.current = [
                            ...entries.current.filter((item) => item.id !== meta.id),
                            {
                                ...meta,
                                items: [...merged.okItems, ...merged.failedItems],
                                status: 'done',
                                error: undefined,
                                summary: {
                                    ok: merged.okItems.length,
                                    failed: merged.failedItems.length,
                                    failures: merged.failures,
                                    skipped: meta.skipped,
                                    skippedUnverified: meta.skippedUnverified,
                                },
                            },
                        ]
                        bump()
                    } else if (merged.failedItems.length) {
                        entries.current = [
                            ...entries.current.filter((item) => item.id !== meta.id),
                            {
                                ...meta,
                                items: merged.failedItems,
                                status: 'failed',
                                error:
                                    merged.failures[0] ?? 'The request failed. Refresh and try again.',
                                summary: undefined,
                            },
                        ]
                        bump()
                    } else {
                        entries.current = entries.current.filter((item) => item.id !== meta.id)
                        bump()
                    }
                }
                await applyOutcomeCallbacks(merged)
            })
        },
        [applyOutcomeCallbacks, bump],
    )

    const drop = useCallback(
        (id: string) => {
            const timer = timers.current.get(id)
            if (timer !== undefined) window.clearTimeout(timer)
            timers.current.delete(id)
            entries.current = entries.current.filter((entry) => entry.id !== id)
            bump()
            maybeDetachListeners()
        },
        [bump, maybeDetachListeners],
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
                maybeDetachListeners()
                if (error instanceof ApiError && error.status === 409 && onConflictRef.current) {
                    try {
                        await onConflictRef.current(entry.items, true)
                    } catch {
                        /* always restore even if the conflict refresh fails */
                    }
                }
                onRestoreRef.current(entry.items)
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
                            maybeDetachListeners()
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
                    const alreadyReconciled = reconciledByKeepalive.current.delete(entry.id)
                    if (!alreadyReconciled) {
                        drop(entry.id)
                        const priorKeepalive = keepaliveOutcomes.current.get(entry.id)
                        if (priorKeepalive?.length) {
                            keepaliveOutcomes.current.delete(entry.id)
                            reconcileKeepaliveOnly(entry, priorKeepalive)
                        } else if (dispatchedItem) {
                            void onCommitRef.current([dispatchedItem])
                        }
                    }
                } catch (error) {
                    const alreadyReconciled = reconciledByKeepalive.current.delete(entry.id)
                    if (!alreadyReconciled) {
                        const priorKeepalive = keepaliveOutcomes.current.get(entry.id)
                        if (priorKeepalive?.length) {
                            keepaliveOutcomes.current.delete(entry.id)
                            reconcileKeepaliveOnly(entry, priorKeepalive)
                        }
                        if (entry.items.length) await fail(error)
                        else drop(entry.id)
                    }
                } finally {
                    inFlightNormal.current.delete(entry.id)
                    dispatchedCounts.current.delete(entry.id)
                    maybeDetachListeners()
                }
                return
            }
            try {
                const recordNormalOutcome = (part: KeepaliveChunkOutcome) => {
                    const list = completedNormalOutcomes.current.get(entry.id) ?? []
                    list.push(part)
                    completedNormalOutcomes.current.set(entry.id, list)
                }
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
                                    maybeDetachListeners()
                                    if (!chunk.length) return Promise.resolve({ results: [] })
                                    inFlightNormal.current.add(entry.id)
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
                                maybeDetachListeners()
                            }
                            if (!chunk.length) {
                                inFlightNormal.current.delete(entry.id)
                                break
                            }
                            recordNormalOutcome({
                                okItems: [],
                                failedItems: chunk,
                                conflictItems:
                                    error instanceof ApiError && error.status === 409 ? chunk : [],
                                failures: [moderationError(error)],
                            })
                            inFlightNormal.current.delete(entry.id)
                            continue
                        }
                        if (!chunk.length) {
                            inFlightNormal.current.delete(entry.id)
                            break
                        }
                        const chunkKeys = new Set(chunk.map((item) => item.key))
                        const okKeys = new Set<string>()
                        const seenKeys = new Set<string>()
                        const failedKeys = new Set<string>()
                        const conflictKeys = new Set<string>()
                        const chunkFailures: string[] = []
                        for (const result of results) {
                            const key = `${result.kind}-${result.id}`
                            if (!chunkKeys.has(key)) continue
                            seenKeys.add(key)
                            if (result.ok) okKeys.add(key)
                            else {
                                if (result.status === 409) conflictKeys.add(key)
                                if (!failedKeys.has(key)) {
                                    failedKeys.add(key)
                                    chunkFailures.push(
                                        result.message ||
                                            moderationError(
                                                new ApiError(
                                                    result.status ?? 0,
                                                    result.message ?? '',
                                                ),
                                            ),
                                    )
                                }
                            }
                        }
                        const missingItems = chunk.filter((item) => !seenKeys.has(item.key))
                        if (missingItems.length) {
                            chunkFailures.push(
                                'The outcome could not be confirmed. Refresh and inspect the item before trying again.',
                            )
                        }
                        recordNormalOutcome({
                            okItems: chunk.filter(
                                (item) => okKeys.has(item.key) && !failedKeys.has(item.key),
                            ),
                            failedItems: [
                                ...chunk.filter((item) => failedKeys.has(item.key)),
                                ...missingItems,
                            ],
                            conflictItems: chunk.filter((item) => conflictKeys.has(item.key)),
                            failures: chunkFailures,
                        })
                        // Clear inFlightNormal strictly AFTER recording the chunk's outcome so
                        // cancelConflicted / flush running in a microtask cannot observe a gap.
                        inFlightNormal.current.delete(entry.id)
                    }
                } finally {
                    inFlightNormal.current.delete(entry.id)
                    dispatchedCounts.current.delete(entry.id)
                    maybeDetachListeners()
                }
                if (reconciledByKeepalive.current.delete(entry.id)) {
                    completedNormalOutcomes.current.delete(entry.id)
                    return
                }
                const normalParts = completedNormalOutcomes.current.get(entry.id) ?? []
                completedNormalOutcomes.current.delete(entry.id)
                const priorKeepalive = keepaliveOutcomes.current.get(entry.id) ?? []
                keepaliveOutcomes.current.delete(entry.id)
                if (!normalParts.length && !priorKeepalive.length && !isCurrentRef.current()) {
                    return
                }
                const okItems: ReviewItem[] = []
                const failedItems: ReviewItem[] = []
                const conflictItems: ReviewItem[] = []
                const failures: string[] = []
                for (const part of normalParts) {
                    okItems.push(...part.okItems)
                    failedItems.push(...part.failedItems)
                    conflictItems.push(...part.conflictItems)
                    failures.push(...part.failures)
                }
                if (priorKeepalive.length) {
                    const settled = await Promise.all(priorKeepalive)
                    for (const part of settled) {
                        okItems.push(...part.okItems)
                        failedItems.push(...part.failedItems)
                        conflictItems.push(...part.conflictItems)
                        failures.push(...part.failures)
                    }
                }
                if (mountedRef.current && isCurrentRef.current()) {
                    entry.status = 'done'
                    entry.summary = {
                        ok: okItems.length,
                        failed: failedItems.length,
                        failures,
                        skipped: entry.skipped,
                        skippedUnverified: entry.skippedUnverified,
                    }
                    bump()
                }
                await applyOutcomeCallbacks({ okItems, failedItems, conflictItems, failures })
            } catch (error) {
                entry.status = 'failed'
                entry.error = moderationError(error)
                bump()
                if (error instanceof ApiError && error.status === 409 && onConflictRef.current) {
                    try {
                        await onConflictRef.current(entry.items, true)
                    } catch {
                        /* always restore even if conflict refresh fails */
                    }
                }
                onRestoreRef.current(entry.items)
            }
        },
        [applyOutcomeCallbacks, bump, drop, maybeDetachListeners, reconcileKeepaliveOnly],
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
            const priorKeepalive = keepaliveOutcomes.current.get(id)
            if (priorKeepalive?.length) {
                keepaliveOutcomes.current.delete(id)
                reconcileKeepaliveOnly(entry, priorKeepalive)
            }
            onRestoreRef.current(entry.items, { select: true })
            return true
        },
        [drop, reconcileKeepaliveOnly],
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
            if (leavingPage || !isCurrentRef.current()) {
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
            const hasUnreconciledOutcomes =
                !isCurrentRef.current() &&
                (completedNormalOutcomes.current.size > 0 || keepaliveOutcomes.current.size > 0)
            if (!pending.length && !sendingSlices.length && !hasUnreconciledOutcomes) return
            for (const entry of pending) {
                const timer = timers.current.get(entry.id)
                if (timer !== undefined) window.clearTimeout(timer)
                timers.current.delete(entry.id)
            }
            if (!isCurrentRef.current()) {
                const pendingSet = new Set(pending)
                const sendingEntries = entries.current.filter((entry) => entry.status === 'sending')
                entries.current = entries.current.filter((entry) => !pendingSet.has(entry))
                for (const { entry, dispatched } of sendingSlices) {
                    entry.items = entry.items.slice(0, dispatched)
                }
                for (const entry of [...pending, ...sendingEntries]) {
                    const normalParts = completedNormalOutcomes.current.get(entry.id) ?? []
                    completedNormalOutcomes.current.delete(entry.id)
                    const keepaliveParts = keepaliveOutcomes.current.get(entry.id) ?? []
                    keepaliveOutcomes.current.delete(entry.id)
                    if (normalParts.length || keepaliveParts.length) {
                        if (entry.status === 'sending' && !inFlightNormal.current.has(entry.id)) {
                            reconciledByKeepalive.current.add(entry.id)
                        }
                        reconcileKeepaliveOnly(entry, [
                            ...normalParts.map((part) => Promise.resolve(part)),
                            ...keepaliveParts,
                        ])
                    }
                }
                bump()
                maybeDetachListeners()
                return
            }
            if (!leavingPage) {
                for (const entry of pending) void executeRef.current(entry)
                return
            }
            const toFlush = [...pending, ...sendingSlices.map((item) => item.slice)]
            const { unflushed, dispatches } = dispatchKeepalive(
                toFlush,
                languageRef.current,
                actorPublicIdRef.current,
            )
            for (const dispatch of dispatches) {
                const list = keepaliveOutcomes.current.get(dispatch.entry.id) ?? []
                list.push(dispatch.outcome)
                keepaliveOutcomes.current.set(dispatch.entry.id, list)
            }
            const unflushedById = new Map(unflushed.map((entry) => [entry.id, entry]))
            const sendingById = new Map(sendingSlices.map((item) => [item.entry.id, item]))
            for (const { entry, dispatched } of sendingSlices) {
                const remaining = unflushedById.get(entry.id)
                entry.items = remaining
                    ? [...entry.items.slice(0, dispatched), ...remaining.items]
                    : entry.items.slice(0, dispatched)
                // If keepalive drained every remaining item of a lock-waiting sending entry
                // and no normal chunk is currently in flight, reconcile immediately instead
                // of blocking behind the unrelated session lock.
                if (!remaining && !inFlightNormal.current.has(entry.id)) {
                    const normalParts = completedNormalOutcomes.current.get(entry.id) ?? []
                    const outcomes = keepaliveOutcomes.current.get(entry.id) ?? []
                    if (normalParts.length || outcomes.length) {
                        completedNormalOutcomes.current.delete(entry.id)
                        keepaliveOutcomes.current.delete(entry.id)
                        reconciledByKeepalive.current.add(entry.id)
                        reconcileKeepaliveOnly(entry, [
                            ...normalParts.map((part) => Promise.resolve(part)),
                            ...outcomes,
                        ])
                    }
                }
            }
            const retainedPending = unflushed.filter((entry) => !sendingById.has(entry.id))
            const retainedPendingIds = new Set(retainedPending.map((entry) => entry.id))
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
            for (const entry of pending) {
                if (retainedPendingIds.has(entry.id)) continue
                const outcomes = keepaliveOutcomes.current.get(entry.id)
                if (outcomes?.length) {
                    keepaliveOutcomes.current.delete(entry.id)
                    reconcileKeepaliveOnly(entry, outcomes)
                }
            }
            bump()
            maybeDetachListeners()
        },
        // Stable on purpose: the cleanup below must run only on unmount, not whenever
        // a callback identity changes inside the undo window.
        [bump, maybeDetachListeners, reconcileKeepaliveOnly],
    )

    useEffect(() => {
        mountedRef.current = true
        const hide = () => flush(true)
        const handleVisibilityChange = () => {
            if (document.visibilityState === 'hidden') flush(true)
        }
        const reportUnsentBytes = () => {
            if (!isCurrentRef.current()) return 0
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
            return unsent.length ? pendingKeepaliveBytes(unsent) : 0
        }
        window.addEventListener('pagehide', hide)
        document.addEventListener('visibilitychange', handleVisibilityChange)
        const unregisterBeforeUnload = registerUnsentReporter(reportUnsentBytes)
        detachListenersRef.current = () => {
            window.removeEventListener('pagehide', hide)
            document.removeEventListener('visibilitychange', handleVisibilityChange)
            unregisterBeforeUnload()
        }
        return () => {
            mountedRef.current = false
            flush(false)
            // Keep pagehide/visibilitychange/beforeunload active until any in-flight flush
            // waiting for the session lock has actually dispatched every item.
            maybeDetachListeners()
        }
    }, [flush, maybeDetachListeners])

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
                            const prevSkippedUnverified = entry.skippedUnverified
                            const originalLength = entry.items.length
                            entry.items = [...alreadySent, ...keptUnsent]
                            entry.skippedUnverified += prunedCount
                            changed = true
                            if (!inFlightNormal.current.has(entry.id) && keptUnsent.length === 0) {
                                const normalParts =
                                    completedNormalOutcomes.current.get(entry.id) ?? []
                                const priorKeepalive = keepaliveOutcomes.current.get(entry.id) ?? []
                                if (normalParts.length || priorKeepalive.length) {
                                    completedNormalOutcomes.current.delete(entry.id)
                                    keepaliveOutcomes.current.delete(entry.id)
                                    reconciledByKeepalive.current.add(entry.id)
                                    reconcileKeepaliveOnly(entry, [
                                        ...normalParts.map((part) => Promise.resolve(part)),
                                        ...priorKeepalive,
                                    ])
                                    nextEntries.push(entry)
                                    continue
                                }
                                reconciledByKeepalive.current.add(entry.id)
                                if (
                                    entry.batch ||
                                    entry.skipped > 0 ||
                                    prevSkippedUnverified > 0 ||
                                    originalLength > 1
                                ) {
                                    nextEntries.push({
                                        ...entry,
                                        status: 'done',
                                        error: undefined,
                                        summary: {
                                            ok: 0,
                                            failed: 0,
                                            failures: [],
                                            skipped: entry.skipped,
                                            skippedUnverified: entry.skippedUnverified,
                                        },
                                    })
                                }
                                continue
                            }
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
                    const prevSkippedUnverified = entry.skippedUnverified
                    const originalLength = entry.items.length
                    entry.skippedUnverified += originalLength
                    entry.items = []
                    changed = true
                    const priorKeepalive = keepaliveOutcomes.current.get(entry.id)
                    if (priorKeepalive?.length) {
                        keepaliveOutcomes.current.delete(entry.id)
                        reconcileKeepaliveOnly(entry, priorKeepalive)
                    } else if (
                        entry.batch ||
                        entry.skipped > 0 ||
                        prevSkippedUnverified > 0 ||
                        originalLength > 1
                    ) {
                        nextEntries.push({
                            ...entry,
                            status: 'done',
                            error: undefined,
                            summary: {
                                ok: 0,
                                failed: 0,
                                failures: [],
                                skipped: entry.skipped,
                                skippedUnverified: entry.skippedUnverified,
                            },
                        })
                    }
                } else {
                    if (kept.length !== entry.items.length) {
                        entry.skippedUnverified += entry.items.length - kept.length
                        entry.batch = true
                        entry.items = kept
                    }
                    nextEntries.push(entry)
                }
            }
            if (changed) {
                entries.current = nextEntries
                bump()
                maybeDetachListeners()
            }
            if (restored.length) onRestoreRef.current(restored)
        },
        [bump, maybeDetachListeners, reconcileKeepaliveOnly],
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
