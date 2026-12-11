import { z } from 'zod'
import { ApiError } from '@/shared/api/ApiError'
import { request } from '@/shared/api/transport'
import {
    markerListSchema,
    markerSchema,
    markerCategoryReadSchema,
    venueTypeReadSchema,
    reviewStatusSchema,
} from '@/shared/api/markers'
import { markerTextSchema, type MarkerText } from '@/shared/api/markerWrites'
import { reportReasonSchema } from '@/shared/api/reports'
import type { Language } from '@/shared/i18n'
// Match `markerSchema.id` (Rust `i64` safe integers), allowing explicitly imported ID `0`
// while still rejecting unsafe integers (> Number.MAX_SAFE_INTEGER).
const id = z.number().int().safe()
const user = z.object({
    id,
    publicId: z.string(),
    username: z.string().nullable(),
    nickname: z.string().nullable(),
    email: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    pronouns: z.string().nullable(),
    signature: z.string().nullable(),
    role: z.string(),
    deleted: z.boolean(),
    deletedAt: z.string().nullable(),
    selfDeleted: z.boolean().optional(),
})
export const userPageSchema = z.object({
    page: z.number().int().nonnegative(),
    size: z.number().int().positive(),
    totalPages: z.number().int().nonnegative(),
    totalElements: z.number().int().nonnegative(),
    items: z.array(user),
})
export type AdminUser = z.infer<typeof user>
export const submissionStatsSchema = z.object({
    approved: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
})
export type SubmissionStats = z.infer<typeof submissionStatsSchema>
export const reviewMarkerSchema = markerSchema.extend({
    proposerSubmissionStats: submissionStatsSchema.optional(),
})
export type ReviewMarker = z.infer<typeof reviewMarkerSchema>
export const editSchema = z.object({
    id,
    markerId: id,
    markerTitle: z.string(),
    lat: z.number(),
    lng: z.number(),
    category: markerCategoryReadSchema,
    categories: z.array(markerCategoryReadSchema).optional(),
    openingHoursNote: z.string().nullable().optional(),
    venueType: venueTypeReadSchema,
    title: z.string(),
    description: z.string().nullable(),
    language: z.string(),
    isPublic: z.boolean(),
    isActive: z.boolean(),
    openTimeStart: z.string().nullable(),
    openTimeEnd: z.string().nullable(),
    proposerUsername: z.string(),
    proposerPublicId: z.string().nullable(),
    proposerIsOwner: z.boolean(),
    status: reviewStatusSchema,
    baseMarkerVersion: z.number().int().safe().nullable().optional(),
    currentMarkerVersion: z.number().int().safe().nullable().optional(),
    baseContentCurrent: z.boolean().nullable().optional(),
    createdAt: z.string(),
    proposerSubmissionStats: submissionStatsSchema.optional(),
})
export const imageSchema = z.object({
    id,
    markerId: id,
    markerTitle: z.string(),
    proposerUsername: z.string(),
    proposerPublicId: z.string().nullable(),
    imageUrl: z.string(),
    status: reviewStatusSchema,
    createdAt: z.string(),
    proposerSubmissionStats: submissionStatsSchema.optional(),
})
export type EditProposal = z.infer<typeof editSchema>
export type ImageProposal = z.infer<typeof imageSchema>
const prefix = '/api/admin/markers'
export async function readUsers(page: number, q: string, signal: AbortSignal, size = 10) {
    return userPageSchema.parse(
        await request('/api/admin/users', { query: { page, size, q }, signal, cache: 'no-store' }),
    )
}

