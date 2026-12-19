import { readAccountPlace } from '@/shared/api/privatePlaces'
import { mapSourceNames } from '@/features/map/mapSources'
import { usePreferences } from '@/features/preferences/PreferencesProvider'
import { isSettingsPanel, settingsTitles, SettingsContent } from '@/features/preferences/Settings'
import { useOptionalLanguage } from '@/shared/i18n/LanguageProvider'
import { useUi, type UiKey } from '@/shared/i18n/ui'
import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    type CSSProperties,
} from 'react'
import type { Map as LeafletMap } from 'leaflet'
import { useNavigate } from 'react-router'
import { MobileSheet } from './MobileSheet'
import { useMobileLayout } from './useMobileLayout'
import { useViewportSnapshot } from './viewport'
import { MapSurface } from '@/features/map/MapSurface'
import { HeadingPermission } from '@/features/map/HeadingPermission'
import { MapSourcePicker } from '@/features/map/MapSourcePicker'
import { FigmaIcon, type FigmaIconName } from '@/shared/ui/figma-icon'
import {
    CheckIcon,
    ClockIcon,
    ContrastIcon,
    CrosshairIcon,
    GlobeIcon,
    MedicalCrossIcon,
    MinusIcon,
    NursingIcon,
    PlusIcon,
    WheelchairIcon,
} from '@/shared/ui/icons'
import { DesignButton, IconButton } from './primitives'
import type { VoiceSearchState } from '@/shared/ui/design-primitives'
import { DesktopPanel } from './DesktopPanel'
import { usePanelRoute } from './usePanelRoute'
import type { DesignSample, Panel, Snap } from './types'
import './map-shell.css'
import { emptyContributionDraft, type ContributionDraft } from './ContributionForm'
import type { PlaceBrowse } from '@/features/places/usePlaceBrowse'
import type { SharedTarget } from '@/features/map/MapPlaces'
import type { Marker } from '@/shared/api/markers'
import { AccountEntry } from '@/features/auth/AccountEntry'
import { useSession } from '@/features/auth/SessionProvider'
import { NearbyResults } from '@/features/places/NearbyResults'
import type { MarkerCategory } from '@/shared/query/keys'
import { BookmarksPanel } from '@/features/bookmarks/BookmarksPanel'
import { useAccountFlow } from '@/features/auth/AccountFlow'
import { useContributions } from '@/features/contributions/ContributionsProvider'
import { contributionBusy } from '@/features/contributions/ContributionStore'
import { checkPoint, draftText } from '@/features/contributions/draft'

const navigation: { panel: Panel; label: string; icon: FigmaIconName }[] = [
    { panel: 'search', label: 'Search', icon: 'navSearch' },
    { panel: 'bookmarks', label: 'Bookmarks', icon: 'navBookmarks' },
    { panel: 'contribute', label: 'Contribute', icon: 'navContribute' },
    { panel: 'settings', label: 'Settings', icon: 'navSettings' },
]

const mapFilterCategories: readonly {
    category: MarkerCategory
    label: UiKey
    ariaLabel: UiKey
    badge: 'toilet' | 'nursing' | 'medical'
}[] = [
    {
        category: 'accessible_toilet',
        label: 'Accessible Toilets',
        ariaLabel: 'Filter: Accessible Toilets',
        badge: 'toilet',
    },
    {
        category: 'baby_room',
        label: 'Nursing Rooms',
        ariaLabel: 'Filter: Nursing Rooms',
        badge: 'nursing',
    },
    {
        category: 'friendly_clinic',
        label: 'Medical Institutions',
        ariaLabel: 'Filter: Medical Institutions',
        badge: 'medical',
    },
]

