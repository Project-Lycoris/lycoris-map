import type { Marker } from '@/shared/api/markers'
import type { Language, MarkerCategory } from '@/shared/query/keys'
import { assertLatLng, type LatLng } from '@/features/map/coords'

export const categoryBadges = {
    accessible_toilet: 'toilet',
    baby_room: 'nursing',
    friendly_clinic: 'medical',
    self_definition: null,
} as const
export const categoryLabels: Record<MarkerCategory, string> = {
    accessible_toilet: 'Accessible Toilets',
    baby_room: 'Nursing Rooms',
    friendly_clinic: 'Medical Institutions',
    self_definition: 'Places',
}

/** Geodesic distance, never a route length or an inferred user position. */
export function distanceMeters(a: LatLng, b: LatLng): number {
    assertLatLng(a)
    assertLatLng(b)
    const rad = Math.PI / 180
    const sinLat = Math.sin(((b.lat - a.lat) * rad) / 2)
    const sinLng = Math.sin(((b.lng - a.lng) * rad) / 2)
    const h = sinLat ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * sinLng ** 2
    return 6371008.8 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)))
}
export function distanceLabel(place: LatLng, position: LatLng | null): string | null {
    if (!position) return null
    const meters = distanceMeters(position, place)
    return meters < 1000 ? `${Math.round(meters)}m` : `${(meters / 1000).toFixed(1)}km`
}
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/
export function openingHours(
    place: Pick<Marker, 'openTimeStart' | 'openTimeEnd'>,
    language: Language,
): string {
    const { openTimeStart: start, openTimeEnd: end } = place
    if (!start || !end || !timePattern.test(start) || !timePattern.test(end))
        return language === 'zh' ? '开放时间未提供' : 'Hours not provided'
    if (start === end) return language === 'zh' ? '全天开放' : 'Open 24 hours'
    return `${start}–${end}`
}
const managedMarkerImagePattern = /^\/uploads\/markers\/[A-Za-z0-9_.-]+\.(?:jpe?g|png|webp|gif)$/i

export function publicImageUrl(value: string | null): string | null {
    if (!value || !/^\/uploads\/markers\/[A-Za-z0-9_.-]+$/.test(value)) return null
    if (value.split('/').some((part) => part === '.' || part === '..')) return null
    return value
}
export function isManagedMarkerImage(value: string): boolean {
    return managedMarkerImagePattern.test(value)
}
export function managedImageVariantUrl(value: string, variant: 'thumb' | 'detail'): string {
    return isManagedMarkerImage(value) ? `${value}?variant=${variant}` : value
}
export function placeShareUrl(origin: string, id: number, language: Language): string {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid marker ID')
    const url = new URL('/maps', origin)
    url.searchParams.set('markerId', String(id))
    url.searchParams.set('lang', language)
    return url.href
}
/** The destination is a public place; never include the user's origin location. */
export function navigationUrl(place: LatLng): string {
    assertLatLng(place)
    const url = new URL('https://www.google.com/maps/dir/')
    url.searchParams.set('api', '1')
    url.searchParams.set('travelmode', 'walking')
    url.searchParams.set('destination', `${place.lat},${place.lng}`)
    return url.href
}

export type NavigationApp = 'apple' | 'google' | 'amap' | 'tencent'
export const navigationApps = ['apple', 'google', 'amap', 'tencent'] as const

/**
 * Destination-only links. AMap takes longitude first; the other providers take
 * latitude first. The navigation app determines the user's origin itself.
 */
export function appleMapsUrl(place: LatLng): string {
    assertLatLng(place)
    const url = new URL('https://maps.apple.com/')
    url.searchParams.set('daddr', `${place.lat},${place.lng}`)
    url.searchParams.set('dirflg', 'w')
    return url.href
}

export function googleMapsUrl(place: LatLng): string {
    return navigationUrl(place)
}

/**
 * AMap's point entry accepts WGS84 and opens the destination with navigation
 * available there. Its route URI expects GCJ02, so use the point entry to avoid
 * offsetting raw GPS coordinates: https://lbs.amap.com/api/uri-api/guide/mobile-web/point.
 */
export function amapMapsUrl(place: LatLng & { title: string }): string {
    assertLatLng(place)
    const url = new URL('https://uri.amap.com/marker')
    url.searchParams.set('position', `${place.lng},${place.lat}`)
    url.searchParams.set('name', place.title)
    url.searchParams.set('coordinate', 'wgs84')
    url.searchParams.set('src', 'lycoris-map')
    url.searchParams.set('callnative', '1')
    return url.href
}

/**
 * Tencent converts GPS coordinates when coord_type=1. Omitting from/fromcoord
 * lets the phone locate its origin: https://lbs.qq.com/webApi/uriV1/uriGuide/uriWebRoute.
 */
export function tencentMapsUrl(place: LatLng & { title: string }): string {
    assertLatLng(place)
    const url = new URL('https://apis.map.qq.com/uri/v1/routeplan')
    url.searchParams.set('type', 'walk')
    url.searchParams.set('to', place.title)
    url.searchParams.set('tocoord', `${place.lat},${place.lng}`)
    url.searchParams.set('coord_type', '1')
    url.searchParams.set('referer', 'Lycoris Maps')
    return url.href
}

export function navigationAppUrl(app: NavigationApp, place: LatLng & { title: string }): string {
    if (app === 'apple') return appleMapsUrl(place)
    if (app === 'amap') return amapMapsUrl(place)
    if (app === 'tencent') return tencentMapsUrl(place)
    return googleMapsUrl(place)
}
