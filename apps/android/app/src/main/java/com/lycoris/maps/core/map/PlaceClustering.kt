package com.lycoris.maps.core.map

import com.lycoris.maps.core.device.HeadingAccuracy
import com.lycoris.maps.core.device.HeadingSamplePolicy
import com.lycoris.maps.core.device.HeadingState
import com.lycoris.maps.core.device.HeadingStatus
import com.lycoris.maps.core.model.Marker
import com.lycoris.maps.core.model.PlaceCategory

internal data class PlaceSymbol(
    val key: String,
    val latitude: Double,
    val longitude: Double,
    val id: Long,
    val category: PlaceCategory,
)

/**
 * Normalizes and deduplicates valid markers into individual map pins without spatial clustering.
 * Every visible marker renders as its own pin at every zoom level.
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

/** READY alone is not enough if a controller emits a stale or unreliable sample. */
internal fun reliableHeadingDegrees(heading: HeadingState?, nowNanos: Long): Double? {
    if (heading == null || heading.status != HeadingStatus.READY || heading.accuracy < HeadingAccuracy.LOW) return null
    val timestamp = heading.elapsedRealtimeNanos ?: return null
    if (timestamp <= 0L || timestamp > nowNanos + HeadingSamplePolicy.MAX_FUTURE_SKEW_NANOS ||
        nowNanos - timestamp > HeadingSamplePolicy.STALE_NANOS) return null
    return heading.degrees?.takeIf { it.isFinite() }?.let { ((it % 360.0) + 360.0) % 360.0 }
}