export function MapShell({
    sample,
    browse,
    sharedTarget,
    sessionNotice,
    onDismissSessionNotice,
}: {
    sample?: DesignSample
    browse?: PlaceBrowse
    sharedTarget?: SharedTarget | undefined
    sessionNotice?: string | null | undefined
    onDismissSessionNotice?: (() => void) | undefined
}) {
    const ui = useUi()
    const languageContext = useOptionalLanguage()
    const { sourceFailure, retrySource, preferences, update: updatePreferences } = usePreferences()
    const mobile = useMobileLayout()
    const session = useSession()
    const showBookmarks = Boolean(sample) || session.status === 'authenticated'
    const accountFlow = useAccountFlow()
    const contributions = useContributions()
    const contributor = !sample && browse ? contributions.store : null
    const contributionState = contributor ? contributions.state : null
    const {
        panel: requestedPanel,
        open,
        close,
        location,
    } = usePanelRoute(Boolean(sample), mobile ? 'back' : 'dismiss', !!browse)
    const contributionNeedsLogin =
        !sample &&
        !!accountFlow &&
        (requestedPanel === 'contribute' || requestedPanel === 'contribute-form') &&
        !session.scope
    const needsPoint =
        requestedPanel === 'contribute-form' &&
        contributor &&
        contributionState?.phase === 'draft' &&
        !contributionState.base &&
        !contributionState.point
    const panel =
        contributionNeedsLogin || (requestedPanel === 'bookmarks' && !showBookmarks)
            ? 'initial'
            : needsPoint
              ? 'contribute'
              : requestedPanel
    const contributionOpen = panel === 'contribute-form'
    const picking =
        panel === 'contribute' &&
        !contributionState?.base &&
        (!contributionState || contributionState.phase === 'draft')
    const hasDesktopPanel = !mobile && panel !== 'initial' && panel !== 'contribute'
    const activeRoute = useRef(location.key)
    activeRoute.current = location.key
    const loginRoute = useRef<string | null>(null)
    useEffect(() => {
        if (!contributionNeedsLogin) {
            loginRoute.current = null
            return
        }
        if (session.status === 'checking' || session.busy || loginRoute.current === location.key)
            return
        loginRoute.current = location.key
        const key = location.key
        // The requested route resumes naturally once the session is confirmed.
        // Keep both the picker and composer hidden until then, including deep links.
        accountFlow?.requireLogin(undefined, () => {
            if (activeRoute.current === key) close()
        })
    }, [contributionNeedsLogin, session.status, session.busy, location.key, accountFlow, close])
    // One visual-viewport snapshot feeds both the CSS shell height and every JS
    // sheet calc, so `100dvh` can never disagree with `innerHeight` again.
    const viewport = useViewportSnapshot()
    const viewportHeight = viewport.height
    const navigate = useNavigate()
    const mobileFixture = Boolean(sample) && location.pathname === '/__design/mobile'
    const params = new URLSearchParams(location.search)
    const snapValue = params.get(mobileFixture ? 'screen' : 'snap')
    const snap: Snap =
        contributionOpen ||
        (mobile && (panel === 'bookmarks' || panel === 'nearby' || isSettingsPanel(panel)))
            ? 'full'
            : snapValue === 'collapsed' || snapValue === 'half' || snapValue === 'full'
              ? snapValue
              : browse && location.pathname === '/search' && params.get('q')?.trim() && !snapValue
                ? 'full'
                : mobile
                  ? 'half'
                  : 'collapsed'
    const [detailHeight, setDetailHeight] = useState(433)
    const [menuHeight, setMenuHeight] = useState<number | null>(null)
    const [nearbyHeight, setNearbyHeight] = useState(326)
    const [voice, setVoice] = useState(false)
    const mainMenu =
        (panel === 'initial' || panel === 'search') &&
        browse?.mode !== 'search' &&
        browse?.mode !== 'cluster'
    const fullSheetHeight = Math.min(
        viewportHeight - 46,
        mainMenu && !voice ? (menuHeight ?? Infinity) : Infinity,
    )
    const halfSheetHeight = Math.min(mainMenu ? nearbyHeight : 320, fullSheetHeight)
    const sheetHeight = picking
        ? 0
        : panel === 'details'
          ? Math.min(detailHeight, viewportHeight - 46)
          : snap === 'full'
            ? fullSheetHeight
            : snap === 'half'
              ? halfSheetHeight
              : Math.min(158, viewportHeight - 46)
    const sheetTop = viewport.bottom - sheetHeight
    useLayoutEffect(() => {
        const root = document.documentElement
        root.style.setProperty('--map-viewport-height', `${viewportHeight}px`)
        root.style.setProperty('--map-viewport-offset-top', `${viewport.offsetTop}px`)
        return () => {
            root.style.removeProperty('--map-viewport-height')
            root.style.removeProperty('--map-viewport-offset-top')
        }
    }, [viewportHeight, viewport.offsetTop])
    const setSnap = (next: Snap) => {
        const nextParams = new URLSearchParams(location.search)
        nextParams.set(mobileFixture ? 'screen' : 'snap', next)
        void navigate(
            { pathname: location.pathname, search: nextParams.toString(), hash: location.hash },
            { replace: true, state: location.state },
        )
    }
    const toggleLanguage = () => {
        const next = ui.language === 'zh' ? 'en' : 'zh'
        languageContext?.setPreference(next)
        const nextParams = new URLSearchParams(location.search)
        nextParams.set('lang', next)
        void navigate(
            { pathname: location.pathname, search: nextParams.toString(), hash: location.hash },
            { replace: true, state: location.state },
        )
    }
    const toggleHighContrast = () => {
        updatePreferences({ highContrast: !preferences.highContrast })
    }
    const map = useRef<LeafletMap | null>(null)
    const onMap = useCallback((value: LeafletMap | null) => {
        map.current = value
    }, [])
    const showMobileSearch = useCallback(
        (nextSnap: Snap) => {
            const next = new URLSearchParams(location.search)
            next.set('panel', 'search')
            next.set('snap', nextSnap)
            for (const field of ['markerId', 'lat', 'lng', 'title']) next.delete(field)
            void navigate(
                { pathname: location.pathname, search: next.toString(), hash: location.hash },
                { replace: true, state: null },
            )
        },
        [location.hash, location.pathname, location.search, navigate],
    )
    const [search, setSearch] = useState('')
    const updateSearch = (value: string) => {
        if (browse) {
            browse.setSearch(value)
            if (mobile && (snap !== 'full' || panel !== 'search')) showMobileSearch('full')
        } else setSearch(value)
    }
    const onMic = () => {
        if (mobile && (snap !== 'full' || panel !== 'search')) showMobileSearch('full')
    }
    const onVoiceChange = useCallback((next: VoiceSearchState) => {
        setVoice(next.active || next.finishing)
    }, [])
    const nearbyCategory = params.get('nearbyCategory')
    const requestedCategory =
        nearbyCategory === 'baby_room' || nearbyCategory === 'friendly_clinic'
            ? nearbyCategory
            : nearbyCategory === 'accessible_toilet'
              ? nearbyCategory
              : preferences.category
    useEffect(() => {
        // Also initialize a direct Nearby URL once the map has a real center.
        if (panel !== 'nearby' || !browse) return
        if (browse.nearby?.category !== requestedCategory || browse.mode === 'search')
            browse.chooseCategory(requestedCategory)
        else if (browse.mode === 'cluster') browse.showCluster(null)
    }, [panel, browse, requestedCategory])
    const showNearby = (category: MarkerCategory, focusId: string) => {
        browse?.chooseCategory(category)
        open('nearby', focusId, false, undefined, { nearbyCategory: category })
    }
    const chooseCategory = (category: 'toilet' | 'nursing' | 'medical') => {
        showNearby(
            (
                {
                    toilet: 'accessible_toilet',
                    nursing: 'baby_room',
                    medical: 'friendly_clinic',
                } as const
            )[category],
            `${mobile ? 'mobile' : 'desktop'}-nearby-${category}`,
        )
    }
    const selectPlace = useCallback(
        (place: Marker, focusId: string) => {
            open('details', focusId, false, String(place.id))
        },
        [open],
    )
    const [bookmarksSearch, setBookmarksSearch] = useState('')
    const [contributionDraft, setContributionDraft] =
        useState<ContributionDraft>(emptyContributionDraft)
    const [contributionPoint, setContributionPoint] = useState<{ lat: number; lng: number } | null>(
        null,
    )
    const selectPoint = useCallback(
        (point: { lat: number; lng: number } | null) => {
            if (contributor && point) contributor.setPoint(point)
            else setContributionPoint(point)
            open('contribute-form', mobile ? 'mobile-contribute' : 'nav-contribute')
        },
        [open, contributor, mobile],
    )
    const startContribution = (phone: boolean) => {
        if (contributor) {
            if (!contributor.beginCreate(browse?.language ?? 'en')) return
            const current = contributor.getSnapshot()
            open(
                current.phase !== 'draft' ? 'contribute-form' : 'contribute',
                phone ? 'mobile-contribute' : 'nav-contribute',
            )
        } else {
            setContributionPoint(null)
            open('contribute', phone ? 'mobile-contribute' : 'nav-contribute')
        }
    }
    const [editNotice, setEditNotice] = useState<string | null>(null)
    useEffect(() => setEditNotice(null), [location.key, session.scope])
    const editPlace = () => {
        if (!contributor || !browse?.detail) return
        const marker = browse.detail
        const openEdit = (source: typeof marker) => {
            if (contributor.beginEdit(source))
                open('contribute-form', mobile ? 'mobile-place-edit' : 'desktop-place-edit')
        }
        if (marker.contentLanguage === 'zh') {
            openEdit(marker)
            return
        }
        const route = location.key
        // Never seed the Chinese contribution form with a translated English view.
        accountFlow?.requireLogin((scope) => {
            setEditNotice('Loading places…')
            void session
                .store!.runPrivate(scope, (signal) =>
                    readAccountPlace(String(marker.id), 'zh', signal),
                )
                .then((source) => {
                    if (activeRoute.current !== route) return
                    setEditNotice(null)
                    openEdit(source)
                })
                .catch(() => {
                    if (activeRoute.current === route && session.store!.isCurrent(scope))
                        setEditNotice('This place is unavailable.')
                })
        })
    }
    const submitContribution = (resendUnconfirmed = false) => {
        if (!contributor || !accountFlow) return
        const current = contributor.getSnapshot(),
            key = location.key
        try {
            if (current.phase === 'draft') {
                draftText(current.draft, current.language)
                if (!current.base) checkPoint(current.point)
            }
        } catch (error) {
            contributor.report(error instanceof Error ? error.message : 'Check the form.')
            return
        }
        accountFlow.requireLogin((scope) => {
            if (key === activeRoute.current && current.round === contributor.getSnapshot().round)
                void contributor.submit(scope, resendUnconfirmed)
        })
    }
    const contribution = {
        draft: contributionState?.draft ?? contributionDraft,
        onChange: contributor?.change ?? setContributionDraft,
        point: contributionState?.point ?? contributionPoint,
        close,
        state: contributionState,
        onSubmit: contributor ? submitContribution : undefined,
        onCopyDraft: contributor?.copyConflictedDraft,
        onPhotos: contributor ? (files: File[]) => void contributor.addPhotos(files) : undefined,
        onRemovePhoto: contributor
            ? (index: number) => void contributor.removePhoto(index)
            : undefined,
        onPhoto: contributor
            ? (file: File | null) => {
                  void contributor.photo(file)
              }
            : undefined,
        onView: () => {
            const saved = contributor?.getSnapshot().saved
            if (saved) {
                selectPlace(saved, 'nav-contribute')
                browse?.focusPoint(saved)
            }
        },
        onOpenDrafts:
            !sample && session.user && accountFlow ? () => accountFlow.open('created') : undefined,
    }
    const handlePlaceSelect = useCallback(
        (place: Marker, focusId: string) => {
            if (picking) selectPoint({ lat: place.lat, lng: place.lng })
            else selectPlace(place, focusId)
        },
        [picking, selectPoint, selectPlace],
    )
    const showCluster = browse?.showCluster
    const handleClusterSelect = useCallback(
        (ids: number[]) => {
            if (picking) return
            showCluster?.(ids)
            if (mobile) showMobileSearch('full')
            else open('search', 'nav-search')
        },
        [picking, showCluster, mobile, showMobileSearch, open],
    )
    const showFilterBar =
        !sample &&
        !!browse &&
        !picking &&
        !(mobile && (snap === 'full' || panel === 'details' || contributionOpen))
    const firstFilterChipRef = useRef<HTMLButtonElement>(null)
    const [filterAnnouncement, setFilterAnnouncement] = useState('')
    const announcedFilterId = useRef(0)
    useEffect(() => {
        const event = browse?.filterEvent
        if (!event || event.id === announcedFilterId.current) return
        if (browse.state.pending || browse.isPlaceholder) return
        announcedFilterId.current = event.id
        if (event.kind === 'clear' || !browse.hasActiveFilters) {
            setFilterAnnouncement(ui.text('Filters cleared'))
        } else {
            const visibleCount =
                browse.mode === 'map' && browse.view
                    ? browse.markers.filter((marker) =>
                          browse.view!.bounds.some(
                              (box) =>
                                  marker.lat >= box.minLat &&
                                  marker.lat <= box.maxLat &&
                                  marker.lng >= box.minLng &&
                                  marker.lng <= box.maxLng,
                          ),
                      ).length
                    : browse.markers.length
            setFilterAnnouncement(
                ui.text('Showing {count} matching places', { count: visibleCount }),
            )
        }
    }, [
        browse?.filterEvent,
        browse?.state.pending,
        browse?.isPlaceholder,
        browse?.hasActiveFilters,
        browse?.mode,
        browse?.view,
        browse?.markers,
        ui,
    ])
    const skipToSearch = (event: React.MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault()
        if (mobile) {
            const focusMobileTarget = () => {
                const target =
                    document.getElementById('mobile-search-input') ??
                    document.querySelector<HTMLElement>(
                        '.mobile-sheet input:not([disabled]):not([type="hidden"])',
                    ) ??
                    document.querySelector<HTMLElement>('.mobile-sheet h1[tabindex="-1"]') ??
                    document.querySelector<HTMLElement>('.mobile-sheet h2[tabindex="-1"]')
                target?.focus({ preventScroll: true })
            }
            if (snap === 'collapsed') {
                setSnap('half')
                requestAnimationFrame(focusMobileTarget)
            } else {
                focusMobileTarget()
            }
            return
        }
        if (panel === 'initial') {
            open('search', 'nav-search')
            requestAnimationFrame(() =>
                document.getElementById('desktop-search-input')?.focus({ preventScroll: true }),
            )
        } else {
            const panelEl = document.querySelector<HTMLElement>('.desktop-panel')
            const target =
                panelEl?.querySelector<HTMLElement>('input:not([disabled]):not([type="hidden"])') ??
                panelEl?.querySelector<HTMLElement>('h2[tabindex="-1"]') ??
                panelEl?.querySelector<HTMLElement>('h1[tabindex="-1"]') ??
                panelEl
            target?.focus({ preventScroll: true })
        }
    }
    const skipToControls = (event: React.MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault()
        const focusControl = () => {
            const target =
                (picking
                    ? document.querySelector<HTMLElement>('.contribution-pick-center')
                    : null) ?? document.getElementById('map-source')
            target?.focus({ preventScroll: true })
        }
        if (mobile && sheetTop < 142) {
            const nextParams = new URLSearchParams(location.search)
            for (const field of ['panel', 'markerId', 'nearbyCategory']) nextParams.delete(field)
            nextParams.set(mobileFixture ? 'screen' : 'snap', 'collapsed')
            void navigate(
                { pathname: location.pathname, search: nextParams.toString(), hash: location.hash },
                { replace: true, state: null },
            )
            requestAnimationFrame(focusControl)
            return
        }
        focusControl()
    }
    const politeNotices: {
        key: string
        message: string
        onRetry?: (() => void) | undefined
        autoDismissMs?: number | undefined
    }[] = []
    if (editNotice) politeNotices.push({ key: `edit:${editNotice}`, message: editNotice })
    if (sourceFailure) {
        politeNotices.push({
            key: `source:${sourceFailure.id}`,
            message: sourceFailure.exhausted
                ? 'Map sources are unavailable. Check your connection and try again.'
                : ui.text('Map could not load. Switched to {source}.', {
                      source: mapSourceNames[preferences.source],
                  }),
            onRetry: sourceFailure.exhausted ? retrySource : undefined,
        })
    }
    if (browse && (browse.location.error || browse.location.pending)) {
        politeNotices.push({
            key: browse.location.pending
                ? 'locating'
                : `${browse.location.errorId}:${browse.location.error}`,
            message: browse.location.pending ? 'Finding your location…' : browse.location.error!,
            onRetry:
                !browse.location.pending && browse.location.error
                    ? () => browse.location.locate()
                    : undefined,
            autoDismissMs:
                !browse.location.pending && browse.location.automaticError ? 6000 : undefined,
        })
    }
    if (browse?.state.loading) {
        politeNotices.push({ key: 'places-loading', message: 'Loading places…' })
    }
    if (browse && (browse.state.error || browse.detailState.error)) {
        politeNotices.push({
            key: `places:${browse.detailState.error || browse.state.error}`,
            message: (browse.detailState.error || browse.state.error)!,
            onRetry: browse.detailState.error
                ? browse.detailState.retryable === false
                    ? undefined
                    : browse.detailState.retry
                : browse.state.retry,
        })
    }
    const [dismissedNotices, setDismissedNotices] = useState<ReadonlySet<string>>(() => new Set())
    const activeNoticeKeys = politeNotices.map((notice) => notice.key).join('\0')
    useEffect(() => {
        const active = new Set(activeNoticeKeys ? activeNoticeKeys.split('\0') : [])
        setDismissedNotices((previous) => {
            if (!previous.size) return previous
            let changed = false
            const next = new Set<string>()
            for (const key of previous) {
                if (active.has(key)) next.add(key)
                else changed = true
            }
            return changed ? next : previous
        })
    }, [activeNoticeKeys])
    const visiblePoliteNotices = politeNotices.filter((notice) => !dismissedNotices.has(notice.key))
    const dismissPoliteNotice = useCallback((key: string) => {
        setDismissedNotices((previous) => {
            if (previous.has(key)) return previous
            const next = new Set(previous)
            next.add(key)
            return next
        })
    }, [])
    const filterBarRef = useRef<HTMLDivElement>(null)
    const noticesRef = useRef<HTMLDivElement>(null)
    const [overlayMetrics, setOverlayMetrics] = useState<{
        filterHeight: number | null
        noticesClearance: string | null
    }>({ filterHeight: null, noticesClearance: '0px' })
    useLayoutEffect(() => {
        const sync = () => {
            const filterEl = filterBarRef.current
            const noticesEl = noticesRef.current
            const measuredFilter = filterEl ? Math.ceil(filterEl.getBoundingClientRect().height) : 0
            const filterHeight = measuredFilter > 0 ? measuredFilter : filterEl ? null : 0
            const measuredNotices = noticesEl
                ? Math.ceil(noticesEl.getBoundingClientRect().height)
                : 0
            const hasVisibleNotice = Boolean(noticesEl?.firstElementChild)
            const noticesClearance =
                measuredNotices > 0 ? `${measuredNotices + 28}px` : hasVisibleNotice ? null : '0px'
            setOverlayMetrics((previous) =>
                previous.filterHeight === filterHeight &&
                previous.noticesClearance === noticesClearance
                    ? previous
                    : { filterHeight, noticesClearance },
            )
        }
        sync()
        const cleanups: (() => void)[] = []
        if (typeof ResizeObserver !== 'undefined') {
            const resizeObserver = new ResizeObserver(sync)
            if (filterBarRef.current) resizeObserver.observe(filterBarRef.current)
            if (noticesRef.current) resizeObserver.observe(noticesRef.current)
            cleanups.push(() => resizeObserver.disconnect())
        }
        if (typeof MutationObserver !== 'undefined' && noticesRef.current) {
            const mutationObserver = new MutationObserver(sync)
            mutationObserver.observe(noticesRef.current, { childList: true, subtree: true })
            cleanups.push(() => mutationObserver.disconnect())
        }
        return () => {
            for (const stop of cleanups) stop()
        }
    }, [
        showFilterBar,
        mobile,
        hasDesktopPanel,
        snap,
        panel,
        browse?.hasActiveFilters,
        browse?.canSearchNearbyHere,
        sessionNotice,
        editNotice,
        sourceFailure,
        browse?.location.error,
        browse?.location.pending,
        browse?.state.loading,
        browse?.state.error,
        browse?.detailState.error,
    ])
    const shellStyle = {
        ...(mobile ? { '--sheet-height': `${sheetHeight}px` } : {}),
        ...(overlayMetrics.filterHeight !== null
            ? { '--map-filter-bar-height': `${overlayMetrics.filterHeight}px` }
            : {}),
        ...(overlayMetrics.noticesClearance !== null
            ? { '--map-notices-clearance': overlayMetrics.noticesClearance }
            : {}),
    } as CSSProperties
    return (
        <main
            lang={ui.language}
            id="map-shell"
            tabIndex={-1}
            className="map-shell"
            data-panel={panel}
            data-has-panel={hasDesktopPanel}
            data-mobile={mobile}
            data-snap={snap}
            style={Object.keys(shellStyle).length ? shellStyle : undefined}
        >
            <div className="skip-links">
                <a
                    className="skip-link"
                    href={mobile ? '#mobile-search-input' : '#desktop-search-input'}
                    onClick={skipToSearch}
                >
                    {ui.text('Skip to search and places')}
                </a>
                <a className="skip-link" href="#map-source" onClick={skipToControls}>
                    {ui.text('Skip to map controls')}
                </a>
            </div>
            {sample ? (
                <div
                    className="design-map"
                    aria-hidden={!picking || undefined}
                    role={picking ? 'button' : undefined}
                    tabIndex={picking ? 0 : undefined}
                    aria-label={
                        picking ? 'Choose contribution location in design preview' : undefined
                    }
                    onClick={picking ? () => selectPoint(null) : undefined}
                    onKeyDown={
                        picking
                            ? (event) => {
                                  if (event.key === 'Enter' || event.key === ' ') {
                                      event.preventDefault()
                                      selectPoint(null)
                                  }
                              }
                            : undefined
                    }
                >
                    {mobile ? (
                        <div className="mobile-map-crop">
                            <img className="mobile-map-image" src={sample.maps.mobile} alt="" />
                        </div>
                    ) : (
                        <img className="desktop-map-image" src={sample.maps.desktop} alt="" />
                    )}
                    {((!mobile && (panel === 'initial' || panel === 'details')) ||
                        (mobile && snap !== 'full')) && (
                        <img
                            className={mobile ? 'mobile-pin' : 'desktop-pin'}
                            src={mobile ? sample.maps.mobilePin : sample.maps.desktopPin}
                            alt=""
                        />
                    )}
                    {panel === 'details' && (
                        <img
                            className={mobile ? 'mobile-place-pin' : 'desktop-place-pin'}
                            src={mobile ? sample.maps.mobilePlace : sample.maps.desktopPlace}
                            alt=""
                        />
                    )}
                </div>
            ) : (
                <MapSurface
                    onMap={onMap}
                    onPick={picking ? selectPoint : undefined}
                    places={
                        browse
                            ? {
                                  markers: browse.markers,
                                  selected: browse.detail,
                                  sharedTarget:
                                      contributionOpen && contributionState?.point
                                          ? {
                                                ...contributionState.point,
                                                title: ui.text('Contribution location'),
                                                showLabel: false,
                                            }
                                          : sharedTarget,
                                  position: browse.location.position,
                                  focus: browse.focus,
                                  onView: browse.onView,
                                  onSelect: handlePlaceSelect,
                                  onCluster: handleClusterSelect,
                                  openNowOnly: browse.openNowOnly,
                                  padding: {
                                      left: mobile ? 16 : hasDesktopPanel ? 596 : 256,
                                      right: mobile ? 64 : 80,
                                      top: mobile
                                          ? Math.max(56, (overlayMetrics.filterHeight ?? 52) + 16)
                                          : Math.max(76, (overlayMetrics.filterHeight ?? 52) + 28),
                                      bottom: mobile ? sheetHeight + 16 : 44,
                                  },
                              }
                            : undefined
                    }
                />
            )}
            {!mobile && (
                <aside className="desktop-nav" aria-label={ui.text('Main navigation')}>
                    <div className="desktop-nav-header">
                        <div className="desktop-logo">{ui.text('Lycoris Maps')}</div>
                        <p className="desktop-tagline">{ui.text('Accessible places map')}</p>
                    </div>
                    <nav>
                        {navigation
                            .filter((item) => item.panel !== 'bookmarks' || showBookmarks)
                            .map((item) => {
                                const isActive =
                                    panel === item.panel ||
                                    (panel === 'nearby' && item.panel === 'search') ||
                                    (panel === 'contribute-form' && item.panel === 'contribute')
                                return (
                                    <DesignButton
                                        key={item.panel}
                                        id={`nav-${item.panel}`}
                                        className={`nav-row ${isActive ? 'selected' : ''}`}
                                        aria-current={isActive ? 'page' : undefined}
                                        onClick={() => {
                                            if (item.panel === 'contribute') {
                                                startContribution(false)
                                                return
                                            }
                                            if (item.panel === 'search') browse?.clearResults()
                                            open(item.panel, `nav-${item.panel}`)
                                        }}
                                    >
                                        <FigmaIcon name={item.icon} />
                                        <span>
                                            {panel === 'settings' && item.panel === 'bookmarks'
                                                ? ui.text('Bookmarks')
                                                : ui.message(item.label)}
                                        </span>
                                    </DesignButton>
                                )
                            })}
                    </nav>
                    <div className="desktop-nav-footer">
                        {!sample && (
                            <div className="quick-utilities">
                                <DesignButton
                                    className="quick-utility-pill"
                                    aria-label={`${ui.text('Switch language')}: ${ui.language === 'zh' ? 'EN' : '中文'}`}
                                    onClick={toggleLanguage}
                                >
                                    <GlobeIcon size={16} />
                                    <span>{ui.language === 'zh' ? 'EN' : '中文'}</span>
                                </DesignButton>
                                <DesignButton
                                    className="quick-utility-pill"
                                    aria-label={ui.text('High contrast mode')}
                                    aria-pressed={preferences.highContrast}
                                    onClick={toggleHighContrast}
                                >
                                    <ContrastIcon size={16} />
                                    <span>{ui.text('High contrast')}</span>
                                </DesignButton>
                            </div>
                        )}
                        {!sample ? (
                            <AccountEntry />
                        ) : (
                            <div className="desktop-account">
                                <span className="account-avatar" />
                                <div>
                                    <div className="account-name">{sample.account.name}</div>
                                    <div className="account-handle">{sample.account.handle}</div>
                                </div>
                                <IconButton
                                    className="account-more"
                                    icon="accountMore"
                                    label="Account menu"
                                    available={false}
                                />
                            </div>
                        )}
                    </div>
                </aside>
            )}
            {!mobile && (
                <DesktopPanel
                    panel={panel}
                    sample={sample}
                    search={browse?.search ?? search}
                    setSearch={updateSearch}
                    bookmarksSearch={bookmarksSearch}
                    setBookmarksSearch={setBookmarksSearch}
                    open={open}
                    close={close}
                    contribution={contribution}
                    browse={browse}
                    selectPlace={selectPlace}
                    chooseCategory={browse ? chooseCategory : undefined}
                    editPlace={
                        contributor && !contributionBusy(contributionState!.phase)
                            ? editPlace
                            : undefined
                    }
                />
            )}
            {showFilterBar && browse && (
                <div
                    ref={filterBarRef}
                    className="map-filter-bar"
                    role="group"
                    aria-label={ui.text('Filter map places')}
                >
                    {mapFilterCategories.map(({ category, label, ariaLabel, badge }, index) => {
                        const pressed = browse.categoryFilters.includes(category)
                        return (
                            <DesignButton
                                key={category}
                                ref={index === 0 ? firstFilterChipRef : undefined}
                                className={`map-filter-chip chip-${badge}`}
                                aria-label={ui.text(ariaLabel)}
                                aria-pressed={pressed}
                                onClick={() => browse.toggleCategoryFilter(category)}
                            >
                                {pressed && <CheckIcon size={14} />}
                                {badge === 'toilet' ? (
                                    <WheelchairIcon size={16} />
                                ) : badge === 'nursing' ? (
                                    <NursingIcon size={16} />
                                ) : (
                                    <MedicalCrossIcon size={16} />
                                )}
                                <span>{ui.text(label)}</span>
                            </DesignButton>
                        )
                    })}
                    <DesignButton
                        className="map-filter-chip chip-open-now"
                        aria-label={ui.text('Filter: Open now')}
                        aria-pressed={browse.openNowOnly}
                        onClick={browse.toggleOpenNow}
                    >
                        {browse.openNowOnly && <CheckIcon size={14} />}
                        <ClockIcon size={16} />
                        <span>{ui.text('Open now')}</span>
                    </DesignButton>
                    {browse.hasActiveFilters && (
                        <DesignButton
                            className="map-filter-chip chip-clear"
                            onClick={() => {
                                browse.clearFilters()
                                firstFilterChipRef.current?.focus()
                                firstFilterChipRef.current?.scrollIntoView?.({
                                    inline: 'nearest',
                                    block: 'nearest',
                                })
                            }}
                        >
                            <span>{ui.text('Clear filters')}</span>
                        </DesignButton>
                    )}
                    {browse.canSearchNearbyHere && (
                        <DesignButton
                            className="map-filter-chip chip-search-area"
                            onClick={() => {
                                browse.refreshNearbyHere()
                                firstFilterChipRef.current?.focus()
                                firstFilterChipRef.current?.scrollIntoView?.({
                                    inline: 'nearest',
                                    block: 'nearest',
                                })
                            }}
                        >
                            <span>{ui.text('Search this area')}</span>
                        </DesignButton>
                    )}
                </div>
            )}
            <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
                {filterAnnouncement}
            </div>
            <div
                className="sr-only"
                data-live-region="session"
                aria-live="assertive"
                aria-atomic="true"
            >
                {sessionNotice ? ui.message(sessionNotice) : ''}
            </div>
            <div
                className="sr-only"
                data-live-region="notices"
                role="status"
                aria-live="polite"
                aria-atomic="true"
            >
                {visiblePoliteNotices.map((notice) => ui.message(notice.message)).join(' ')}
            </div>
            {mobile && !picking && (
                <MobileSheet
                    showBookmarks={showBookmarks}
                    snap={snap}
                    setSnap={setSnap}
                    detail={panel === 'details'}
                    sample={sample}
                    search={browse?.search ?? search}
                    setSearch={updateSearch}
                    voice={voice}
                    onMic={onMic}
                    onVoiceChange={onVoiceChange}
                    openDetails={(focusId) => open('details', focusId)}
                    close={close}
                    height={sheetHeight}
                    halfHeight={halfSheetHeight}
                    fullHeight={fullSheetHeight}
                    onDetailHeight={setDetailHeight}
                    onMenuHeight={setMenuHeight}
                    onNearbyHeight={setNearbyHeight}
                    contribution={contributionOpen ? contribution : undefined}
                    browse={browse}
                    selectPlace={selectPlace}
                    chooseCategory={browse ? chooseCategory : undefined}
                    editPlace={
                        contributor && !contributionBusy(contributionState!.phase)
                            ? editPlace
                            : undefined
                    }
                    onToggleLanguage={!sample ? toggleLanguage : undefined}
                    highContrast={preferences.highContrast}
                    onToggleHighContrast={!sample ? toggleHighContrast : undefined}
                    secondaryLabel={
                        isSettingsPanel(panel)
                            ? settingsTitles[panel]
                            : panel === 'nearby'
                              ? 'Nearby'
                              : 'Bookmarks'
                    }
                    secondary={
                        isSettingsPanel(panel) ? (
                            <SettingsContent panel={panel} mobile />
                        ) : panel === 'nearby' && browse ? (
                            <NearbyResults browse={browse} onSelect={selectPlace} mobile />
                        ) : panel === 'bookmarks' && browse && !sample ? (
                            <BookmarksPanel browse={browse} onSelect={selectPlace} mobile />
                        ) : undefined
                    }
                    openBookmarks={
                        !sample
                            ? () =>
                                  accountFlow?.requireLogin(() =>
                                      open('bookmarks', 'mobile-account'),
                                  )
                            : undefined
                    }
                />
            )}
            <div className="map-tools top-tools" inert={mobile && sheetTop < 142}>
                <MapSourcePicker mobile={mobile} resetKey={`${panel}:${snap}`} />
                <IconButton
                    icon={mobile ? 'mobileDirection' : 'direction'}
                    size={20}
                    label="Locate me"
                    available={!!browse && !browse.location.pending}
                    aria-busy={browse?.location.pending || undefined}
                    onClick={() => browse?.location.locate()}
                />
            </div>
            {mobile ? (
                <div className="map-tools mobile-tools" inert={sheetTop < 240}>
                    <IconButton
                        id="mobile-nearby"
                        icon="radar"
                        size={20}
                        label="Find nearby"
                        available={!!browse}
                        onClick={() => {
                            showNearby(preferences.category, 'mobile-nearby')
                        }}
                    />
                    <IconButton
                        id="mobile-contribute"
                        icon="mobileContribute"
                        size={20}
                        label="Contribute"
                        onClick={() => {
                            startContribution(true)
                        }}
                    />
                </div>
            ) : (
                <div className="map-tools zoom-tools">
                    <DesignButton
                        aria-label={ui.text('Zoom in')}
                        onClick={() => map.current?.zoomIn()}
                        available={!sample}
                    >
                        <PlusIcon size={20} />
                    </DesignButton>
                    <DesignButton
                        aria-label={ui.text('Zoom out')}
                        onClick={() => map.current?.zoomOut()}
                        available={!sample}
                    >
                        <MinusIcon size={20} />
                    </DesignButton>
                </div>
            )}
            {picking && (
                <div className="contribution-bar" role="region" aria-label={ui.text('Contribute')}>
                    <div className="contribution-bar-lead" role="status">
                        <FigmaIcon name="info" size={20} />
                        <span>{ui.text('Click on the map to add points.')}</span>
                    </div>
                    <div className="contribution-bar-actions">
                        <DesignButton
                            className="contribution-pick-center"
                            onClick={() => {
                                const center = map.current?.getCenter().wrap()
                                selectPoint(center ? { lat: center.lat, lng: center.lng } : null)
                            }}
                        >
                            <CrosshairIcon size={16} />
                            <span>{ui.text('Choose map center')}</span>
                        </DesignButton>
                        {!sample && session.user && accountFlow && (
                            <DesignButton
                                className="contribution-open-drafts"
                                onClick={() => accountFlow.open('created')}
                            >
                                <span>{ui.text('My drafts & submissions')}</span>
                            </DesignButton>
                        )}
                        <IconButton
                            className="contribution-bar-close"
                            icon="close"
                            size={18}
                            label="Close contribution mode"
                            onClick={close}
                        />
                    </div>
                </div>
            )}
            <div ref={noticesRef} className="map-notices">
                {sessionNotice && (
                    <MapNotice
                        key={`session:${sessionNotice}`}
                        message={sessionNotice}
                        onDismiss={onDismissSessionNotice}
                    />
                )}
                {!sample && <HeadingPermission />}
                {visiblePoliteNotices.map((notice) => (
                    <MapNotice
                        key={notice.key}
                        message={notice.message}
                        onRetry={notice.onRetry}
                        autoDismissMs={notice.autoDismissMs}
                        onDismiss={() => dismissPoliteNotice(notice.key)}
                    />
                ))}
            </div>
        </main>
    )
}

function MapNotice({
    message,
    onRetry,
    autoDismissMs,
    onDismiss,
}: {
    message: string
    onRetry?: (() => void) | undefined
    autoDismissMs?: number | undefined
    onDismiss?: (() => void) | undefined
}) {
    const ui = useUi()
    const [dismissed, setDismissed] = useState(false)
    useEffect(() => {
        if (!autoDismissMs) return
        const timer = window.setTimeout(() => {
            setDismissed(true)
            onDismiss?.()
        }, autoDismissMs)
        return () => window.clearTimeout(timer)
    }, [autoDismissMs, onDismiss])
    if (dismissed) return null
    return (
        <div className="map-notice">
            <div className="map-notice-content">
                <span>{ui.message(message)}</span>
                {onRetry && (
                    <DesignButton className="map-notice-retry" onClick={onRetry}>
                        {ui.text('Try again')}
                    </DesignButton>
                )}
            </div>
            <IconButton
                className="map-notice-close"
                icon="close"
                size={16}
                label="Dismiss notification"
                onClick={() => {
                    setDismissed(true)
                    onDismiss?.()
                }}
            />
        </div>
    )
}