export async function readMarkers(all: boolean, language: Language, signal: AbortSignal) {
    return markerListSchema.parse(
        await request(`${prefix}/${all ? 'all' : 'pending'}`, {
            query: { lang: language },
            signal,
            cache: 'no-store',
        }),
    )
}
export async function readPendingMarkers(signal: AbortSignal) {
    return z.array(reviewMarkerSchema).parse(
        await request(`${prefix}/pending`, {
            query: { lang: 'zh' },
            signal,
            cache: 'no-store',
        }),
    )
}
export async function readEdits(signal: AbortSignal) {
    return z
        .array(editSchema)
        .parse(await request(`${prefix}/pending-edits`, { signal, cache: 'no-store' }))
}
export async function readImages(signal: AbortSignal) {
    return z
        .array(imageSchema)
        .parse(await request(`${prefix}/pending-images`, { signal, cache: 'no-store' }))
}
export type ModerationPayload = {
    changes?: MarkerText | undefined
    reason?: string | undefined
    expectedVersion?: number | undefined
}
export function moderationPath(
    kind: 'markers' | 'edits' | 'images',
    value: number,
    decision: 'approve' | 'reject',
    options?: { versionChecked?: boolean | undefined; forceV2?: boolean | undefined },
) {
    const path =
        kind === 'markers'
            ? `${id.parse(value)}`
            : `${kind === 'edits' ? 'edit' : 'image'}-proposals/${id.parse(value)}`
    const needsV2 =
        !!options?.forceV2 ||
        (kind === 'markers' && !!options?.versionChecked) ||
        (kind === 'edits' && decision === 'approve')
    const base = needsV2 ? '/api/admin/v2/markers' : prefix
    return `${base}/${path}/${decision}`
}
export async function moderate(
    kind: 'markers' | 'edits' | 'images',
    value: number,
    decision: 'approve' | 'reject',
    language: Language,
    signal: AbortSignal,
    payload: ModerationPayload = {},
) {
    const body: ModerationPayload = {}
    // Images have no review body; only send fields the contract defines.
    if (kind !== 'images' && payload.changes !== undefined) body.changes = payload.changes
    if (payload.reason !== undefined && payload.reason.trim() !== '')
        body.reason = payload.reason.trim()
    const versionChecked = kind === 'markers' && payload.expectedVersion !== undefined
    if (versionChecked) body.expectedVersion = payload.expectedVersion
    const targetPath = moderationPath(kind, value, decision, { versionChecked })
    await request(targetPath, {
        method: 'POST',
        query: { lang: language },
        signal,
        cache: 'no-store',
        ...(Object.keys(body).length ? { json: body } : {}),
    })
}
export const batchKindSchema = z.enum(['marker', 'edit', 'image'])
export const batchDecisionSchema = z.enum(['approve', 'reject'])
export const batchResultSchema = z.object({
    results: z.array(
        z.object({
            kind: batchKindSchema,
            id,
            ok: z.boolean(),
            status: z.number().int().optional(),
            message: z.string().optional(),
        }),
    ),
})
export type BatchResult = z.infer<typeof batchResultSchema>['results'][number]
export type BatchRequestItem = {
    kind: z.infer<typeof batchKindSchema>
    id: number
    decision: z.infer<typeof batchDecisionSchema>
    reason?: string
    expectedVersion?: number
}
export function batchModerationPath(
    items: BatchRequestItem[],
    options?: { forceV2?: boolean | undefined },
): string {
    const needsV2 =
        !!options?.forceV2 ||
        items.some(
            (item) =>
                (item.kind === 'marker' && item.expectedVersion !== undefined) ||
                (item.kind === 'edit' && item.decision === 'approve'),
        )
    return needsV2 ? '/api/admin/v2/moderation/batch' : '/api/admin/moderation/batch'
}
export async function batchModerate(items: BatchRequestItem[], signal: AbortSignal) {
    const targetPath = batchModerationPath(items)
    return batchResultSchema.parse(
        await request(targetPath, {
            method: 'POST',
            json: { items },
            signal,
            cache: 'no-store',
        }),
    )
}

export async function editMarker(
    value: number,
    text: MarkerText,
    signal: AbortSignal,
    options: { expectedVersion: number },
) {
    const payload = markerTextSchema.parse(text)
    const expectedVersion = z.number().int().safe().parse(options.expectedVersion)
    return markerSchema.parse(
        await request(`${prefix}/${id.parse(value)}/content`, {
            method: 'PATCH',
            json: { ...payload, expectedVersion },
            query: { lang: payload.language },
            signal,
            cache: 'no-store',
        }),
    )
}
export async function deactivateMarker(value: number, signal: AbortSignal) {
    await request(`${prefix}/${id.parse(value)}`, { method: 'DELETE', signal, cache: 'no-store' })
}
export async function restoreMarker(value: number, signal: AbortSignal) {
    await request(`${prefix}/${id.parse(value)}/restore`, {
        method: 'POST',
        signal,
        cache: 'no-store',
    })
}

export async function changeUser(
    value: number,
    action: 'disable' | 'restore' | 'reset-password',
    signal: AbortSignal,
) {
    return z
        .object({ message: z.string() })
        .parse(
            await request(
                `/api/admin/users/${id.parse(value)}${action === 'disable' ? '' : `/${action}`}`,
                { method: action === 'disable' ? 'DELETE' : 'POST', signal, cache: 'no-store' },
            ),
        )
}

