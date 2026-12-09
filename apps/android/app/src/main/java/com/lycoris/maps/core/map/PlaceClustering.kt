package com.lycoris.maps.core.map

import com.lycoris.maps.core.device.HeadingAccuracy
import com.lycoris.maps.core.device.HeadingState
import com.lycoris.maps.core.device.HeadingStatus
import com.lycoris.maps.core.model.Marker
import com.lycoris.maps.core.model.PlaceCategory
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.floor

internal data class PlaceSymbol(
    val key: String,
    val latitude: Double,
    val longitude: Double,
    val id: Long,
    val category: PlaceCategory,
)

/** Upper bound for simultaneous Binder/SDK Marker objects on Google and Tencent maps. */
internal const val MAX_NATIVE_PROVIDER_MARKERS = 250

/** Batch size for incremental main-thread native marker reconciliation on Google/Tencent maps. */
internal const val NATIVE_MARKER_BATCH_SIZE = 32

/** Coordinate proximity (~1.1 m) used as fallback when screen projection is unavailable. */
internal const val COINCIDENT_COORD_TOLERANCE_DEGREES = 1e-5

/**
 * Normalizes and deduplicates valid markers into individual map pins without spatial clustering.
 */
internal object PlaceSymbols {
    fun from(markers: List<Marker>): List<PlaceSymbol> =
        markers.asSequence()
            .filter { it.hasValidLocation && !it.deactivated }
            .sortedWith(
                compareBy<Marker> { it.id }
                    .thenByDescending { it.version }
                    .thenBy { it.lat }
                    .thenBy { it.lng }
                    .thenBy { it.category },
            )
            .distinctBy { it.id }
            .map { marker ->
                PlaceSymbol(
                    key = "p:${marker.id}",
                    latitude = marker.lat,
                    longitude = marker.lng,
                    id = marker.id,
                    category = marker.placeCategory,
                )
            }
            .toList()
}

/**
 * Bounds simultaneous native Marker objects on Google and Tencent maps so zooming out over dense
 * areas never floods the main thread with thousands of Binder/SDK addMarker calls.
 *
 * - Returns all symbols untouched when `symbols.size <= maxMarkers`.
 * - Always keeps [priorityPlaceId] (e.g. currently open detail) if present.
 * - Prefers symbols inside [visibleBounds] (with a 15% pan margin), filling remaining budget from
 *   nearest off-screen symbols when `inView.size <= maxMarkers`.
 * - When `inView.size > maxMarkers`, distributes the budget evenly across a 16x16 geographic grid
 *   via round-robin selection (nearest camera center first) so every visible city/area retains
 *   individual pins without spatial clustering bubbles.
 */
internal fun selectNativeMarkerSymbols(
    symbols: List<PlaceSymbol>,
    visibleBounds: MapBounds?,
    camera: MapCamera,
    priorityPlaceId: Long? = null,
    maxMarkers: Int = MAX_NATIVE_PROVIDER_MARKERS,
): List<PlaceSymbol> {
    if (maxMarkers <= 0) return emptyList()
    if (symbols.size <= maxMarkers) return symbols

    val priority = priorityPlaceId?.let { targetId -> symbols.firstOrNull { it.id == targetId } }
    val paddedBounds = visibleBounds?.paddedForMarkers()
    val cosLat = cos(Math.toRadians(camera.latitude.coerceIn(-85.0, 85.0)))
    fun distanceSqToCamera(symbol: PlaceSymbol): Double {
        val dLat = symbol.latitude - camera.latitude
        var dLng = symbol.longitude - camera.longitude
        if (dLng > 180.0) dLng -= 360.0 else if (dLng < -180.0) dLng += 360.0
        val scaledLng = dLng * cosLat
        return dLat * dLat + scaledLng * scaledLng
    }

    val (inView, outOfView) = if (paddedBounds != null) {
        symbols.partition { it.id == priority?.id || paddedBounds.contains(it.latitude, it.longitude) }
    } else {
        symbols to emptyList()
    }

    if (inView.size <= maxMarkers) {
        val remaining = maxMarkers - inView.size
        if (remaining == 0 || outOfView.isEmpty()) return inView.sortedBy { it.id }
        val extras = outOfView
            .sortedWith(compareBy<PlaceSymbol> { distanceSqToCamera(it) }.thenBy { it.id })
            .take(remaining)
        return (inView + extras).sortedBy { it.id }
    }

    val gridBounds = paddedBounds ?: boundsOf(inView)
    val latSpan = (gridBounds.north - gridBounds.south).coerceAtLeast(1e-6)
    val lngSpan = gridBounds.longitudeSpan().coerceAtLeast(1e-6)
    val gridSize = 16

    val selected = ArrayList<PlaceSymbol>(maxMarkers)
    if (priority != null) selected.add(priority)

    val buckets = HashMap<Int, ArrayDeque<PlaceSymbol>>()
    for (symbol in inView) {
        if (priority != null && symbol.id == priority.id) continue
        val row = floor(((symbol.latitude - gridBounds.south) / latSpan) * gridSize)
            .toInt().coerceIn(0, gridSize - 1)
        val lngOffset = ((symbol.longitude - gridBounds.west) % 360.0 + 360.0) % 360.0
        val col = floor((lngOffset / lngSpan) * gridSize)
            .toInt().coerceIn(0, gridSize - 1)
        val cellKey = row * gridSize + col
        buckets.getOrPut(cellKey) { ArrayDeque() }.add(symbol)
    }

    val orderedQueues = buckets.entries
        .map { (cellKey, deque) ->
            val sorted = deque.sortedWith(compareBy<PlaceSymbol> { distanceSqToCamera(it) }.thenBy { it.id })
            val bestDist = distanceSqToCamera(sorted.first())
            Triple(cellKey, bestDist, ArrayDeque(sorted))
        }
        .sortedWith(compareBy<Triple<Int, Double, ArrayDeque<PlaceSymbol>>> { it.second }.thenBy { it.first })
        .map { it.third }

    while (selected.size < maxMarkers) {
        var progressed = false
        for (queue in orderedQueues) {
            if (selected.size >= maxMarkers) break
            val next = queue.removeFirstOrNull() ?: continue
            selected.add(next)
            progressed = true
        }
        if (!progressed) break
    }
    return selected.sortedBy { it.id }
}

