package com.lycoris.maps.core.map

import android.content.Context
import com.google.android.gms.maps.model.CameraPosition
import com.google.android.gms.maps.model.LatLng
import com.google.android.gms.maps.model.LatLngBounds
import com.lycoris.maps.core.platform.MainlandCoverage
import com.lycoris.maps.core.platform.NavigationCoordinates
import com.lycoris.maps.core.platform.NavigationPoint

/**
 * App state/API/drafts stay WGS84. Google Maps tiles in mainland China use GCJ-02 while
 * outside mainland China they use WGS84; NavigationCoordinates handles both transparently.
 */
internal class GoogleCoordinates(private val conversion: NavigationCoordinates) {
    fun toMap(latitude: Double, longitude: Double): LatLng =
        conversion.wgs84ToGcj02(NavigationPoint(latitude, longitude)).let { LatLng(it.latitude, it.longitude) }

    fun fromMap(point: LatLng): NavigationPoint? =
        conversion.gcj02ToWgs84(NavigationPoint(point.latitude, point.longitude))

    fun camera(
        value: MapCamera,
        minZoom: Float = Float.NEGATIVE_INFINITY,
        maxZoom: Float = Float.POSITIVE_INFINITY,
    ): CameraPosition = CameraPosition.Builder()
        .target(toMap(value.latitude, value.longitude))
        .zoom((value.zoom + 1.0).toFloat().coerceIn(minZoom, maxZoom))
        .bearing(value.bearing.toFloat())
        .tilt(value.tilt.coerceIn(0.0, 90.0).toFloat())
        .build()

    fun camera(value: CameraPosition): MapCamera? = fromMap(value.target)?.let {
        MapCamera(it.latitude, it.longitude, value.zoom.toDouble() - 1.0, value.bearing.toDouble(), value.tilt.toDouble())
    }

    // Pad the geographic query envelope across the discontinuous GCJ-02 coverage boundary.
    fun queryBounds(bounds: LatLngBounds): MapBounds = MapBounds(
        (bounds.southwest.latitude - 0.02).coerceAtLeast(-90.0),
        (bounds.northeast.latitude + 0.02).coerceAtMost(90.0),
        (bounds.southwest.longitude - 0.02).coerceAtLeast(-180.0),
        (bounds.northeast.longitude + 0.02).coerceAtMost(180.0),
    )

    companion object {
        fun load(context: Context): GoogleCoordinates? = runCatching {
            context.assets.open("MainlandCoverage.json").bufferedReader().use { reader ->
                MainlandCoverage.fromJson(reader.readText())?.let { GoogleCoordinates(NavigationCoordinates(it)) }
            }
        }.getOrNull()
    }
}
