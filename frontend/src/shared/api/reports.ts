import { z } from 'zod'
import { ApiError } from './ApiError'
import { parseAuthEnvelope } from './envelope'
import { request } from './transport'
import type { UiKey } from '@/shared/i18n/ui'

/** Keep strictly aligned with backend `REPORT_REASONS` and migration `0047_marker_reports.sql`. */
export const REPORT_REASONS = [
    'permanently_closed',
    'wrong_location',
    'inaccurate_info',
    'duplicate',
    'inappropriate',
    'other',
] as const

export type ReportReason = (typeof REPORT_REASONS)[number]

export const REPORT_DETAIL_MAX_CHARS = 500

export const REPORT_REASON_LABELS: Record<ReportReason, UiKey> = {
    permanently_closed: 'Permanently closed or gone',
    wrong_location: 'Wrong location on map',
    inaccurate_info: 'Inaccurate or outdated details',
    duplicate: 'Duplicate place',
    inappropriate: 'Inappropriate or unsafe content',
    other: 'Other issue',
}

export const reportReasonSchema = z.enum(REPORT_REASONS)

export const createdReportSchema = z.object({
    id: z.number().int().safe(),
    markerId: z.number().int().safe(),
    reason: reportReasonSchema,
    detail: z.string().nullable(),
    status: z.string(),
    createdAt: z.string(),
})

export type CreatedReport = z.infer<typeof createdReportSchema>

const markerIdSchema = z.number().int().safe()

const reportCooldownByOwner = new Map<string, number>()

export function getReportCooldown(owner: string | null | undefined): number {
    if (!owner) return 0
    const until = reportCooldownByOwner.get(owner) ?? 0
    if (until <= Date.now()) {
        reportCooldownByOwner.delete(owner)
        return 0
    }
    return until
}

export function setReportCooldown(owner: string, untilMs: number): void {
    if (!owner) return
    if (untilMs <= Date.now()) {
        reportCooldownByOwner.delete(owner)
    } else {
        reportCooldownByOwner.set(owner, untilMs)
    }
}

export function clearReportCooldowns(): void {
    reportCooldownByOwner.clear()
}

function extractRetryAfterFromData(data: unknown): number | undefined {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined
    const raw = (data as { retryAfterSeconds?: unknown }).retryAfterSeconds
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.ceil(raw) : undefined
}

/** Submit a logged-in user report against an active, approved public place. */
export async function submitMarkerReport(
    markerId: number,
    payload: { reason: ReportReason; detail?: string | undefined },
    signal?: AbortSignal,
): Promise<CreatedReport> {
    const safeMarkerId = markerIdSchema.parse(markerId)
    const reason = reportReasonSchema.parse(payload.reason)
    const trimmedDetail = payload.detail?.trim()
    const body = trimmedDetail ? { reason, detail: trimmedDetail } : { reason }

    const raw = await request(`/api/markers/${safeMarkerId}/reports`, {
        method: 'POST',
        json: body,
        cache: 'no-store',
        ...(signal ? { signal } : {}),
    })
    const envelope = parseAuthEnvelope<unknown>(raw)
    if (!envelope) {
        throw new ApiError(500, 'Unexpected response from server.')
    }
    if (envelope.code !== 0) {
        const retryAfterSeconds = extractRetryAfterFromData(envelope.data)
        throw new ApiError(200, envelope.message || 'Could not submit your report.', {
            code: envelope.code,
            retryAfterSeconds,
            body: JSON.stringify(raw),
        })
    }
    return createdReportSchema.parse(envelope.data)
}

export function reportRetryDelaySeconds(error: unknown): number | undefined {
    if (!(error instanceof ApiError)) return undefined
    if (error.retryAfterSeconds && error.retryAfterSeconds > 0) return error.retryAfterSeconds
    if (!error.body) return undefined
    try {
        const parsed = JSON.parse(error.body) as { data?: { retryAfterSeconds?: unknown } }
        const raw = parsed?.data?.retryAfterSeconds
        if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
            return Math.ceil(raw)
        }
    } catch {
        // Ignore non-JSON bodies.
    }
    return undefined
}
