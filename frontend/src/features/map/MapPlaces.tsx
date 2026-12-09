import { useEffect, useMemo, useRef } from 'react'
import { useMap } from 'react-leaflet'
import L from 'leaflet'
import type { Marker } from '@/shared/api/markers'
import positionPin from '@/assets/figma/map-position.svg'
import mobilePositionPin from '@/assets/figma/mobile-position.svg'
import { mapView, type MapFocus, type MapPadding, type MapView } from './viewport'
import type { LatLng } from './coords'
import { useDeviceHeading } from './useDeviceHeading'
import {
    COMPACT_MARKER_MAX_ZOOM,
    compactPlaceIcons,
    hitsPaintedMarkerShape,
    locationTargetIcon,
    placeCategoryZIndex,
    placeIcons,
    selectedPlaceIcons,
} from './placeIcons'
import { categoryLabels } from '@/features/places/model'
import { hoursStatusLabel, openingStatus, useOpeningClock } from '@/features/places/openingStatus'
import { useUi } from '@/shared/i18n/ui'
import './map-places.css'

const locationIcon = L.divIcon({
    className: 'map-location-marker',
    iconSize: [24, 24],
    iconAnchor: [12, 12],
    html: (() => {
        const content = document.createElement('span')
        for (const [src, className] of [
            [positionPin, 'location-desktop'],
            [mobilePositionPin, 'location-mobile'],
        ] as const) {
            const image = document.createElement('img')
            image.src = src
            image.className = className
            image.alt = ''
            content.append(image)
        }
        return content.outerHTML
    })(),
})
const EMPTY: readonly Marker[] = []
const DEFAULT_PADDING: MapPadding = { left: 0, right: 0, top: 0, bottom: 0 }
export type SharedTarget = LatLng & { title: string; showLabel?: boolean }
export type MapPlacesProps = {
    sharedTarget?: SharedTarget | undefined
    markers?: readonly Marker[] | undefined
    selected?: Marker | undefined
    position?: LatLng | null | undefined
    focus?: MapFocus | null | undefined
    padding?: MapPadding | undefined
    openNowOnly?: boolean | undefined
    onView?: ((view: MapView) => void) | undefined
    onSelect?: ((marker: Marker, focusId: string) => void) | undefined
    onCluster?: ((ids: number[]) => void) | undefined
}

