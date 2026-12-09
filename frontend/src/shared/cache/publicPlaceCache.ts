import type { Bounds } from '@/features/map/coords'
import { markerListSchema, type Marker } from '@/shared/api/markers'
import type { Language } from '@/shared/query/keys'

const CACHE_PREFIX = 'lycoris.public-places.v1.'
export const MAX_CACHED_PUBLIC_MARKERS = 2000
const MAX_DISK_CACHED_PUBLIC_MARKERS = 1000
const DISK_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000
const LANGUAGES: readonly Language[] = ['zh', 'en']

type StoredPublicSnapshot = {
    savedAt: number
    markers: Marker[]
}

function storageKey(language: Language): string {
    return `${CACHE_PREFIX}${language}`
}

export function isCacheablePublicMarker(marker: Marker): boolean {
    return (
        Number.isSafeInteger(marker.id) &&
        marker.isPublic &&
        marker.reviewStatus === 'APPROVED' &&
        marker.deactivated !== true
    )
}

export function isMarkerInBounds(
    marker: Pick<Marker, 'lat' | 'lng'>,
    bounds: readonly Bounds[],
): boolean {
    return bounds.some(
        (box) =>
            marker.lat >= box.minLat &&
            marker.lat <= box.maxLat &&
            marker.lng >= box.minLng &&
            marker.lng <= box.maxLng,
    )
}

/**
 * Merges freshly fetched public markers into an existing cross-city pool:
 * - Fresh markers are ordered first (so the active viewport's results take priority).
 * - Previously cached markers inside `replacingBounds` that are absent from `incoming`
 *   are removed (so server-side deletions inside the refreshed region take effect).
 * - Previously cached markers outside `replacingBounds` (other cities) are retained.
 */
export function mergePublicMarkerPool(
    existing: readonly Marker[],
    incoming: readonly Marker[],
    replacingBounds: readonly Bounds[] = [],
    maxMarkers = MAX_CACHED_PUBLIC_MARKERS,
): Marker[] {
    const publicIncoming = incoming.filter(isCacheablePublicMarker)
    const seen = new Set<number>()
    const merged: Marker[] = []
    for (const marker of publicIncoming) {
        if (seen.has(marker.id)) continue
        seen.add(marker.id)
        merged.push(marker)
    }
    for (const marker of existing) {
        if (!isCacheablePublicMarker(marker) || seen.has(marker.id)) continue
        if (replacingBounds.length > 0 && isMarkerInBounds(marker, replacingBounds)) {
            continue
        }
        seen.add(marker.id)
        merged.push(marker)
    }
    return merged.length > maxMarkers ? merged.slice(0, maxMarkers) : merged
}

function readSnapshot(language: Language, now = Date.now()): StoredPublicSnapshot | null {
    try {
        const raw = localStorage.getItem(storageKey(language))
        if (!raw) return null
        const parsed: unknown = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object') return null
        const record = parsed as Record<string, unknown>
        const savedAt = typeof record.savedAt === 'number' ? record.savedAt : 0
        if (!Number.isFinite(savedAt) || now - savedAt > DISK_CACHE_MAX_AGE_MS) {
            localStorage.removeItem(storageKey(language))
            return null
        }
        const validated = markerListSchema.safeParse(record.markers)
        if (!validated.success) {
            localStorage.removeItem(storageKey(language))
            return null
        }
        return { savedAt, markers: validated.data.filter(isCacheablePublicMarker) }
    } catch {
        return null
    }
}

export function readCachedPublicPlaces(
    language: Language,
    bounds?: readonly Bounds[],
    now = Date.now(),
): Marker[] {
    const snapshot = readSnapshot(language, now)
    if (!snapshot) return []
    if (!bounds || bounds.length === 0) return snapshot.markers
    return snapshot.markers.filter((marker) => isMarkerInBounds(marker, bounds))
}

export function writeCachedPublicPlaces(
    language: Language,
    markers: readonly Marker[],
    now = Date.now(),
): void {
    try {
        const bounded =
            markers.length > MAX_DISK_CACHED_PUBLIC_MARKERS
                ? markers.slice(0, MAX_DISK_CACHED_PUBLIC_MARKERS)
                : [...markers]
        const payload: StoredPublicSnapshot = { savedAt: now, markers: bounded }
        localStorage.setItem(storageKey(language), JSON.stringify(payload))
    } catch {
        // Ignore storage quota or private-mode restrictions; in-memory caching still works.
    }
}

export function saveCachedPublicPlaces(
    language: Language,
    incoming: readonly Marker[],
    replacingBounds: readonly Bounds[] = [],
    now = Date.now(),
): void {
    try {
        const existing = readSnapshot(language, now)?.markers ?? []
        const merged = mergePublicMarkerPool(
            existing,
            incoming,
            replacingBounds,
            MAX_DISK_CACHED_PUBLIC_MARKERS,
        )
        writeCachedPublicPlaces(language, merged, now)
    } catch {
        // Ignore storage quota or private-mode restrictions; in-memory caching still works.
    }
}

export function evictCachedPublicPlace(id: string | number): void {
    const numericId = Number(id)
    if (!Number.isSafeInteger(numericId)) return
    for (const language of LANGUAGES) {
        try {
            const snapshot = readSnapshot(language)
            if (!snapshot) continue
            const filtered = snapshot.markers.filter((marker) => marker.id !== numericId)
            if (filtered.length === snapshot.markers.length) continue
            localStorage.setItem(
                storageKey(language),
                JSON.stringify({ savedAt: snapshot.savedAt, markers: filtered }),
            )
        } catch {
            // Best-effort eviction.
        }
    }
}
