import L from 'leaflet'
import type { MarkerCategory } from '@/shared/query/keys'

/**
 * Use compact category dots at overview zooms (provincial / cross-city) so
 * dense metro areas stay legible without merging or clustering places, then
 * transition to full pictogram teardrops at city/street zooms (>= 11).
 */
export const COMPACT_MARKER_MAX_ZOOM = 10

/**
 * Stacking priority for overlapping/coincident pins: spaced by 64px (> tallest
 * 42px unselected pin) so rarer explicit categories stay visibly above nearby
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
 * marker's Leaflet anchor falls on its painted SVG silhouette (rather than
 * transparent outer padding or corners).
 */
export function hitsPaintedMarkerShape(
    category: MarkerCategory,
    compact: boolean,
    dx: number,
    dy: number,
): boolean {
    if (compact) {
        switch (category) {
            case 'accessible_toilet':
                return dx * dx + dy * dy <= 7.2 * 7.2
            case 'baby_room': {
                const ax = Math.abs(dx)
                const ay = Math.abs(dy)
                if (ax > 7 || ay > 7) return false
                const cx = Math.max(0, ax - 4)
                const cy = Math.max(0, ay - 4)
                return cx * cx + cy * cy <= 3 * 3
            }
            case 'friendly_clinic':
                return dx * dx + dy * dy <= 7.7 * 7.7
            case 'self_definition':
                return Math.abs(dx) + Math.abs(dy) <= 8.3
        }
    }
    // Full 30x42 teardrop anchored at (15, 39): head centered at (0, -24.5) r=13.5,
    // tapering smoothly down to tip at (0, 1.5).
    const headDy = dy + 24.5
    if (dx * dx + headDy * headDy <= 13.5 * 13.5) return true
    if (dy >= -24.5 && dy <= 1.5) {
        const t = (dy + 24.5) / 26
        return Math.abs(dx) <= 13.5 * (1 - t) + 1.5
    }
    return false
}

// High-contrast, colorblind-safe pin palette paired with distinct interior symbols
// and compact overview shapes so facility categories never rely on hue alone (WCAG 1.4.1).
const palette: Record<
    MarkerCategory,
    { fill: string; symbol: string; compactShape: string; compactInterior?: string }
> = {
    accessible_toilet: {
        fill: '#1D63DC',
        // Recognizable wheelchair pictogram
        symbol:
            '<circle cx="17.5" cy="9.5" r="2.1" fill="#FFFFFF"/>' +
            '<path d="M16.2 12.8h3.4l.9 4.2h2.3M16.2 12.8v4.3h4.2" stroke="#FFFFFF" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" fill="none"/>' +
            '<path d="M14.3 15.6a4.2 4.2 0 1 0 5.3 4.9" stroke="#FFFFFF" stroke-width="1.9" stroke-linecap="round" fill="none"/>',
        // Clean circle silhouette for low-zoom overview
        compactShape: '<circle cx="12" cy="12" r="5.5"',
    },
    baby_room: {
        fill: '#C96A00',
        // Care / nursing room heart-and-head symbol
        symbol:
            '<circle cx="16" cy="11.2" r="2.6" fill="#FFFFFF"/>' +
            '<path d="M10.8 20.5c.3-3.2 2.4-5.1 5.2-5.1s4.9 1.9 5.2 5.1" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" fill="none"/>' +
            '<path d="M16 16.9v3.2M14.4 18.5h3.2" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round"/>',
        // Distinct rounded-square silhouette for low-zoom overview
        compactShape: '<rect x="6.75" y="6.75" width="10.5" height="10.5" rx="2.4"',
    },
    friendly_clinic: {
        fill: '#157A3C',
        // Distinct bold medical cross
        symbol:
            '<rect x="14.2" y="9.5" width="3.6" height="12" rx="1" fill="#FFFFFF"/>' +
            '<rect x="10" y="13.7" width="12" height="3.6" rx="1" fill="#FFFFFF"/>',
        // Circle with crisp medical cross for low-zoom overview
        compactShape: '<circle cx="12" cy="12" r="6"',
        compactInterior:
            '<rect x="11" y="8.5" width="2" height="7" rx="0.5" fill="#FFFFFF"/>' +
            '<rect x="8.5" y="11" width="7" height="2" rx="0.5" fill="#FFFFFF"/>',
    },
    self_definition: {
        fill: '#6B3FA0',
        // Distinct four-point star/diamond
        symbol: '<path d="M16 9l2.1 4.4L22.5 15.5l-4.4 2.1L16 22l-2.1-4.4-4.4-2.1 4.4-2.1Z" fill="#FFFFFF"/>',
        // Distinct diamond silhouette for low-zoom overview
        compactShape: '<path d="M12 5.4L18.6 12L12 18.6L5.4 12Z"',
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

function buildCompactSvg(category: MarkerCategory): string {
    const { fill, compactShape, compactInterior = '' } = palette[category]
    const hairline = `${compactShape} fill="none" stroke="#180E20" stroke-opacity="0.32" stroke-width="3.4" stroke-linejoin="round"/>`
    const body = `${compactShape} fill="${fill}" stroke="#FFFFFF" stroke-width="1.8" stroke-linejoin="round"/>`
    return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">${hairline}${body}${compactInterior}</svg>`
}

function createPinIcon(category: MarkerCategory, selected: boolean): L.Icon {
    const { fill, symbol } = palette[category]
    const svg = buildPinSvg(fill, symbol, selected)
    return L.icon({
        iconUrl: `data:image/svg+xml,${encodeURIComponent(svg)}`,
        iconSize: selected ? [36, 50] : [30, 42],
        iconAnchor: selected ? [18, 46] : [15, 39],
        className: selected ? 'map-place-pin is-selected' : 'map-place-pin',
    })
}

function createCompactIcon(category: MarkerCategory): L.Icon {
    const svg = buildCompactSvg(category)
    return L.icon({
        iconUrl: `data:image/svg+xml,${encodeURIComponent(svg)}`,
        // Keep a 24x24px interactive hit target (WCAG 2.5.8) around the 11-13px visual glyph.
        iconSize: [24, 24],
        iconAnchor: [12, 12],
        className: 'map-place-dot',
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

export const compactPlaceIcons = {
    accessible_toilet: createCompactIcon('accessible_toilet'),
    baby_room: createCompactIcon('baby_room'),
    friendly_clinic: createCompactIcon('friendly_clinic'),
    self_definition: createCompactIcon('self_definition'),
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
