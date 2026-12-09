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
it('transitions at literal zoom boundary 11 -> 10 -> 11 while managing overview tab stops and full selected pins', () => {
    const f = fixture()
    const toilet = syntheticPlace({
        id: 1,
        title: 'Central Restroom',
        category: 'accessible_toilet',
    })
    const nursing = syntheticPlace({ id: 2, title: 'Nursing Suite', category: 'baby_room' })
    const view = render(f.tree({ markers: [toilet, nursing], selected: toilet }))
    const selectedPin = view.container.querySelector<HTMLImageElement>('#map-place-1')!
    const otherPin = view.container.querySelector<HTMLImageElement>('#map-place-2')!

    // Literal zoom 11: full pictogram pins, tabbable in keyboard order.
    act(() => f.map().setView(toilet, 11, { animate: false }))
    otherPin.focus()
    expect(document.activeElement).toBe(otherPin)
    expect(otherPin).toHaveClass('map-place-pin')
    expect(otherPin).not.toHaveClass('map-place-dot')
    expect(otherPin.src).toBe(placeIcons.baby_room.options.iconUrl)
    expect(otherPin.tabIndex).toBe(0)
    expect(otherPin).toHaveAttribute('role', 'button')
    expect(otherPin).toHaveAttribute('aria-label', 'Nursing Suite, Nursing Rooms')
    expect(selectedPin).toHaveClass('map-place-pin', 'is-selected')
    expect(selectedPin.tabIndex).toBe(0)

    // Literal zoom 10: unselected switches to compact dot in place and drops out of tab order
    // so overview zoom does not flood keyboard navigation, while selected stays full & focusable.
    act(() => f.map().setView(toilet, 10, { animate: false }))
    expect(view.container.querySelector('#map-place-2')).toBe(otherPin)
    expect(otherPin).toHaveClass('map-place-dot')
    expect(otherPin).not.toHaveClass('map-place-pin')
    expect(otherPin.src).toBe(compactPlaceIcons.baby_room.options.iconUrl)
    expect(otherPin.style.width).toBe('24px')
    expect(otherPin.style.height).toBe('24px')
    expect(otherPin.tabIndex).toBe(-1)
    expect(otherPin).toHaveAttribute('role', 'button')
    expect(otherPin).toHaveAttribute('aria-label', 'Nursing Suite, Nursing Rooms')
    expect(selectedPin).toHaveClass('map-place-pin', 'is-selected')
    expect(selectedPin.tabIndex).toBe(0)

    // Literal zoom 11 again: transitions cleanly back to full pin and restores tabIndex=0.
    act(() => f.map().setView(toilet, 11, { animate: false }))
    expect(view.container.querySelector('#map-place-2')).toBe(otherPin)
    expect(otherPin).toHaveClass('map-place-pin')
    expect(otherPin.src).toBe(placeIcons.baby_room.options.iconUrl)
    expect(otherPin.tabIndex).toBe(0)
    expect(otherPin).toHaveAttribute('role', 'button')
    expect(otherPin).toHaveAttribute('aria-label', 'Nursing Suite, Nursing Rooms')

    // Unselecting at zoom 10 also switches that marker to its compact dot.
    act(() => f.map().setView(toilet, 10, { animate: false }))
    view.rerender(f.tree({ markers: [toilet, nursing] }))
    expect(selectedPin).toHaveClass('map-place-dot')
    expect(selectedPin.tabIndex).toBe(-1)
})

it('keeps rarer categories stacked above vertically offset accessible toilets at both z10 and z11', () => {
    const f = fixture()
    const base = { lat: 39.9042, lng: 116.4074 }
    const view = render(f.tree({ markers: [] }))
    const map = f.map()
    for (const zoom of [10, 11]) {
        act(() => map.setView(base, zoom, { animate: false }))
        const basePx = map.latLngToContainerPoint(base)
        // Offset the accessible toilet 11px south so Leaflet's Y-coordinate alone would put it above.
        const southLatLng = map.containerPointToLatLng([basePx.x, basePx.y + 11])
        const nursing = syntheticPlace({ id: 21, category: 'baby_room', ...base })
        const toilet = syntheticPlace({
            id: 22,
            category: 'accessible_toilet',
            lat: southLatLng.lat,
            lng: southLatLng.lng,
        })
        view.rerender(f.tree({ markers: [nursing, toilet] }))
        const nursingPin = view.container.querySelector<HTMLImageElement>('#map-place-21')!
        const toiletPin = view.container.querySelector<HTMLImageElement>('#map-place-22')!
        expect(Number(nursingPin.style.zIndex)).toBeGreaterThan(Number(toiletPin.style.zIndex))
    }
})