const markerSearchStatusSchema = z.enum(['PENDING', 'APPROVED', 'REJECTED'])
export const adminMarkerSchema = markerSchema.extend({
    reviewNote: z.string().nullable().optional(),
})
export type AdminMarker = z.infer<typeof adminMarkerSchema>
export const adminMarkerPageSchema = z.object({
    page: z.number().int().nonnegative(),
    size: z.number().int().positive(),
    totalPages: z.number().int().nonnegative(),
    totalElements: z.number().int().nonnegative(),
    items: z.array(adminMarkerSchema),
})
export type AdminMarkerPage = z.infer<typeof adminMarkerPageSchema>
export type MarkerSearch = {
    page: number
    size?: number | undefined
    q?: string | undefined
    status?: z.infer<typeof markerSearchStatusSchema> | undefined
    category?: string | undefined
    deactivated?: boolean | undefined
    sort?: 'updated_desc' | 'created_desc' | 'created_asc' | undefined
    language: Language
}
export async function searchMarkers(search: MarkerSearch, signal: AbortSignal) {
    return adminMarkerPageSchema.parse(
        await request('/api/admin/markers/search', {
            query: {
                page: search.page,
                size: search.size ?? 20,
                q: search.q,
                status: search.status,
                category: search.category,
                deactivated: search.deactivated,
                sort: search.sort,
                lang: search.language,
            },
            signal,
            cache: 'no-store',
        }),
    )
}

export const moderationActionSchema = z.enum([
    'approve',
    'approve_with_changes',
    'reject',
    'edit',
    'deactivate',
    'restore',
    'user_disable',
    'user_restore',
    'user_reset_password',
    'report_dismiss',
    'report_resolve',
    'report_deactivate_marker',
])
export type ModerationAction = z.infer<typeof moderationActionSchema>
export const moderationEventSchema = z.object({
    id,
    createdAt: z.string(),
    actorUsername: z.string(),
    actorPublicId: z.string(),
    action: moderationActionSchema,
    targetKind: z.enum(['marker', 'edit', 'image', 'user', 'report']),
    targetId: id,
    markerId: id.nullable(),
    markerTitle: z.string().nullable().optional(),
    targetLabel: z.string().nullable().optional(),
    note: z.string().nullable(),
})
export type ModerationEvent = z.infer<typeof moderationEventSchema>
export const moderationEventPageSchema = z.object({
    page: z.number().int().nonnegative(),
    size: z.number().int().positive(),
    totalPages: z.number().int().nonnegative(),
    totalElements: z.number().int().nonnegative(),
    items: z.array(moderationEventSchema),
})
export async function readModerationEvents(
    params: { page: number; size?: number; markerId?: number },
    signal: AbortSignal,
) {
    return moderationEventPageSchema.parse(
        await request('/api/admin/moderation/events', {
            query: {
                page: params.page,
                size: params.size ?? 20,
                markerId: params.markerId,
            },
            signal,
            cache: 'no-store',
        }),
    )
}

export const adminStatsSchema = z.object({
    days: z.number().int().positive(),
    summary: z.object({
        totalMarkers: z.number().int().nonnegative(),
        approvedMarkers: z.number().int().nonnegative(),
        pendingMarkers: z.number().int().nonnegative(),
        rejectedMarkers: z.number().int().nonnegative(),
        deactivatedMarkers: z.number().int().nonnegative(),
        pendingEdits: z.number().int().nonnegative(),
        pendingImages: z.number().int().nonnegative(),
        pendingReports: z.number().int().nonnegative().optional(),
        totalPending: z.number().int().nonnegative(),
        totalUsers: z.number().int().nonnegative(),
        activeUsers: z.number().int().nonnegative(),
        todayViews: z.number().int().nonnegative(),
        last7DaysViews: z.number().int().nonnegative(),
        last30DaysViews: z.number().int().nonnegative(),
    }),
    categoryBreakdown: z.array(
        z.object({
            category: z.string(),
            count: z.number().int().nonnegative(),
        }),
    ),
    dailyTraffic: z.array(
        z.object({
            date: z.string(),
            mapViews: z.number().int().nonnegative(),
            placeViews: z.number().int().nonnegative(),
            searches: z.number().int().nonnegative(),
            nearbyQueries: z.number().int().nonnegative(),
            submissions: z.number().int().nonnegative(),
            total: z.number().int().nonnegative(),
        }),
    ),
    dailyActivity: z.array(
        z.object({
            date: z.string(),
            newMarkers: z.number().int().nonnegative(),
            approved: z.number().int().nonnegative(),
            rejected: z.number().int().nonnegative(),
        }),
    ),
})
export type AdminStats = z.infer<typeof adminStatsSchema>

