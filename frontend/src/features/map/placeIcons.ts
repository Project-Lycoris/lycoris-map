import L from 'leaflet'
import type { MarkerCategory } from '@/shared/query/keys'

/**
 * Only include unselected pins in keyboard Tab order at city/street zooms (>= 11)
 * so overview zoom does not force keyboard users through hundreds of tab stops.
 * Selected pins remain focusable at every zoom level.
 */
export const TABBABLE_MARKER_MIN_ZOOM = 11

/**
 * Stacking priority for overlapping/coincident pins: spaced by 64px (> tallest
 * 44px unselected pin) so rarer explicit categories stay visibly above nearby
 * accessible-toilet or legacy "other" pins even when offset vertically, while
 * remaining well below selected/target markers (zIndexOffset 1000).
 */
export const placeCategoryZIndex: Record<MarkerCategory, number> = {
    friendly_clinic: 192,
    baby_room: 128,
    accessible_toilet: 64,
    self_definition: 0,
}

/**
 * Tests whether a pointer offset `(dx, dy)` in CSS pixels relative to a
 * marker's Leaflet anchor `(16, 40)` falls on the painted 32x44 teardrop
 * silhouette (rather than its transparent lower corners).
 */
export function hitsPaintedMarkerShape(dx: number, dy: number): boolean {
    // Full 32x44 teardrop anchored at (16, 40): head centered at (0, -25.5) r=14,
    // tapering smoothly down to tip at (0, 1.5).
    const headDy = dy + 25.5
    if (dx * dx + headDy * headDy <= 14 * 14) return true
    if (dy >= -25.5 && dy <= 1.5) {
        const t = (dy + 25.5) / 27
        return Math.abs(dx) <= 14 * (1 - t) + 1.5
    }
    return false
}

// High-contrast, colorblind-safe pin palette paired with distinct interior symbols
// so facility categories never rely on hue alone (WCAG 1.4.1).
const palette: Record<MarkerCategory, { fill: string; symbol: string }> = {
    accessible_toilet: {
        fill: '#1D63DC',
        // Recognizable wheelchair pictogram
        symbol:
            '<circle cx="17.5" cy="9.5" r="2.1" fill="#FFFFFF"/>' +
            '<path d="M16.2 12.8h3.4l.9 4.2h2.3M16.2 12.8v4.3h4.2" stroke="#FFFFFF" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" fill="none"/>' +
            '<path d="M14.3 15.6a4.2 4.2 0 1 0 5.3 4.9" stroke="#FFFFFF" stroke-width="1.9" stroke-linecap="round" fill="none"/>',
    },
    baby_room: {
        fill: '#C96A00',
        // Care / nursing room heart-and-head symbol
        symbol:
            '<circle cx="16" cy="11.2" r="2.6" fill="#FFFFFF"/>' +
            '<path d="M10.8 20.5c.3-3.2 2.4-5.1 5.2-5.1s4.9 1.9 5.2 5.1" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" fill="none"/>' +
            '<path d="M16 16.9v3.2M14.4 18.5h3.2" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round"/>',
    },
    friendly_clinic: {
        fill: '#157A3C',
        // Distinct bold medical cross
        symbol:
            '<rect x="14.2" y="9.5" width="3.6" height="12" rx="1" fill="#FFFFFF"/>' +
            '<rect x="10" y="13.7" width="12" height="3.6" rx="1" fill="#FFFFFF"/>',
    },
    self_definition: {
        fill: '#6B3FA0',
        // Distinct four-point star/diamond
        symbol: '<path d="M16 9l2.1 4.4L22.5 15.5l-4.4 2.1L16 22l-2.1-4.4-4.4-2.1 4.4-2.1Z" fill="#FFFFFF"/>',
    },
}

const PIN_PATH =
    'M16 2C8.82 2 3 7.82 3 15c0 9.4 11.4 24.4 12.1 25.3a1.15 1.15 0 0 0 1.8 0C17.6 39.4 29 24.4 29 15 29 7.82 23.18 2 16 2Z'

function buildPinSvg(fill: string, symbol: string, selected: boolean): string {
    const stroke = selected ? '#FFDD00' : '#FFFFFF'
    const strokeWidth = selected ? '2.6' : '2.2'
    // Crisp vector hairline keeps unselected pins legible against bright tiles
    // without CSS blur drop-shadows that compound into a dark halo when stacked.
    const outline = selected
        ? '<circle cx="16" cy="15.5" r="14.2" fill="none" stroke="#1A1520" stroke-width="1.8" opacity="0.7"/>'
        : `<path d="${PIN_PATH}" fill="none" stroke="#180E20" stroke-opacity="0.32" stroke-width="3.8" stroke-linejoin="round"/>`
    return `<svg xmlns="http://www.w3.org/2000/svg" width="34" height="46" viewBox="-1 -1 34 46">${outline}<path d="${PIN_PATH}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linejoin="round"/>${symbol}</svg>`
}

function createPinIcon(category: MarkerCategory, selected: boolean): L.Icon {
    const { fill, symbol } = palette[category]
    const svg = buildPinSvg(fill, symbol, selected)
    return L.icon({
        iconUrl: `data:image/svg+xml,${encodeURIComponent(svg)}`,
        // Scaled proportionally to viewBox (-1 -1 34 46) so pin tip lands cleanly on the coordinate.
        iconSize: selected ? [38, 52] : [32, 44],
        iconAnchor: selected ? [19, 47] : [16, 40],
        className: selected ? 'map-place-pin is-selected' : 'map-place-pin',
    })
}

// Reuse icon objects across updates so selecting, zooming, or translating a marker
// never allocates new icon instances on every render pass.
export const placeIcons = {
    accessible_toilet: createPinIcon('accessible_toilet', false),
    baby_room: createPinIcon('baby_room', false),
    friendly_clinic: createPinIcon('friendly_clinic', false),
    self_definition: createPinIcon('self_definition', false),
} satisfies Record<MarkerCategory, L.Icon>

export const selectedPlaceIcons = {
    accessible_toilet: createPinIcon('accessible_toilet', true),
    baby_room: createPinIcon('baby_room', true),
    friendly_clinic: createPinIcon('friendly_clinic', true),
    self_definition: createPinIcon('self_definition', true),
} satisfies Record<MarkerCategory, L.Icon>

const targetSymbol =
    '<circle cx="16" cy="15" r="5" fill="none" stroke="#FFFFFF" stroke-width="2"/>' +
    '<circle cx="16" cy="15" r="1.8" fill="#FFFFFF"/>'

// Distinct coral-magenta target pin for shared links and contribution points.
export const locationTargetIcon = L.icon({
    iconUrl: `data:image/svg+xml,${encodeURIComponent(buildPinSvg('#C2185B', targetSymbol, false))}`,
    iconSize: [32, 44],
    iconAnchor: [16, 40],
    className: 'map-place-pin map-target-pin',
})
