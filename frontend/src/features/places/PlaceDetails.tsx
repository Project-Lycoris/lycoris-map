import { useUi } from '@/shared/i18n/ui'
import { useEffect, useRef, useState } from 'react'
import { Flag } from 'lucide-react'
import { DesignButton } from '@/shared/ui/design-primitives'
import { EditIcon } from '@/shared/ui/icons'
import { useAccountFlow } from '@/features/auth/AccountFlow'
import { useSession } from '@/features/auth/SessionProvider'
import { useOpeningStatus, hoursStatusLabel } from './openingStatus'
import { VenueTag } from './VenueTag'
import { distanceLabel, openingHours } from './model'
import type { PlaceBrowse } from './usePlaceBrowse'
import { ReadMessage } from './PlaceResults'
import { PlaceActions } from './PlaceActions'
import { ReportPlaceDialog } from './ReportPlaceDialog'
import { BookmarkButton } from '@/features/bookmarks/BookmarkButton'
import { PlaceGallery } from './PlaceGallery'
import { FacilityTags } from './FacilityTags'

function formatUpdatedDate(raw: string | null | undefined, language: 'zh' | 'en'): string | null {
    if (!raw) return null
    const parsed = new Date(raw)
    if (Number.isNaN(parsed.getTime())) return null
    try {
        return new Intl.DateTimeFormat(language === 'zh' ? 'zh-CN' : 'en', {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
        }).format(parsed)
    } catch {
        return raw.slice(0, 10)
    }
}

export function PlaceDetails({
    browse,
    mobile = false,
    onEdit,
}: {
    browse: PlaceBrowse
    mobile?: boolean
    onEdit?: (() => void) | undefined
}) {
    const ui = useUi()
    const flow = useAccountFlow()
    const session = useSession()
    const { detail: place, detailState } = browse
    const hours = useOpeningStatus(place)
    const heading = useRef<HTMLHeadingElement>(null)
    const reportTrigger = useRef<HTMLButtonElement>(null)
    const [reportPlaceId, setReportPlaceId] = useState<number | null>(null)
    const [reportedPlaceId, setReportedPlaceId] = useState<number | null>(null)
    useEffect(() => {
        heading.current?.focus({ preventScroll: true })
    }, [place?.id])
    useEffect(() => {
        // Only dismiss an open report dialog when switching to a different loaded place.
        // Do not drop a pending report intent if `place` briefly turns undefined during login refetch.
        if (
            place?.id !== undefined &&
            reportPlaceId !== null &&
            !Object.is(reportPlaceId, place.id)
        ) {
            setReportPlaceId(null)
        }
    }, [place?.id, reportPlaceId])
    const distance = place ? distanceLabel(place, browse.location.position) : null
    const updatedDate = formatUpdatedDate(place?.updatedAt ?? place?.createdAt, browse.language)
    const reportable =
        !!place &&
        Number.isSafeInteger(place.id) &&
        place.isPublic &&
        place.reviewStatus === 'APPROVED' &&
        place.deactivated !== true &&
        !!flow &&
        !!session.store
    return (
        <div
            className={
                mobile
                    ? 'mobile-detail-content live-mobile-detail'
                    : 'desktop-place-detail live-place-detail'
            }
        >
            {!place || (detailState.error && detailState.retryable === false) ? (
                <ReadMessage state={detailState} />
            ) : (
                <>
                    <div className="place-detail-header">
                        {mobile ? (
                            <h1 ref={heading} tabIndex={-1} lang={place.contentLanguage}>
                                {place.title}
                            </h1>
                        ) : (
                            <h2 ref={heading} tabIndex={-1} lang={place.contentLanguage}>
                                {place.title}
                            </h2>
                        )}
                        <div className="place-detail-header-actions">
                            {!mobile ? (
                                <BookmarkButton place={place} language={browse.language} />
                            ) : (
                                <DesignButton
                                    className="mobile-place-edit"
                                    id="mobile-place-edit"
                                    aria-label={ui.text('Edit place')}
                                    available={!!onEdit}
                                    onClick={onEdit}
                                >
                                    <EditIcon size={20} />
                                </DesignButton>
                            )}
                        </div>
                    </div>
                    <div className="place-tags">
                        <FacilityTags place={place} />
                        <VenueTag place={place} />
                        {hours === 'closing-soon' && (
                            <span className="place-tag closing-soon-tag">
                                {ui.text('Closing soon')}
                            </span>
                        )}
                        {hours === 'unknown' && (
                            <span className="place-tag hours-unknown-tag">
                                {ui.text('Hours unknown')}
                            </span>
                        )}
                        {hours === 'scheduled' && browse.openNowOnly && (
                            <span className="place-tag hours-check-tag">
                                {ui.text('Check hours')}
                            </span>
                        )}
                    </div>
                    <div className="place-meta">
                        {distance && (
                            <span title={ui.text('Straight-line distance from your location')}>
                                {distance}
                            </span>
                        )}
                        <span className={`place-hours place-hours-${hours}`}>
                            {hoursStatusLabel(hours) && (
                                <>{ui.message(hoursStatusLabel(hours))} · </>
                            )}
                            {place.openingHoursNote?.trim()
                                ? ui.text('See opening hours note')
                                : openingHours(place, browse.language)}
                        </span>
                    </div>
                    {updatedDate && (
                        <p className="place-updated">
                            {ui.text('Last updated {date}', { date: updatedDate })}
                        </p>
                    )}
                    {place.openingHoursNote && (
                        <p className="place-hours-note">{place.openingHoursNote}</p>
                    )}
                    <PlaceGallery key={place.id} place={place} mobile={mobile} />
                    {place.description && (
                        <p
                            className={mobile ? 'mobile-description' : 'place-description'}
                            lang={place.contentLanguage}
                        >
                            {place.description}
                        </p>
                    )}
                    <PlaceActions place={place} language={browse.language} mobile={mobile}>
                        {mobile && (
                            <BookmarkButton place={place} language={browse.language} mobile />
                        )}
                    </PlaceActions>
                    {reportable && (
                        <div className="place-report-row">
                            <DesignButton
                                ref={reportTrigger}
                                className="place-report-trigger"
                                onClick={() => {
                                    const targetId = place.id
                                    flow.requireLogin(() => {
                                        setReportedPlaceId(null)
                                        setReportPlaceId(targetId)
                                    })
                                }}
                            >
                                <Flag size={16} aria-hidden="true" />
                                <span>{ui.text('Report an issue')}</span>
                            </DesignButton>
                            <p
                                className={
                                    reportedPlaceId === place.id ? 'place-report-status' : 'sr-only'
                                }
                                role="status"
                                aria-live="polite"
                            >
                                {reportedPlaceId === place.id
                                    ? ui.text(
                                          'Report submitted. Thank you for helping keep the map accurate.',
                                      )
                                    : ''}
                            </p>
                            <ReportPlaceDialog
                                place={place}
                                open={reportPlaceId === place.id}
                                returnFocusRef={reportTrigger}
                                onOpenChange={(next) => {
                                    if (!next) setReportPlaceId(null)
                                }}
                                onSubmitted={() => setReportedPlaceId(place.id)}
                            />
                        </div>
                    )}
                </>
            )}
        </div>
    )
}