export async function readAdminStats(days: number, signal: AbortSignal) {
    return adminStatsSchema.parse(
        await request('/api/admin/stats', {
            query: { days },
            signal,
            cache: 'no-store',
        }),
    )
}

export const adminReportStatusSchema = z.enum(['PENDING', 'RESOLVED', 'DISMISSED'])
export type AdminReportStatus = z.infer<typeof adminReportStatusSchema>
export const adminReportItemSchema = z.object({
    id,
    markerId: id,
    markerTitle: z.string(),
    markerCategory: markerCategoryReadSchema,
    markerLat: z.number(),
    markerLng: z.number(),
    markerIsPublic: z.boolean(),
    markerReviewStatus: reviewStatusSchema,
    markerDeactivated: z.boolean(),
    reporterPublicId: z.string().nullable(),
    reporterUsername: z.string(),
    reason: reportReasonSchema,
    detail: z.string().nullable(),
    status: adminReportStatusSchema,
    reviewNote: z.string().nullable(),
    reviewedBy: z.string().nullable(),
    createdAt: z.string(),
    reviewedAt: z.string().nullable(),
    openReportCountForMarker: z.number().int().nonnegative(),
})
export type AdminReportItem = z.infer<typeof adminReportItemSchema>

export const adminReportsPageSchema = z.object({
    page: z.number().int().nonnegative(),
    size: z.number().int().positive(),
    totalPages: z.number().int().nonnegative(),
    totalElements: z.number().int().nonnegative(),
    pendingCount: z.number().int().nonnegative(),
    items: z.array(adminReportItemSchema),
})
export type AdminReportsPage = z.infer<typeof adminReportsPageSchema>

export const resolveReportOutcomeSchema = z.object({
    report: adminReportItemSchema,
    resolvedCount: z.number().int().nonnegative(),
    markerDeactivated: z.boolean(),
})
export type ResolveReportOutcome = z.infer<typeof resolveReportOutcomeSchema>

export async function readAdminReports(
    params: {
        status?: AdminReportStatus | 'ALL' | undefined
        q?: string | undefined
        page?: number | undefined
        size?: number | undefined
    },
    signal: AbortSignal,
) {
    return adminReportsPageSchema.parse(
        await request('/api/admin/reports', {
            query: {
                status: params.status ?? 'PENDING',
                q: params.q || undefined,
                page: params.page ?? 0,
                size: params.size ?? 20,
            },
            signal,
            cache: 'no-store',
        }),
    )
}

export async function dismissAdminReport(
    reportId: number,
    note: string | undefined,
    signal: AbortSignal,
) {
    const trimmed = note?.trim()
    return adminReportItemSchema.parse(
        await request(`/api/admin/reports/${id.parse(reportId)}/dismiss`, {
            method: 'POST',
            ...(trimmed ? { json: { note: trimmed } } : {}),
            signal,
            cache: 'no-store',
        }),
    )
}

export async function resolveAdminReport(
    reportId: number,
    options: { note?: string | undefined; deactivateMarker: boolean },
    signal: AbortSignal,
) {
    const trimmed = options.note?.trim()
    return resolveReportOutcomeSchema.parse(
        await request(`/api/admin/reports/${id.parse(reportId)}/resolve`, {
            method: 'POST',
            json: {
                deactivateMarker: options.deactivateMarker,
                ...(trimmed ? { note: trimmed } : {}),
            },
            signal,
            cache: 'no-store',
        }),
    )
}
/**
 * True while the backend has not shipped a new route yet. `/markers/search`
 * currently collides with `/markers/{id}` and answers 405 (method not allowed)
 * instead of 404, so both mean "server update required" here.
 */
export function isMissingRoute(error: unknown) {
    return error instanceof ApiError && (error.status === 404 || error.status === 405)
}

const actionLabels: Record<ModerationAction, string> = {
    approve: 'Approved',
    approve_with_changes: 'Approved with changes',
    reject: 'Rejected',
    edit: 'Edited',
    deactivate: 'Disabled',
    restore: 'Restored',
    user_disable: 'Account disabled',
    user_restore: 'Account restored',
    user_reset_password: 'Password reset',
    report_dismiss: 'Report dismissed',
    report_resolve: 'Report resolved',
    report_deactivate_marker: 'Place disabled from report',
}
export function moderationActionLabel(action: ModerationAction): string {
    return actionLabels[action]
}

const targetLabels: Record<ModerationEvent['targetKind'], string> = {
    marker: 'New place',
    edit: 'Content changes',
    image: 'Photo submission',
    user: 'Account',
    report: 'Report',
}
export function moderationTargetLabel(kind: ModerationEvent['targetKind']): string {
    return targetLabels[kind]
}
