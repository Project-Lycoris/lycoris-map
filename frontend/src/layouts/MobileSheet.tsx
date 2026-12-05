import { SettingsRows } from '@/features/preferences/Settings'
import { useUi } from '@/shared/i18n/ui'
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import { FigmaIcon } from '@/shared/ui/figma-icon'
import { CloseIcon, ContrastIcon, GlobeIcon } from '@/shared/ui/icons'
import { PlaceMeta, PlaceSummary, ShareButton } from './DesktopPanel'
import { CategoryBadge, DesignButton, IconButton, NearbyCards, SearchField } from './primitives'
import type { VoiceSearchState } from '@/shared/ui/design-primitives'
import type { DesignSample, Snap } from './types'
import { ContributionForm, type ContributionFormProps } from './ContributionForm'
import type { PlaceBrowse } from '@/features/places/usePlaceBrowse'
import type { Marker } from '@/shared/api/markers'
import { PlaceDetails } from '@/features/places/PlaceDetails'
import { PlaceResults } from '@/features/places/PlaceResults'
import { AccountEntry } from '@/features/auth/AccountEntry'
import { BookmarksPanel } from '@/features/bookmarks/BookmarksPanel'
import { useSheetDrag } from './useSheetDrag'

export function MobileSheet({
    snap,
    setSnap,
    detail,
    sample,
    search,
    setSearch,
    voice,
    onMic,
    onVoiceChange,
    openDetails,
    close,
    height,
    halfHeight,
    fullHeight,
    onDetailHeight,
    onMenuHeight,
    onNearbyHeight,
    contribution,
    browse,
    selectPlace,
    chooseCategory,
    secondary,
    secondaryLabel = 'Bookmarks',
    openBookmarks,
    showBookmarks,
    editPlace,
    onToggleLanguage,
    highContrast = false,
    onToggleHighContrast,
}: {
    snap: Snap
    setSnap: (value: Snap) => void
    detail: boolean
    sample: DesignSample | undefined
    search: string
    setSearch: (value: string) => void
    voice: boolean
    /** Expands the menu to its maximum before any recognised word arrives. */
    onMic: () => void
    onVoiceChange: (voice: VoiceSearchState) => void
    openDetails: (focusId: string) => void
    close: () => void
    height: number
    halfHeight: number
    fullHeight: number
    onDetailHeight: (height: number) => void
    onMenuHeight: (height: number) => void
    onNearbyHeight: (height: number) => void
    contribution?: Omit<ContributionFormProps, 'mobile'> | undefined
    browse?: PlaceBrowse | undefined
    selectPlace?: ((place: Marker, focusId: string) => void) | undefined
    chooseCategory?: ((category: 'toilet' | 'nursing' | 'medical') => void) | undefined
    secondaryLabel?: string
    secondary?: ReactNode
    openBookmarks?: (() => void) | undefined
    showBookmarks: boolean
    editPlace?: (() => void) | undefined
    onToggleLanguage?: (() => void) | undefined
    highContrast?: boolean
    onToggleHighContrast?: (() => void) | undefined
}) {
    const ui = useUi()
    const hasPlaceResults = browse?.mode === 'search' || browse?.mode === 'cluster'
    const sheet = useRef<HTMLElement>(null)
    const composing = !!contribution
    const liveDetail = detail && !!browse
    const expandedPanel = detail || Boolean(contribution) || Boolean(secondary)
    const mainMenu = !expandedPanel && !hasPlaceResults
    useLayoutEffect(() => {
        if (!liveDetail && !mainMenu) return
        const content = sheet.current?.querySelector<HTMLElement>(
            liveDetail ? '.live-mobile-detail' : '.mobile-search-content',
        )
        const scroll = content?.parentElement
        if (!content || !scroll) return
        const nearby = mainMenu ? content.querySelector<HTMLElement>('.nearby-cards') : null
        const voiceBody = mainMenu ? content.querySelector<HTMLElement>('.voice-search-body') : null
        const measure = () => {
            const bounds = content.getBoundingClientRect()
            const natural = bounds.height
            if (!natural) return
            const safeArea = parseFloat(getComputedStyle(scroll).paddingBottom) || 0
            const onHeight = liveDetail ? onDetailHeight : onMenuHeight
            const voiceBottom = voiceBody
                ? voiceBody.getBoundingClientRect().bottom - bounds.top
                : 0
            onHeight(
                Math.max(
                    liveDetail ? 158 : 326,
                    Math.ceil(Math.max(natural, voiceBottom + 22) + safeArea),
                ),
            )
            const cards = nearby?.getBoundingClientRect()
            if (cards?.height) {
                const inset = parseFloat(getComputedStyle(content).paddingBottom) || 22
                onNearbyHeight(Math.ceil(cards.bottom - bounds.top + inset + safeArea))
            }
        }
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(content)
        observer.observe(scroll)
        if (nearby) observer.observe(nearby)
        if (voiceBody) observer.observe(voiceBody)
        return () => observer.disconnect()
    }, [liveDetail, mainMenu, voice, onDetailHeight, onMenuHeight, onNearbyHeight])
    useEffect(() => {
        const element = sheet.current
        if (!composing || !element) return
        let frame = 0
        const reveal = () => {
            cancelAnimationFrame(frame)
            frame = requestAnimationFrame(() => {
                const active = document.activeElement
                if (
                    active instanceof HTMLElement &&
                    element.contains(active) &&
                    active.matches('input, textarea')
                )
                    active.scrollIntoView?.({ block: 'nearest' })
            })
        }
        element.addEventListener('focusin', reveal)
        const viewport = window.visualViewport
        viewport?.addEventListener('resize', reveal)
        viewport?.addEventListener('scroll', reveal)
        return () => {
            cancelAnimationFrame(frame)
            element.removeEventListener('focusin', reveal)
            viewport?.removeEventListener('resize', reveal)
            viewport?.removeEventListener('scroll', reveal)
        }
    }, [composing])
    const cycle = () =>
        expandedPanel
            ? close()
            : setSnap(snap === 'collapsed' ? 'half' : snap === 'half' ? 'full' : 'collapsed')
    useSheetDrag({
        sheet,
        snap,
        height,
        halfHeight,
        maxHeight: fullHeight,
        expandedPanel,
        close,
        setSnap,
        resetKey: contribution
            ? 'contribution'
            : secondary
              ? secondaryLabel
              : detail
                ? `detail-${browse?.detail?.id ?? 'loading'}`
                : 'search',
    })
    return (
        <section
            ref={sheet}
            className={`mobile-sheet ${detail ? 'mobile-detail' : ''} ${contribution ? 'mobile-contribution' : ''}`}
            data-snap={snap}
            data-expanded-panel={expandedPanel || undefined}
            aria-label={
                ui.message(
                    contribution
                        ? 'Contribute'
                        : secondary
                          ? secondaryLabel
                          : detail
                            ? 'Details'
                            : 'Search positions',
                ) ?? undefined
            }
        >
            <DesignButton
                id="sheet-handle"
                className="sheet-handle"
                aria-label={
                    ui.message(
                        secondary
                            ? `Close ${secondaryLabel.toLowerCase()}`
                            : contribution
                              ? 'Close contribution panel'
                              : detail
                                ? 'Close details'
                                : ui.text('Change panel height ({snap})', {
                                      snap: ui.text(snap),
                                  }),
                    ) ?? undefined
                }
                aria-expanded={expandedPanel || snap !== 'collapsed'}
                onClick={cycle}
                onKeyDown={(event) => {
                    if (['ArrowUp', 'ArrowDown', 'Home', 'End', 'Escape'].includes(event.key)) {
                        event.preventDefault()
                        event.stopPropagation()
                        if (expandedPanel) {
                            if (
                                event.key === 'ArrowDown' ||
                                event.key === 'Escape' ||
                                event.key === 'End'
                            )
                                close()
                            return
                        }
                        if (event.key === 'Home') setSnap('full')
                        else if (event.key === 'End' || event.key === 'Escape') setSnap('collapsed')
                        else if (event.key === 'ArrowUp')
                            setSnap(snap === 'collapsed' ? 'half' : 'full')
                        else setSnap(snap === 'full' ? 'half' : 'collapsed')
                    }
                }}
            >
                <span />
            </DesignButton>
            {(secondary || detail) && (
                <DesignButton
                    className="mobile-sheet-close"
                    aria-label={ui.text('Close panel')}
                    onClick={close}
                >
                    <CloseIcon size={20} />
                </DesignButton>
            )}
            <div
                className="sheet-scroll"
                key={
                    contribution
                        ? 'contribution'
                        : secondary
                          ? secondaryLabel
                          : detail
                            ? 'detail'
                            : 'search'
                }
            >
                {secondary ? (
                    secondary
                ) : contribution ? (
                    <ContributionForm {...contribution} mobile />
                ) : detail && browse ? (
                    <PlaceDetails browse={browse} mobile onEdit={editPlace} />
                ) : detail ? (
                    <div className="mobile-detail-content">
                        {sample && (
                            <>
                                <h1>{sample.place.title}</h1>
                                <IconButton
                                    className="mobile-place-edit"
                                    icon="mobileEdit"
                                    size={20}
                                    label="Edit place"
                                    available={false}
                                />
                                <PlaceMeta place={sample.place} />
                                <p className="mobile-description">
                                    {sample.place.description.replace(
                                        ' waterfront views',
                                        ' waterfront\nviews',
                                    )}
                                </p>
                                <img
                                    className="mobile-photo"
                                    src={sample.place.mobilePhoto}
                                    alt=""
                                />
                            </>
                        )}
                        <ShareButton mobile />
                        <IconButton
                            className="mobile-bookmark"
                            icon="mobileBookmark"
                            size={28}
                            label="Bookmark place"
                            available={false}
                        />
                    </div>
                ) : (
                    <div
                        className={`mobile-search-content ${hasPlaceResults ? 'has-place-results' : ''}`}
                    >
                        <div className="mobile-brand-row">
                            <div className="mobile-logo">{ui.text('Lycoris Maps')}</div>
                            {(onToggleLanguage || onToggleHighContrast) && (
                                <div className="mobile-quick-utilities">
                                    {onToggleLanguage && (
                                        <DesignButton
                                            className="quick-utility-pill"
                                            aria-label={`${ui.text('Switch language')}: ${ui.language === 'zh' ? 'EN' : '中文'}`}
                                            onClick={onToggleLanguage}
                                        >
                                            <GlobeIcon size={15} />
                                            <span>{ui.language === 'zh' ? 'EN' : '中文'}</span>
                                        </DesignButton>
                                    )}
                                    {onToggleHighContrast && (
                                        <DesignButton
                                            className="quick-utility-pill"
                                            aria-label={ui.text('High contrast mode')}
                                            aria-pressed={highContrast}
                                            onClick={onToggleHighContrast}
                                        >
                                            <ContrastIcon size={15} />
                                        </DesignButton>
                                    )}
                                </div>
                            )}
                        </div>
                        <div className="mobile-search-row">
                            <SearchField
                                inputId="mobile-search-input"
                                mobile
                                value={search}
                                onChange={setSearch}
                                onVoiceStart={onMic}
                                onVoiceChange={onVoiceChange}
                            />
                            {!sample ? (
                                <AccountEntry mobile />
                            ) : (
                                <DesignButton
                                    className="mobile-avatar"
                                    available={false}
                                    aria-label={ui.text('Account')}
                                >
                                    AA
                                </DesignButton>
                            )}
                        </div>
                        {voice ? null : browse && hasPlaceResults && selectPlace ? (
                            <div
                                className="mobile-results-slot"
                                inert={snap === 'collapsed'}
                                aria-hidden={snap === 'collapsed' || undefined}
                            >
                                <PlaceResults browse={browse} onSelect={selectPlace} mobile />
                            </div>
                        ) : (
                            <div
                                className="mobile-nearby-section"
                                inert={snap === 'collapsed'}
                                aria-hidden={snap === 'collapsed' || undefined}
                            >
                                <h2 className="mobile-nearby-heading">{ui.text('Find Nearby')}</h2>
                                <NearbyCards mobile onSelect={chooseCategory} />
                            </div>
                        )}
                        {!hasPlaceResults && !voice && (
                            <div
                                className="mobile-extra-sections"
                                inert={snap !== 'full'}
                                aria-hidden={snap !== 'full' || undefined}
                            >
                                {showBookmarks && (
                                    <div className="mobile-section-block">
                                        <DesignButton
                                            className="mobile-section-heading mobile-bookmarks-heading"
                                            available={!!openBookmarks}
                                            onClick={openBookmarks}
                                        >
                                            <span>{ui.text('Bookmarks')}</span>
                                            <FigmaIcon name="mobileChevronDark" />
                                        </DesignButton>
                                        {!sample && browse && selectPlace && (
                                            <BookmarksPanel
                                                browse={browse}
                                                onSelect={selectPlace}
                                                mobile
                                                preview
                                            />
                                        )}
                                        {sample && (
                                            <div className="mobile-bookmarks">
                                                {[0, 1].map((index) => (
                                                    <DesignButton
                                                        id={`mobile-place-${index}`}
                                                        className="mobile-place-row"
                                                        key={index}
                                                        onClick={() =>
                                                            openDetails(`mobile-place-${index}`)
                                                        }
                                                    >
                                                        <CategoryBadge category="toilet" />
                                                        <PlaceSummary place={sample.place} />
                                                    </DesignButton>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                )}
                                <div className="mobile-section-block">
                                    <h2 className="mobile-section-heading mobile-settings-heading">
                                        <span>{ui.text('Settings')}</span>
                                    </h2>
                                    <SettingsRows mobile />
                                </div>
                            </div>
                        )}
                    </div>
                )}
            </div>
        </section>
    )
}