it('resolves compact dot clicks to the visible painted glyph when neighboring padded boxes overlap', () => {
    vi.useFakeTimers()
    try {
        const f = fixture(),
            select = vi.fn()
        const base = { lat: 39.9042, lng: 116.4074 }
        const view = render(f.tree({ markers: [], onSelect: select }))
        const map = f.map()
        act(() => map.setView(base, 10, { animate: false }))
        const basePx = map.latLngToContainerPoint(base)
        const eastLatLng = map.containerPointToLatLng([basePx.x + 11, basePx.y])
        const nursing = syntheticPlace({
            id: 31,
            title: 'Nursing Room',
            category: 'baby_room',
            ...base,
        })
        const toilet = syntheticPlace({
            id: 32,
            title: 'Toilet',
            category: 'accessible_toilet',
            lat: eastLatLng.lat,
            lng: eastLatLng.lng,
        })
        view.rerender(f.tree({ markers: [nursing, toilet], onSelect: select }))

        const nursingPin = view.container.querySelector<HTMLImageElement>('#map-place-31')!
        // Clicking the visible center of the toilet (11px east of nursing) lands inside the
        // higher-stacked nursing dot's 24x24 transparent padding; resolver must pick the toilet.
        fireEvent.click(nursingPin, { clientX: basePx.x + 11, clientY: basePx.y, detail: 1 })
        expect(select).toHaveBeenLastCalledWith(toilet, 'map-place-32')

        // Advance past Leaflet's 200ms simulated double-tap window between distinct single taps.
        vi.advanceTimersByTime(300)

        // Clicking the visible center of the nursing dot opens the nursing room.
        fireEvent.click(nursingPin, { clientX: basePx.x, clientY: basePx.y, detail: 1 })
        expect(select).toHaveBeenLastCalledWith(nursing, 'map-place-31')

        // Clicking empty outer corners of an isolated dot (1px inside each corner of the 24x24 target) still opens it.
        view.rerender(f.tree({ markers: [nursing], onSelect: select }))
        const isolatedPin = view.container.querySelector<HTMLImageElement>('#map-place-31')!
        expect(map.getZoom()).toBe(10)
        expect(isolatedPin).toHaveClass('map-place-dot')
        for (const [dx, dy] of [
            [-11, -11],
            [-11, 11],
            [11, -11],
            [11, 11],
        ] as const) {
            vi.advanceTimersByTime(300)
            select.mockClear()
            fireEvent.click(isolatedPin, {
                clientX: basePx.x + dx,
                clientY: basePx.y + dy,
                detail: 1,
            })
            expect(select).toHaveBeenCalledWith(nursing, 'map-place-31')
        }

        // Coincident compact dots: clicking top dot opens top dot, while screen-reader
        // center-click directly on a focused lower dot keeps that lower dot instead of redirecting.
        const toiletA = syntheticPlace({ id: 41, title: 'Toilet A', ...base })
        const toiletB = syntheticPlace({ id: 42, title: 'Toilet B', ...base })
        view.rerender(f.tree({ markers: [toiletA, toiletB], onSelect: select }))
        vi.advanceTimersByTime(300)
        select.mockClear()
        const topToilet = view.container.querySelector<HTMLImageElement>('#map-place-42')!
        fireEvent.click(topToilet, { clientX: basePx.x, clientY: basePx.y, detail: 1 })
        expect(select).toHaveBeenCalledWith(toiletB, 'map-place-42')

        vi.advanceTimersByTime(300)
        select.mockClear()
        const lowerToilet = view.container.querySelector<HTMLImageElement>('#map-place-41')!
        fireEvent.click(lowerToilet, { clientX: basePx.x, clientY: basePx.y, detail: 1 })
        expect(select).toHaveBeenCalledWith(toiletA, 'map-place-41')

        // At zoom 11, clicking a toilet's painted head through a higher-stacked nursing pin's transparent
        // lower-right corner (9px east, 20px south) opens the toilet rather than the nursing room.
        act(() => map.setView(base, 11, { animate: false }))
        const z11BasePx = map.latLngToContainerPoint(base)
        const seLatLng = map.containerPointToLatLng([z11BasePx.x + 9, z11BasePx.y + 20])
        const southEastToilet = syntheticPlace({
            id: 43,
            title: 'SE Toilet',
            category: 'accessible_toilet',
            lat: seLatLng.lat,
            lng: seLatLng.lng,
        })
        view.rerender(f.tree({ markers: [nursing, southEastToilet], onSelect: select }))
        vi.advanceTimersByTime(300)
        select.mockClear()
        const z11NursingPin = view.container.querySelector<HTMLImageElement>('#map-place-31')!
        fireEvent.click(z11NursingPin, {
            clientX: z11BasePx.x + 9,
            clientY: z11BasePx.y - 4,
            detail: 1,
        })
        expect(select).toHaveBeenCalledWith(southEastToilet, 'map-place-43')

        view.unmount()
    } finally {
        vi.useRealTimers()
    }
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
