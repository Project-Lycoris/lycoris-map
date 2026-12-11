import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from 'react'
import { Dialog } from 'radix-ui'
import { ApiError } from '@/shared/api/ApiError'
import type { Marker } from '@/shared/api/markers'
import {
    getReportCooldown,
    REPORT_DETAIL_MAX_CHARS,
    REPORT_REASON_LABELS,
    REPORT_REASONS,
    reportRetryDelaySeconds,
    setReportCooldown,
    submitMarkerReport,
    type ReportReason,
} from '@/shared/api/reports'
import { useSession } from '@/features/auth/SessionProvider'
import { useUi } from '@/shared/i18n/ui'
import { DesignButton } from '@/shared/ui/design-primitives'
import { CloseIcon } from '@/shared/ui/icons'
import './report-place.css'

function mapReportError(error: unknown): string {
    if (error instanceof ApiError) {
        if (error.code === 4091 || error.status === 409) {
            return 'You have already reported this place. An administrator is reviewing it.'
        }
        if (error.code === 42936 || error.status === 429) {
            return 'Too many reports submitted. Try again later.'
        }
        if (error.status === 404) {
            return 'This place is no longer available to report.'
        }
        if (error.status === 401) {
            return 'Your session expired. Please log in again.'
        }
        if (error.status === 400) {
            return 'Please check your report details and try again.'
        }
        if (error.kind === 'network' || error.kind === 'timeout') {
            return 'Network request failed. Check your connection.'
        }
    }
    return 'Could not submit your report. Try again.'
}

