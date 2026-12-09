import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Map as LeafletMap } from 'leaflet'
import { syntheticPlace } from '@/features/dev/placeFixtures'
import { MapSurface } from './MapSurface'
import type { MapPlacesProps } from './MapPlaces'
import { COMPACT_MARKER_MAX_ZOOM, compactPlaceIcons, placeIcons } from './placeIcons'
import { mapView } from './viewport'
import { viewportWindow } from './viewportWindow'
afterEach(cleanup)
function fixture() {
    let map: LeafletMap | null = null
    const onMap = (value: LeafletMap | null) => {
        map = value
    }
    const tree = (places: MapPlacesProps) => (
        <StrictMode>
            <MapSurface onMap={onMap} places={places} />
        </StrictMode>
    )
    return {
        tree,
        map: () => {
            if (!map) throw new Error('Map not ready')
            return map
        },
    }
}
it('keeps the real map and point DOM while title/isActive change with the same id/version', () => {
    const f = fixture(),
        place = syntheticPlace(),
        select = vi.fn()
    const view = render(f.tree({ markers: [place], onSelect: select }))
    const map = f.map(),
        pin = view.container.querySelector('#map-place-1')!
    expect(pin).toHaveAttribute('title', place.title)
    const changed = { ...place, title: 'Updated title', isActive: false }
    view.rerender(f.tree({ markers: [changed], onSelect: select }))
    expect(f.map()).toBe(map)
    expect(view.container.querySelector('#map-place-1')).toBe(pin)
    expect(pin).toHaveAttribute('aria-label', 'Updated title, Accessible Toilets')
    fireEvent.click(pin)
    expect(select).toHaveBeenCalledWith(changed, 'map-place-1')
    view.rerender(f.tree({ markers: [] }))
    expect(view.container.querySelector('#map-place-1')).toBeNull()
})
it('updates category colors in place and retains them for selected or detail-only markers', () => {
    const f = fixture()
    const categories = [
        'accessible_toilet',
        'baby_room',
        'friendly_clinic',
        'self_definition',
    ] as const
    const view = render(f.tree({ markers: [syntheticPlace()] }))
    const map = f.map()
    const pin = view.container.querySelector<HTMLImageElement>('#map-place-1')!
    const sources = new Set<string>()
    for (const category of categories) {
        const place = syntheticPlace({ category })
        view.rerender(f.tree({ markers: [place] }))
        const source = pin.src
        sources.add(source)
        view.rerender(f.tree({ markers: [place], selected: place }))
        expect(pin).toHaveClass('is-selected')
        expect(pin.src).not.toBe(source)
        const selectedSource = pin.src
        view.rerender(f.tree({ selected: place }))
        expect(view.container.querySelector('#map-place-1')).toBe(pin)
        expect(pin.src).toBe(selectedSource)
        expect(f.map()).toBe(map)
    }
    expect(sources.size).toBe(categories.length)
})
it.each(['baby_room', 'friendly_clinic'] as const)(
    'keeps a %s pin above a coincident legacy other pin at every zoom',
    (category) => {
        const f = fixture()
        const typed = syntheticPlace({ id: 133, category })
        const legacy = syntheticPlace({ id: 132, category: 'self_definition' })
        const view = render(f.tree({ markers: [typed, legacy] }))
        const pin = view.container.querySelector<HTMLImageElement>('#map-place-133')!
        const other = view.container.querySelector<HTMLImageElement>('#map-place-132')!
        for (let zoom = 19; zoom >= 0; zoom--) {
            act(() => f.map().setView(typed, zoom, { animate: false }))
            expect(view.container.querySelector('#map-place-133')).toBe(pin)
            const expectedSrc =
                zoom <= COMPACT_MARKER_MAX_ZOOM
                    ? compactPlaceIcons[category].options.iconUrl
                    : placeIcons[category].options.iconUrl
            expect(pin.src).toBe(expectedSrc)
            expect(pin.src).not.toBe(other.src)
            expect(Number(pin.style.zIndex)).toBeGreaterThan(Number(other.style.zIndex))
        }
        // Explicitly opening the legacy record still honestly uses its category.
        view.rerender(f.tree({ markers: [typed, legacy], selected: legacy }))
        expect(Number(other.style.zIndex)).toBeGreaterThan(Number(pin.style.zIndex))
    },
)
it('switches unselected places to compact dots at overview zooms while keeping selected pins full-size', () => {
    const f = fixture()
    const toilet = syntheticPlace({ id: 1, category: 'accessible_toilet' })
    const nursing = syntheticPlace({ id: 2, category: 'baby_room' })
    const view = render(f.tree({ markers: [toilet, nursing], selected: toilet }))
    const selectedPin = view.container.querySelector<HTMLImageElement>('#map-place-1')!
    const otherPin = view.container.querySelector<HTMLImageElement>('#map-place-2')!

    // City zoom (>= 11): both unselected and selected use full pins.
    act(() => f.map().setView(toilet, COMPACT_MARKER_MAX_ZOOM + 1, { animate: false }))
    expect(otherPin).toHaveClass('map-place-pin')
    expect(otherPin).not.toHaveClass('map-place-dot')
    expect(otherPin.src).toBe(placeIcons.baby_room.options.iconUrl)
    expect(selectedPin).toHaveClass('map-place-pin', 'is-selected')

    // Overview zoom (<= 10): unselected switches to compact dot in place; selected stays full pin.
    act(() => f.map().setView(toilet, COMPACT_MARKER_MAX_ZOOM, { animate: false }))
    expect(view.container.querySelector('#map-place-2')).toBe(otherPin)
    expect(otherPin).toHaveClass('map-place-dot')
    expect(otherPin).not.toHaveClass('map-place-pin')
    expect(otherPin.src).toBe(compactPlaceIcons.baby_room.options.iconUrl)
    expect(otherPin.style.width).toBe('24px')
    expect(otherPin.style.height).toBe('24px')
    expect(selectedPin).toHaveClass('map-place-pin', 'is-selected')
    expect(Number(otherPin.style.zIndex)).toBeGreaterThan(0)

    // Unselecting at overview zoom also switches that marker to its compact dot,
    // and rarer categories stack above coincident accessible toilets.
    view.rerender(f.tree({ markers: [toilet, nursing] }))
    expect(selectedPin).toHaveClass('map-place-dot')
    expect(Number(otherPin.style.zIndex)).toBeGreaterThan(Number(selectedPin.style.zIndex))
})
it('preserves user zoom when layout padding changes, keeping selection in the uncovered area', () => {
    const f = fixture(),
        selected = syntheticPlace()
    const view = render(
        f.tree({ selected, padding: { left: 256, right: 80, top: 64, bottom: 40 } }),
    )
    const map = f.map()
    act(() => {
        map.setZoom(12, { animate: false })
    })
    view.rerender(f.tree({ selected, padding: { left: 576, right: 80, top: 64, bottom: 40 } }))
    expect(f.map()).toBe(map)
    expect(map.getZoom()).toBe(12)
    const point = map.latLngToContainerPoint(selected)
    expect(point.x).toBeCloseTo((800 + 576 - 80) / 2, 0)
})
it('renders all nearby and coincident places individually without clustering at any zoom', () => {
    const f = fixture(),
        select = vi.fn()
    const markers = Array.from({ length: 12 }, (_, i) =>
        syntheticPlace({ id: i + 1, lat: 31.2304 + i * 0.00006 }),
    )
    const view = render(
        f.tree({
            markers,
            onSelect: select,
            padding: { left: 576, right: 80, top: 64, bottom: 40 },
        }),
    )
    for (const zoom of [4, 10, 15, 19]) {
        act(() => f.map().setZoom(zoom, { animate: false }))
        expect(view.container.querySelectorAll('.map-cluster-marker')).toHaveLength(0)
        for (const marker of markers) {
            expect(view.container.querySelector(`#map-place-${marker.id}`)).not.toBeNull()
        }
    }
    // Even coincident markers render individually without merging into a cluster.
    const coincident = markers.map((p) => ({ ...p, lat: markers[0]!.lat }))
    view.rerender(f.tree({ markers: coincident, onSelect: select }))
    expect(view.container.querySelectorAll('.map-cluster-marker')).toHaveLength(0)
    for (const marker of coincident) {
        expect(view.container.querySelector(`#map-place-${marker.id}`)).not.toBeNull()
    }
    fireEvent.click(view.container.querySelector('#map-place-1')!)
    expect(select).toHaveBeenCalledWith(coincident[0], 'map-place-1')
})
it('renders an escaped target label for old coordinate links', () => {
    const f = fixture()
    const view = render(
        f.tree({
            sharedTarget: { lat: 31.2304, lng: 121.4737, title: '<img src=x onerror=alert(1)>' },
        }),
    )
    expect(view.container.querySelector('#map-shared-location')).toHaveAttribute(
        'title',
        '<img src=x onerror=alert(1)>',
    )
    expect(view.container.querySelector('.map-shared-label')?.textContent).toBe(
        '<img src=x onerror=alert(1)>',
    )
    expect(view.container.querySelector('.map-shared-label img')).toBeNull()
})
it('reveals the original direction fan only for a compass reading without replacing map pins', () => {
    vi.useFakeTimers()
    const f = fixture(),
        point = { lat: 31.2304, lng: 121.4737 }
    const view = render(f.tree({ markers: [syntheticPlace()], position: point }))
    const pin = view.container.querySelector('#map-place-1')
    const dot = view.container.querySelector('#map-your-location')!
    expect(dot).not.toHaveClass('has-heading')
    act(() => {
        window.dispatchEvent(
            Object.assign(new Event('deviceorientationabsolute'), { alpha: 270, absolute: true }),
        )
        vi.advanceTimersByTime(20)
    })
    expect(dot).toHaveClass('has-heading')
    expect(dot.querySelector('img')!.style.transform).toContain('-73.113')
    expect(view.container.querySelector('#map-place-1')).toBe(pin)
    act(() => vi.advanceTimersByTime(10_020))
    expect(dot).toHaveClass('has-heading')
    view.unmount()
    vi.useRealTimers()
})

it('reuses the fetched window across a real Leaflet 15-to-14 zoom at Dandong latitude', () => {
    const f = fixture()
    render(f.tree({}))
    const map = f.map()
    const snapshot = () => {
        const b = map.getBounds()
        return mapView(
            b.getSouth(),
            b.getNorth(),
            b.getWest(),
            b.getEast(),
            map.getCenter(),
            map.getZoom(),
        )
    }
    act(() => map.setView([40.109309, 124.359705], 15, { animate: false }))
    const first = viewportWindow(null, snapshot())
    act(() => map.setZoom(14, { animate: false }))
    expect(viewportWindow(first, snapshot())).toBe(first)
})