export function MapPlaces({
    sharedTarget,
    markers = EMPTY,
    selected,
    position,
    focus,
    padding = DEFAULT_PADDING,
    openNowOnly = false,
    onView,
    onSelect,
}: MapPlacesProps) {
    const map = useMap()
    const ui = useUi()
    const hasTimedMarkers = useMemo(() => {
        const isTimed = (marker: Marker) =>
            Boolean(
                !marker.openingHoursNote?.trim() &&
                marker.openTimeStart &&
                marker.openTimeEnd &&
                marker.openTimeStart !== marker.openTimeEnd &&
                marker.hoursTimezone,
            )
        return (selected ? isTimed(selected) : false) || markers.some(isTimed)
    }, [markers, selected])
    const clockNow = useOpeningClock(hasTimedMarkers)
    const registry = useRef(new Map<string, L.Marker>())
    const prevLabelsRef = useRef<Map<number, string>>(new Map())
    const heading = useDeviceHeading(!!position)
    const { left, right, top, bottom } = padding
    const camera = useRef(padding)
    camera.current = padding
    const centerTarget = (point: LatLng, zoom: number) => {
        const p = camera.current
        const lng = point.lng + 360 * Math.round((map.getCenter().lng - point.lng) / 360)
        const center = map
            .project([point.lat, lng], zoom)
            .subtract(L.point((p.left - p.right) / 2, (p.top - p.bottom) / 2))
        map.setView(map.unproject(center, zoom), zoom, { animate: false })
    }
    const markerLabels = useMemo(() => {
        const labels = new Map<number, string>()
        const build = (marker: Marker, isSelected: boolean) => {
            const rawStatus = openingStatus(marker, clockNow)
            const status = hoursStatusLabel(rawStatus)
            const category = ui.message(categoryLabels[marker.category])
            const parts = [marker.title]
            if (category) parts.push(category)
            if (status) parts.push(ui.message(status))
            else if (openNowOnly && rawStatus === 'unknown') parts.push(ui.text('Hours unknown'))
            else if (openNowOnly && rawStatus === 'scheduled') parts.push(ui.text('Check hours'))
            if (isSelected) parts.push(ui.text('Selected'))
            return parts.join(', ')
        }
        for (const marker of markers) {
            labels.set(marker.id, build(marker, selected?.id === marker.id))
        }
        if (selected && !labels.has(selected.id)) {
            labels.set(selected.id, build(selected, true))
        }
        const previous = prevLabelsRef.current
        if (previous.size === labels.size) {
            let same = true
            for (const [id, label] of labels) {
                if (previous.get(id) !== label) {
                    same = false
                    break
                }
            }
            if (same) return previous
        }
        prevLabelsRef.current = labels
        return labels
    }, [markers, selected, ui, clockNow, openNowOnly])
    useEffect(() => {
        if (!onView) return
        const report = () => {
            const b = map.getBounds()
            onView(
                mapView(
                    b.getSouth(),
                    b.getNorth(),
                    b.getWest(),
                    b.getEast(),
                    map.getCenter(),
                    map.getZoom(),
                ),
            )
        }
        report()
        map.on('moveend zoomend resize', report)
        return () => {
            map.off('moveend zoomend resize', report)
        }
    }, [map, onView])
    useEffect(() => {
        const entries = registry.current
        return () => {
            entries.forEach((marker) => marker.remove())
            entries.clear()
        }
    }, [map])
    useEffect(() => {
        const render = () => {
            const b = map.getBounds()
            const view = mapView(
                b.getSouth(),
                b.getNorth(),
                b.getWest(),
                b.getEast(),
                map.getCenter(),
                map.getZoom(),
            )
            const desired = new Set<string>()
            const worldPoint = (point: LatLng): L.LatLngExpression => [
                point.lat,
                point.lng + 360 * Math.round((map.getCenter().lng - point.lng) / 360),
            ]
            const upsert = (
                key: string,
                point: LatLng,
                icon: L.Icon | L.DivIcon,
                title: string,
                action: ((event: L.LeafletMouseEvent) => void) | null,
                zIndex: number,
                ariaLabel: string = title,
                focusable = !!action,
            ) => {
                desired.add(key)
                let item = registry.current.get(key)
                if (!item) {
                    item = L.marker(worldPoint(point), {
                        icon,
                        title,
                        alt: ariaLabel,
                        keyboard: !!action,
                        autoPanOnFocus: false,
                        zIndexOffset: zIndex,
                    }).addTo(map)
                    registry.current.set(key, item)
                } else {
                    item.setLatLng(worldPoint(point))
                    if (item.options.icon !== icon) item.setIcon(icon)
                    item.setZIndexOffset(zIndex)
                }
                const element = item.getElement()
                if (element) {
                    element.id = `map-${key}`
                    element.title = title
                    element.setAttribute('aria-label', ariaLabel)
                    if (action) {
                        element.setAttribute('role', 'button')
                        element.tabIndex = focusable ? 0 : -1
                    } else if (!(element instanceof HTMLImageElement)) {
                        element.setAttribute('role', 'img')
                    }
                    if (element instanceof HTMLImageElement) element.alt = ariaLabel
                }
                item.off('click')
                if (action) item.on('click', action)
            }
            // Show every visible place pin individually without clustering/merging.
            // Use compact category dots at overview zooms to keep dense cities legible.
            const compact = view.zoom <= COMPACT_MARKER_MAX_ZOOM
            const iconSet = compact ? compactPlaceIcons : placeIcons
            const visiblePlaces: {
                key: string
                marker: Marker
                point: L.LatLngExpression
                zOffset: number
            }[] = []
            for (const marker of markers) {
                if (marker.id === selected?.id) continue
                const visible = view.bounds.some(
                    (box) =>
                        marker.lat >= box.minLat &&
                        marker.lat <= box.maxLat &&
                        marker.lng >= box.minLng &&
                        marker.lng <= box.maxLng,
                )
                if (!visible) continue
                const key = `place-${marker.id}`
                const zOffset = placeCategoryZIndex[marker.category]
                const markerPoint = worldPoint({ lat: marker.lat, lng: marker.lng })
                visiblePlaces.push({
                    key,
                    marker,
                    point: markerPoint,
                    zOffset,
                })
                const resolvePointerClick = (event: L.LeafletMouseEvent): Marker => {
                    const orig = event.originalEvent
                    const hasPointerCoords =
                        orig instanceof MouseEvent &&
                        (orig.clientX !== 0 || orig.clientY !== 0 || orig.detail > 0)
                    if (!hasPointerCoords) return marker
                    // Leaflet sets `event.containerPoint` to the marker's own anchor for marker
                    // clicks, so compute the true pointer coordinates from `originalEvent`.
                    const click = map.mouseEventToContainerPoint(orig)
                    // If the click hits the clicked marker's own painted shape, keep it so
                    // screen readers activating a focused lower pin always open that exact place.
                    const selfPos = map.latLngToContainerPoint(markerPoint)
                    if (
                        hitsPaintedMarkerShape(
                            marker.category,
                            compact,
                            click.x - selfPos.x,
                            click.y - selfPos.y,
                        )
                    ) {
                        return marker
                    }
                    let bestGlyph: {
                        marker: Marker
                        zScore: number
                        el: HTMLElement | undefined
                        distSq: number
                    } | null = null
                    let bestPadded: {
                        marker: Marker
                        distSq: number
                        zScore: number
                        el: HTMLElement | undefined
                    } | null = null
                    const isPaintedAfter = (
                        candidateEl: HTMLElement | undefined,
                        currentEl: HTMLElement | undefined,
                    ) =>
                        Boolean(
                            candidateEl &&
                            currentEl &&
                            (currentEl.compareDocumentPosition(candidateEl) &
                                Node.DOCUMENT_POSITION_FOLLOWING) !==
                                0,
                        )
                    for (const candidate of visiblePlaces) {
                        const pos = map.latLngToContainerPoint(candidate.point)
                        const dx = click.x - pos.x
                        const dy = click.y - pos.y
                        const inBox = compact
                            ? Math.abs(dx) <= 12 && Math.abs(dy) <= 12
                            : Math.abs(dx) <= 16 && dy >= -40 && dy <= 4
                        if (!inBox) continue
                        const distSq = dx * dx + dy * dy
                        // Match Leaflet's exact painted stacking order (`latLngToLayerPoint().round().y + zIndexOffset`),
                        // breaking exact z-index ties by marker-pane DOM paint order.
                        const zScore =
                            map.latLngToLayerPoint(candidate.point).round().y + candidate.zOffset
                        const el = registry.current.get(candidate.key)?.getElement()
                        if (hitsPaintedMarkerShape(candidate.marker.category, compact, dx, dy)) {
                            const higherPaint =
                                !bestGlyph ||
                                zScore > bestGlyph.zScore ||
                                (zScore === bestGlyph.zScore &&
                                    (isPaintedAfter(el, bestGlyph.el) ||
                                        (!isPaintedAfter(bestGlyph.el, el) &&
                                            distSq < bestGlyph.distSq)))
                            if (higherPaint) {
                                bestGlyph = { marker: candidate.marker, zScore, el, distSq }
                            }
                        } else if (compact) {
                            const closer =
                                !bestPadded ||
                                distSq < bestPadded.distSq ||
                                (distSq === bestPadded.distSq &&
                                    (zScore > bestPadded.zScore ||
                                        (zScore === bestPadded.zScore &&
                                            isPaintedAfter(el, bestPadded.el))))
                            if (closer) {
                                bestPadded = { marker: candidate.marker, distSq, zScore, el }
                            }
                        }
                    }
                    return bestGlyph?.marker ?? bestPadded?.marker ?? marker
                }
                upsert(
                    key,
                    { lat: marker.lat, lng: marker.lng },
                    iconSet[marker.category],
                    marker.title,
                    (event) => {
                        const target = resolvePointerClick(event)
                        onSelect?.(target, `map-place-${target.id}`)
                    },
                    zOffset,
                    markerLabels.get(marker.id) ?? marker.title,
                    // Skip hundreds of overview dot tab stops at zoomed-out levels; keep city/street pins tabbable.
                    !compact,
                )
            }
            if (selected)
                upsert(
                    `place-${selected.id}`,
                    selected,
                    selectedPlaceIcons[selected.category],
                    selected.title,
                    () => onSelect?.(selected, `map-place-${selected.id}`),
                    1000,
                    markerLabels.get(selected.id) ?? selected.title,
                )
            if (sharedTarget) {
                upsert(
                    'shared-location',
                    sharedTarget,
                    locationTargetIcon,
                    sharedTarget.title,
                    null,
                    1000,
                )
                const item = registry.current.get('shared-location')!
                const label = document.createElement('span')
                label.textContent = sharedTarget.title
                if (sharedTarget.showLabel === false) item.unbindTooltip()
                else if (item.getTooltip()) item.setTooltipContent(label)
                else
                    item.bindTooltip(label, {
                        permanent: true,
                        direction: 'top',
                        offset: [0, -36],
                        className: 'map-shared-label',
                    })
            }
            if (position)
                upsert(
                    'your-location',
                    position,
                    locationIcon,
                    ui.text('Your location'),
                    null,
                    1100,
                )
            for (const [key, item] of registry.current)
                if (!desired.has(key)) {
                    item.remove()
                    registry.current.delete(key)
                }
        }
        render()
        map.on('moveend zoomend', render)
        return () => {
            map.off('moveend zoomend', render)
        }
    }, [map, markers, markerLabels, selected, position, sharedTarget, onSelect, ui])
    useEffect(() => {
        const dot = registry.current.get('your-location')?.getElement()
        if (!dot) return
        dot.classList.toggle('has-heading', heading !== null)
        for (const image of dot.querySelectorAll('img')) {
            // North offsets of the two unmodified Figma exports.
            const offset = image.classList.contains('location-mobile') ? 316.25 : 163.113
            image.style.transform = heading === null ? '' : `rotate(${heading - offset}deg)`
        }
    }, [map, position, heading])
    const previousSelection = useRef<string | null>(null)
    const placeKey = selected ? `${selected.id}:${selected.lat}:${selected.lng}` : null
    const selection = useRef(selected)
    selection.current = selected
    useEffect(() => {
        const target = selection.current
        const changed = previousSelection.current !== placeKey
        previousSelection.current = placeKey
        if (!target) return
        centerTarget(target, changed ? Math.max(15, map.getZoom()) : map.getZoom())
    }, [map, placeKey, left, right, top, bottom])
    const requestedFocus = useRef(focus)
    requestedFocus.current = focus
    useEffect(() => {
        const target = requestedFocus.current
        if (!target) return
        const zoom = target.zoom ?? Math.max(14, map.getZoom())
        centerTarget(target.point, zoom)
        // The request key makes an explicit focus a one-shot camera action.
        // Padding changes alone are handled for selected places above.
    }, [map, focus?.key])
    return null
}