private fun MapBounds.longitudeSpan(): Double =
    if (west <= east) east - west else (360.0 - west) + east

private fun MapBounds.contains(latitude: Double, longitude: Double): Boolean {
    if (latitude < south || latitude > north) return false
    return if (west <= east) longitude in west..east else (longitude >= west || longitude <= east)
}

private fun MapBounds.paddedForMarkers(fraction: Double = 0.15): MapBounds {
    val latPad = (north - south) * fraction
    val lngSpan = longitudeSpan()
    val lngPad = lngSpan * fraction
    val wrapsFullWorld = lngSpan + 2.0 * lngPad >= 360.0
    fun wrapLng(value: Double): Double = ((value + 180.0) % 360.0 + 360.0) % 360.0 - 180.0
    return MapBounds(
        south = (south - latPad).coerceAtLeast(-90.0),
        north = (north + latPad).coerceAtMost(90.0),
        west = if (wrapsFullWorld) -180.0 else wrapLng(west - lngPad),
        east = if (wrapsFullWorld) 180.0 else wrapLng(east + lngPad),
    )
}

private fun boundsOf(symbols: List<PlaceSymbol>): MapBounds {
    var south = 90.0
    var north = -90.0
    var west = 180.0
    var east = -180.0
    for (symbol in symbols) {
        if (symbol.latitude < south) south = symbol.latitude
        if (symbol.latitude > north) north = symbol.latitude
        if (symbol.longitude < west) west = symbol.longitude
        if (symbol.longitude > east) east = symbol.longitude
    }
    return MapBounds(south, north, west, east)
}

/** Live heading bearing plus whether accuracy is LOW (rendered as a wider, dimmer cone). */
internal data class HeadingDisplay(
    val degrees: Double,
    val lowAccuracy: Boolean,
)

/** Live display bearing and accuracy tier from a HeadingController stream whose expiry is managed privately inside the controller. */
internal fun displayHeading(heading: HeadingState?): HeadingDisplay? {
    if (heading == null || heading.status != HeadingStatus.READY || heading.accuracy < HeadingAccuracy.LOW) return null
    val degrees = heading.degrees?.takeIf { it.isFinite() }?.let { ((it % 360.0) + 360.0) % 360.0 } ?: return null
    return HeadingDisplay(degrees = degrees, lowAccuracy = heading.accuracy == HeadingAccuracy.LOW)
}

internal data class PlaceHit(val id: Long, val distanceSquaredPx: Float)

internal data class PlaceHitSelection(val id: Long, val tiedIds: List<Long>, val tiedIndex: Int)

/**
 * Picks the nearest hit pin; when multiple pins share effectively the same screen position
 * (within [tieTolerancePx]), repeated taps cycle through all tied IDs instead of locking to one.
 */
internal fun selectPlaceHit(
    candidates: List<PlaceHit>,
    lastTiedIds: List<Long>,
    lastTiedIndex: Int,
    tieTolerancePx: Float = 2f,
): PlaceHitSelection? {
    if (candidates.isEmpty()) return null
    val minDistanceSq = candidates.minOf { it.distanceSquaredPx }
    val toleranceSq = tieTolerancePx * tieTolerancePx
    val tied = candidates
        .filter { it.distanceSquaredPx <= minDistanceSq + toleranceSq }
        .map { it.id }
        .distinct()
        .sorted()
    if (tied.size == 1) return PlaceHitSelection(tied[0], emptyList(), -1)
    val nextIndex = if (tied == lastTiedIds) (lastTiedIndex + 1) % tied.size else 0
    return PlaceHitSelection(tied[nextIndex], tied, nextIndex)
}

/**
 * Cycles through all symbols coincident with [tapped] on Google/Tencent maps where native marker
 * click callbacks only deliver the topmost overlapping pin. Uses screen pixel distance when
 * [screenDistanceSq] returns a finite value, falling back to coordinate proximity (~1.1 m).
 */
internal fun selectCoincidentSymbol(
    tapped: PlaceSymbol,
    symbols: Collection<PlaceSymbol>,
    lastTiedIds: List<Long>,
    lastTiedIndex: Int,
    tieTolerancePx: Float = 2f,
    screenDistanceSq: (PlaceSymbol) -> Float? = { null },
): PlaceHitSelection {
    val toleranceSq = tieTolerancePx * tieTolerancePx
    val hits = ArrayList<PlaceHit>(4)
    hits.add(PlaceHit(tapped.id, 0f))
    for (candidate in symbols) {
        if (candidate.id == tapped.id) continue
        val distSq = screenDistanceSq(candidate)
        val coincident = if (distSq != null && distSq.isFinite()) {
            distSq <= toleranceSq
        } else {
            abs(candidate.latitude - tapped.latitude) <= COINCIDENT_COORD_TOLERANCE_DEGREES &&
                abs(candidate.longitude - tapped.longitude) <= COINCIDENT_COORD_TOLERANCE_DEGREES
        }
        if (coincident) hits.add(PlaceHit(candidate.id, 0f))
    }
    return selectPlaceHit(hits, lastTiedIds, lastTiedIndex, tieTolerancePx)
        ?: PlaceHitSelection(tapped.id, emptyList(), -1)
}
