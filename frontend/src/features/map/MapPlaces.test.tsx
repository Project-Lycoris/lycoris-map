import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Map as LeafletMap } from 'leaflet'
import { syntheticPlace } from '@/features/dev/placeFixtures'
import { MapSurface } from './MapSurface'
import type { MapPlacesProps } from './MapPlaces'
import { placeIcons } from './placeIcons'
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
            expect(pin.src).toBe(placeIcons[category].options.iconUrl)
            expect(pin.src).not.toBe(other.src)
            expect(Number(pin.style.zIndex)).toBeGreaterThan(Number(other.style.zIndex))
        }
        // Explicitly opening the legacy record still honestly uses its category.
        view.rerender(f.tree({ markers: [typed, legacy], selected: legacy }))
        expect(Number(other.style.zIndex)).toBeGreaterThan(Number(pin.style.zIndex))
    },
)
it('keeps uniform teardrop pins at every zoom while gating overview tab stops at zoom 11', () => {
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

    // Zoom 11: full teardrop pins, tabbable in keyboard order.
    act(() => f.map().setView(toilet, 11, { animate: false }))
    otherPin.focus()
    expect(document.activeElement).toBe(otherPin)
    expect(otherPin).toHaveClass('map-place-pin')
    expect(otherPin.src).toBe(placeIcons.baby_room.options.iconUrl)
    expect(otherPin.tabIndex).toBe(0)
    expect(otherPin).toHaveAttribute('role', 'button')
    expect(otherPin).toHaveAttribute('aria-label', 'Nursing Suite, Nursing Rooms')
    expect(selectedPin).toHaveClass('map-place-pin', 'is-selected')
    expect(selectedPin.tabIndex).toBe(0)

    // Zoom 10 (and macro zoom 5): pin style stays the exact same teardrop while unselected drops
    // out of Tab order so overview zoom does not flood keyboard navigation.
    for (const macroZoom of [10, 5]) {
        act(() => f.map().setView(toilet, macroZoom, { animate: false }))
        expect(view.container.querySelector('#map-place-2')).toBe(otherPin)
        expect(otherPin).toHaveClass('map-place-pin')
        expect(otherPin.src).toBe(placeIcons.baby_room.options.iconUrl)
        expect(otherPin.style.width).toBe('32px')
        expect(otherPin.style.height).toBe('44px')
        expect(otherPin.tabIndex).toBe(-1)
        expect(otherPin).toHaveAttribute('role', 'button')
        expect(otherPin).toHaveAttribute('aria-label', 'Nursing Suite, Nursing Rooms')
        expect(selectedPin).toHaveClass('map-place-pin', 'is-selected')
        expect(selectedPin.tabIndex).toBe(0)
    }

    // Zoom 11 again: restores tabIndex=0 in place without recreating the DOM node.
    act(() => f.map().setView(toilet, 11, { animate: false }))
    expect(view.container.querySelector('#map-place-2')).toBe(otherPin)
    expect(otherPin).toHaveClass('map-place-pin')
    expect(otherPin.src).toBe(placeIcons.baby_room.options.iconUrl)
    expect(otherPin.tabIndex).toBe(0)

    // Unselecting at zoom 10 drops that pin out of Tab order while keeping the teardrop icon.
    act(() => f.map().setView(toilet, 10, { animate: false }))
    view.rerender(f.tree({ markers: [toilet, nursing] }))
    expect(selectedPin).toHaveClass('map-place-pin')
    expect(selectedPin.src).toBe(placeIcons.accessible_toilet.options.iconUrl)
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

it('resolves teardrop pin clicks accurately through transparent corners while preserving screen-reader activation', () => {
    vi.useFakeTimers()
    try {
        const f = fixture(),
            select = vi.fn()
        const base = { lat: 39.9042, lng: 116.4074 }
        const view = render(f.tree({ markers: [], onSelect: select }))
        const map = f.map()
        act(() => map.setView(base, 11, { animate: false }))
        const basePx = map.latLngToContainerPoint(base)
        const nursing = syntheticPlace({
            id: 31,
            title: 'Nursing Room',
            category: 'baby_room',
            ...base,
        })

        // Coincident teardrops: clicking top pin opens top pin, while screen-reader
        // center-click directly on a focused lower pin keeps that lower pin instead of redirecting.
        const toiletA = syntheticPlace({ id: 41, title: 'Toilet A', ...base })
        const toiletB = syntheticPlace({ id: 42, title: 'Toilet B', ...base })
        view.rerender(f.tree({ markers: [toiletA, toiletB], onSelect: select }))
        const topToilet = view.container.querySelector<HTMLImageElement>('#map-place-42')!
        fireEvent.click(topToilet, { clientX: basePx.x, clientY: basePx.y - 25, detail: 1 })
        expect(select).toHaveBeenCalledWith(toiletB, 'map-place-42')

        vi.advanceTimersByTime(300)
        select.mockClear()
        const lowerToilet = view.container.querySelector<HTMLImageElement>('#map-place-41')!
        fireEvent.click(lowerToilet, { clientX: basePx.x, clientY: basePx.y - 25, detail: 1 })
        expect(select).toHaveBeenCalledWith(toiletA, 'map-place-41')

        // Clicking a lower toilet's painted head through a higher-stacked nursing pin's transparent
        // lower-right corner (9px east, 4px north of nursing anchor) opens the toilet instead.
        const seLatLng = map.containerPointToLatLng([basePx.x + 9, basePx.y + 20])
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
        const nursingPin = view.container.querySelector<HTMLImageElement>('#map-place-31')!
        fireEvent.click(nursingPin, {
            clientX: basePx.x + 9,
            clientY: basePx.y - 4,
            detail: 1,
        })
        expect(select).toHaveBeenCalledWith(southEastToilet, 'map-place-43')

        // Clicking an isolated pin's outer corner still selects that pin.
        view.rerender(f.tree({ markers: [nursing], onSelect: select }))
        vi.advanceTimersByTime(300)
        select.mockClear()
        fireEvent.click(view.container.querySelector('#map-place-31')!, {
            clientX: basePx.x + 14,
            clientY: basePx.y - 2,
            detail: 1,
        })
        expect(select).toHaveBeenCalledWith(nursing, 'map-place-31')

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