export function ReportPlaceDialog({
    place,
    open,
    onOpenChange,
    onSubmitted,
    returnFocusRef,
}: {
    place: Marker
    open: boolean
    onOpenChange: (open: boolean) => void
    onSubmitted: () => void
    returnFocusRef?: RefObject<HTMLButtonElement | null>
}) {
    const ui = useUi()
    const session = useSession()
    const detailId = useId()
    const errorId = useId()
    const [reason, setReason] = useState<ReportReason | null>(null)
    const [detail, setDetail] = useState('')
    const [submitting, setSubmitting] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const owner = session.scope?.publicId ?? null
    const [lockState, setLockState] = useState<{ owner: string; until: number } | null>(() => {
        const until = getReportCooldown(owner)
        return owner && until > 0 ? { owner, until } : null
    })
    const [now, setNow] = useState(Date.now)
    const submittingRef = useRef(false)

    const lockUntil = owner && lockState?.owner === owner ? lockState.until : 0

    // Reset form state whenever the dialog opens or switches to another place,
    // while hydrating any active account-scoped cooldown so leaving place details keeps it.
    useEffect(() => {
        if (!open) return
        setReason(null)
        setDetail('')
        setError(null)
        const current = Date.now()
        setNow(current)
        const storedUntil = getReportCooldown(owner)
        setLockState(owner && storedUntil > current ? { owner, until: storedUntil } : null)
    }, [open, place.id, owner])

    // Close cleanly if the user signs out while the dialog is open.
    useEffect(() => {
        if (open && !session.scope && !submitting) {
            onOpenChange(false)
        }
    }, [open, session.scope, submitting, onOpenChange])

    useEffect(() => {
        if (!open || lockUntil <= Date.now()) return
        setNow(Date.now())
        const timer = window.setInterval(() => {
            const current = Date.now()
            setNow(current)
            if (current >= lockUntil) window.clearInterval(timer)
        }, 1000)
        return () => window.clearInterval(timer)
    }, [open, lockUntil])

    const remaining = Math.max(0, Math.ceil((lockUntil - now) / 1000))
    const locked = lockUntil > now
    const trimmedDetail = detail.trim()
    const detailCharCount = Array.from(detail).length
    const needsDetail = reason === 'other'
    const canSubmit =
        !submitting &&
        !locked &&
        reason !== null &&
        (!needsDetail || trimmedDetail.length > 0) &&
        detailCharCount <= REPORT_DETAIL_MAX_CHARS

    const handleSubmit = async (event: FormEvent) => {
        event.preventDefault()
        if (submittingRef.current || locked) return
        if (!reason) {
            setError('Please select a reason for your report.')
            return
        }
        if (needsDetail && trimmedDetail.length === 0) {
            setError('Please describe the issue when selecting Other.')
            return
        }
        if (detailCharCount > REPORT_DETAIL_MAX_CHARS) {
            setError('Details must be 500 characters or fewer.')
            return
        }
        const scope = session.scope
        const store = session.store
        if (!scope || !store) {
            setError('Your session expired. Please log in again.')
            return
        }

        submittingRef.current = true
        setSubmitting(true)
        setError(null)
        try {
            await store.runPrivate(scope, (signal) =>
                submitMarkerReport(
                    place.id,
                    { reason, detail: trimmedDetail || undefined },
                    signal,
                ),
            )
            if (!store.isCurrent(scope)) return
            onOpenChange(false)
            onSubmitted()
        } catch (err) {
            if (err instanceof DOMException && err.name === 'AbortError') return
            const delay = reportRetryDelaySeconds(err)
            if (delay && owner) {
                const current = Date.now()
                const until = current + delay * 1000
                setReportCooldown(owner, until)
                setNow(current)
                setLockState({ owner, until })
            }
            setError(mapReportError(err))
        } finally {
            submittingRef.current = false
            setSubmitting(false)
        }
    }

    return (
        <Dialog.Root
            open={open}
            onOpenChange={(next) => {
                if (!next && submitting) return
                onOpenChange(next)
            }}
        >
            <Dialog.Portal>
                <Dialog.Overlay className="report-place-overlay" />
                <Dialog.Content
                    className="report-place-dialog"
                    lang={ui.language}
                    onCloseAutoFocus={(event) => {
                        if (returnFocusRef?.current?.isConnected) {
                            event.preventDefault()
                            returnFocusRef.current.focus({ preventScroll: true })
                        }
                    }}
                    onEscapeKeyDown={(event) => {
                        event.stopPropagation()
                        if (submitting) event.preventDefault()
                    }}
                    onPointerDownOutside={(event) => {
                        if (submitting) event.preventDefault()
                    }}
                    onInteractOutside={(event) => {
                        if (submitting) event.preventDefault()
                    }}
                >
                    <div className="report-place-header">
                        <div className="report-place-heading">
                            <Dialog.Title className="report-place-title">
                                {ui.text('Report an issue')}
                            </Dialog.Title>
                            <Dialog.Description className="report-place-description">
                                {ui.text('Report “{title}” for administrator review.', {
                                    title: place.title,
                                })}
                            </Dialog.Description>
                        </div>
                        <Dialog.Close asChild>
                            <DesignButton
                                className="report-place-close"
                                aria-label={ui.text('Close')}
                                disabled={submitting}
                            >
                                <CloseIcon size={20} />
                            </DesignButton>
                        </Dialog.Close>
                    </div>

                    <form
                        className="report-place-form"
                        onSubmit={(event) => void handleSubmit(event)}
                        noValidate
                    >
                        <div className="report-place-body">
                            <fieldset className="report-place-fieldset" disabled={submitting}>
                                <legend className="report-place-legend">
                                    {ui.text('What is wrong with this place?')}
                                </legend>
                                {REPORT_REASONS.map((option) => (
                                    <label key={option} className="report-reason-option">
                                        <input
                                            type="radio"
                                            name="report-reason"
                                            value={option}
                                            checked={reason === option}
                                            onChange={() => {
                                                setReason(option)
                                                setError(null)
                                            }}
                                        />
                                        <span>{ui.text(REPORT_REASON_LABELS[option])}</span>
                                    </label>
                                ))}
                            </fieldset>

                            <div className="report-detail-field">
                                <div className="report-detail-header">
                                    <label htmlFor={detailId} className="report-detail-label">
                                        {needsDetail
                                            ? ui.text('Details (required)')
                                            : ui.text('Additional details (optional)')}
                                    </label>
                                    <span className="report-detail-counter">
                                        {detailCharCount} / {REPORT_DETAIL_MAX_CHARS}
                                    </span>
                                </div>
                                <textarea
                                    id={detailId}
                                    className="report-detail-textarea"
                                    value={detail}
                                    disabled={submitting}
                                    required={needsDetail}
                                    aria-required={needsDetail}
                                    aria-invalid={!!error}
                                    aria-describedby={error ? errorId : undefined}
                                    placeholder={ui.text(
                                        'Share what changed or what needs correction…',
                                    )}
                                    onChange={(event) => {
                                        const rawValue = event.target.value
                                        const scalars = Array.from(rawValue)
                                        setDetail(
                                            scalars.length > REPORT_DETAIL_MAX_CHARS
                                                ? scalars.slice(0, REPORT_DETAIL_MAX_CHARS).join('')
                                                : rawValue,
                                        )
                                        if (error) setError(null)
                                    }}
                                />
                            </div>

                            {error && (
                                <p id={errorId} className="report-place-error" role="alert">
                                    {ui.message(error)}
                                </p>
                            )}
                            {locked && remaining > 0 && (
                                <p className="report-place-cooldown">
                                    {ui.text('Try again in {seconds}s', { seconds: remaining })}
                                </p>
                            )}
                        </div>

                        <div className="report-place-footer">
                            <Dialog.Close asChild>
                                <DesignButton className="report-place-cancel" disabled={submitting}>
                                    {ui.text('Cancel')}
                                </DesignButton>
                            </Dialog.Close>
                            <DesignButton
                                type="submit"
                                className="report-place-submit"
                                disabled={!canSubmit}
                            >
                                {submitting
                                    ? ui.text('Submitting…')
                                    : locked && remaining > 0
                                      ? ui.text('Try again in {seconds}s', { seconds: remaining })
                                      : ui.text('Submit report')}
                            </DesignButton>
                        </div>
                    </form>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    )
}
