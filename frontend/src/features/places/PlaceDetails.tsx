import { useUi } from '@/shared/i18n/ui'
import { useEffect, useRef } from 'react'
import { DesignButton } from '@/shared/ui/design-primitives'
import { EditIcon } from '@/shared/ui/icons'
import { useOpeningStatus, hoursStatusLabel } from './openingStatus'
import { VenueTag } from './VenueTag'
import { distanceLabel, openingHours } from './model'
import type { PlaceBrowse } from './usePlaceBrowse'
import { ReadMessage } from './PlaceResults'
import { PlaceActions } from './PlaceActions'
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
    const { detail: place, detailState } = browse
    const hours = useOpeningStatus(place)
    const heading = useRef<HTMLHeadingElement>(null)
    useEffect(() => {
        heading.current?.focus({ preventScroll: true })
    }, [place?.id])
    const distance = place ? distanceLabel(place, browse.location.position) : null
    const updatedDate = formatUpdatedDate(place?.updatedAt ?? place?.createdAt, browse.language)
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
                </>
            )}
        </div>
    )
}
