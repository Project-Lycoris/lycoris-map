package com.lycoris.maps.core.map

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.os.SystemClock
import android.util.Log
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import com.google.android.gms.maps.GoogleMap
import com.google.android.gms.maps.model.BitmapDescriptor
import com.google.android.gms.maps.model.BitmapDescriptorFactory
import com.google.android.gms.maps.model.Circle
import com.google.android.gms.maps.model.CircleOptions
import com.google.android.gms.maps.model.LatLng
import com.google.android.gms.maps.model.MarkerOptions
import com.lycoris.maps.core.device.DeviceLocation
import com.lycoris.maps.core.device.HeadingState
import com.lycoris.maps.core.device.LocationFixPolicy
import com.lycoris.maps.core.model.Marker
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield
import kotlin.math.roundToInt
import com.google.android.gms.maps.model.Marker as GoogleMarker

/** App data remains identical across providers; only native drawing primitives differ. */
@Composable
fun GooglePlaceLayers(
    state: NativeMapState,
    places: List<Marker>,
    onSelect: (Long) -> Unit,
    location: DeviceLocation? = null,
    headingState: StateFlow<HeadingState>? = null,
    onPickCoordinate: ((Double, Double) -> Unit)? = null,
    selectedPlaceId: Long? = null,
) {
    val context = LocalContext.current
    val density = LocalDensity.current.density
    val selected by rememberUpdatedState(onSelect)
    val pick by rememberUpdatedState(onPickCoordinate)
    val map = state.googleMap
    val ready = state.ready
    val coordinates = state.googleCoordinates
    val visibleBounds = state.visibleBounds
    val bitmaps by produceState<PlaceBitmaps?>(null, context, density) {
        value = try {
            PlaceBitmaps.load(context)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            Log.e("LycorisMap", "Bundled Figma map artwork could not be decoded", error)
            null
        }
    }
    val renderer = remember(state, map, coordinates, density) {
        map?.let { GooglePlaceRenderer(state, it, coordinates, density,
            onSelect = { selected(it) },
            onPick = { latitude, longitude ->
                val callback = pick
                if (callback == null) false else { callback(latitude, longitude); true }
            }) }
    }
    DisposableEffect(renderer) {
        renderer?.listen()
        onDispose { renderer?.dispose() }
    }
    LaunchedEffect(renderer, ready, bitmaps) {
        withContext(Dispatchers.Main.immediate) { if (ready) renderer?.updateArtwork(bitmaps) }
    }
    LaunchedEffect(renderer, ready, places, bitmaps, visibleBounds, selectedPlaceId) {
        if (renderer != null && ready) {
            val cameraSnapshot = state.camera
            val symbols = withContext(Dispatchers.Default) {
                selectNativeMarkerSymbols(
                    symbols = PlaceSymbols.from(places),
                    visibleBounds = visibleBounds,
                    camera = cameraSnapshot,
                    priorityPlaceId = selectedPlaceId,
                )
            }
            withContext(Dispatchers.Main.immediate) { renderer.syncPlaces(symbols, bitmaps) }
        }
    }
    LaunchedEffect(renderer, ready, location) {
        val now = SystemClock.elapsedRealtimeNanos()
        val valid = location?.takeIf { LocationFixPolicy.isValid(it, now) }
        withContext(Dispatchers.Main.immediate) { renderer?.updateLocation(valid) }
        if (valid != null) {
            delay((LocationFixPolicy.MAX_AGE_MILLIS - valid.ageMillis(now) + 1).coerceAtLeast(1))
            withContext(Dispatchers.Main.immediate) { renderer?.updateLocation(null) }
        }
    }
    LaunchedEffect(renderer, ready, headingState) {
        if (renderer == null || !ready || headingState == null) {
            withContext(Dispatchers.Main.immediate) { renderer?.updateHeading(null) }
            return@LaunchedEffect
        }
        headingState.collect { sample ->
            val display = displayHeading(sample)
            withContext(Dispatchers.Main.immediate) { renderer.updateHeading(display) }
        }
    }
}

/**
 * Owns only Lycoris overlays and the marker/camera-move listeners. The host owns idle, gesture-start,
 * map-click and tile-loaded callbacks. No map.clear(): provider-owned overlays must not be removed.
 */
private class GooglePlaceRenderer(
    private val state: NativeMapState,
    private val map: GoogleMap,
    private val coordinates: GoogleCoordinates?,
    private val density: Float,
    private val onSelect: (Long) -> Unit,
    private val onPick: (Double, Double) -> Boolean,
) {
    private var disposed = false
    private var listening = false
    private var artwork: PlaceBitmaps? = null
    private var renderedArtwork: PlaceBitmaps? = null
    private var symbols = emptyMap<String, PlaceSymbol>()
    private val renderedSymbols = LinkedHashMap<String, PlaceSymbol>()
    private val markers = LinkedHashMap<String, GoogleMarker>()
    private val descriptors = LinkedHashMap<String, BitmapDescriptor>()
    private var accuracy: Circle? = null
    private var dot: GoogleMarker? = null
    private var cone: GoogleMarker? = null
    private var renderedConeKey: String? = null
    private var location: DeviceLocation? = null
    private var heading: HeadingDisplay? = null
    private var lastTiedHitIds: List<Long> = emptyList()
    private var lastTiedHitIndex: Int = -1
    private val active: Boolean get() = !disposed && state.ready && state.googleMap === map && state.map == null && state.tencentMap == null

    private fun toMapLatLng(latitude: Double, longitude: Double): LatLng =
        coordinates?.toMap(latitude, longitude) ?: LatLng(latitude, longitude)

    fun listen() {
        if (!active || listening) return
        listening = true
        map.setOnMarkerClickListener { marker ->
            if (!active) return@setOnMarkerClickListener true
            if (coordinates != null) {
                if (coordinates.fromMap(marker.position)?.let { onPick(it.latitude, it.longitude) } == true) {
                    return@setOnMarkerClickListener true
                }
            } else if (onPick(marker.position.latitude, marker.position.longitude)) {
                return@setOnMarkerClickListener true
            }
            val tapped = symbols[marker.tag as? String] ?: return@setOnMarkerClickListener true
            val projection = runCatching { map.projection }.getOrNull()
            val tappedScreen = projection?.let { runCatching { it.toScreenLocation(marker.position) }.getOrNull() }
            val selection = selectCoincidentSymbol(
                tapped = tapped,
                symbols = symbols.values,
                lastTiedIds = lastTiedHitIds,
                lastTiedIndex = lastTiedHitIndex,
                tieTolerancePx = 2f * density,
                screenDistanceSq = { candidate ->
                    if (projection == null || tappedScreen == null) null
                    else runCatching {
                        val pt = projection.toScreenLocation(toMapLatLng(candidate.latitude, candidate.longitude))
                        val dx = (pt.x - tappedScreen.x).toFloat()
                        val dy = (pt.y - tappedScreen.y).toFloat()
                        dx * dx + dy * dy
                    }.getOrNull()
                },
            )
            lastTiedHitIds = selection.tiedIds
            lastTiedHitIndex = selection.tiedIndex
            onSelect(selection.id)
            // Disable Google's default camera shift, info window and external map toolbar.
            true
        }
        map.setOnCameraMoveListener { if (active) drawHeading() }
    }

    fun updateArtwork(bitmaps: PlaceBitmaps?) {
        if (!active) return
        if (artwork !== bitmaps) {
            artwork = bitmaps
            descriptors.clear()
            renderedConeKey = null
        }
        drawLocation()
        drawHeading()
    }

    suspend fun syncPlaces(value: List<PlaceSymbol>, bitmaps: PlaceBitmaps?) {
        if (!active) return
        if (artwork !== bitmaps) updateArtwork(bitmaps)
        val target = value.associateBy { it.key }
        symbols = target
        val artworkChanged = artwork !== renderedArtwork
        var ops = 0

        val obsolete = markers.keys.filter { it !in target }
        for (key in obsolete) {
            if (!active) return
            markers.remove(key)?.remove()
            renderedSymbols.remove(key)
            if (++ops % NATIVE_MARKER_BATCH_SIZE == 0) yield()
        }

        for ((key, symbol) in target) {
            if (!active) return
            val existing = markers[key]
            val previous = renderedSymbols[key]
            if (existing != null && !artworkChanged && previous == symbol) continue
            val isPin = artwork != null
            val imageKey = if (isPin) "pin:${symbol.category}" else "fallback:${symbol.category}"
            val icon = descriptors.getOrPut(imageKey) {
                BitmapDescriptorFactory.fromBitmap(
                    if (isPin) artwork!!.pins.getValue(symbol.category)
                    else circleBitmap(categoryColor(symbol.category), radiusDp = 7f, strokeDp = 2f),
                )
            }
            val anchorY = if (isPin) 1f - 4f / 43f else 0.5f
            if (existing == null) {
                val point = toMapLatLng(symbol.latitude, symbol.longitude)
                map.addMarker(MarkerOptions().position(point).icon(icon).anchor(0.5f, anchorY)
                    .flat(false).zIndex(10f))?.also { it.tag = key; markers[key] = it }
            } else {
                if (previous == null || previous.latitude != symbol.latitude || previous.longitude != symbol.longitude) {
                    val point = toMapLatLng(symbol.latitude, symbol.longitude)
                    if (existing.position != point) existing.position = point
                }
                if (artworkChanged || previous?.category != symbol.category) {
                    existing.setIcon(icon)
                    existing.setAnchor(0.5f, anchorY)
                }
            }
            renderedSymbols[key] = symbol
            if (++ops % NATIVE_MARKER_BATCH_SIZE == 0) yield()
        }
        renderedArtwork = artwork
    }

    fun updateLocation(value: DeviceLocation?) {
        if (disposed) return
        location = value
        drawLocation()
        drawHeading()
    }

    fun updateHeading(value: HeadingDisplay?) {
        if (disposed) return
        if (heading == value) return
        heading = value
        drawHeading()
    }

    private fun drawLocation() {
        if (!active) return
        val fix = location
        if (fix == null) {
            accuracy?.remove(); accuracy = null
            dot?.remove(); dot = null
            cone?.remove(); cone = null
            renderedConeKey = null
            return
        }
        val point = toMapLatLng(fix.latitude, fix.longitude)
        val circle = accuracy
        if (circle == null) {
            accuracy = map.addCircle(CircleOptions().center(point).radius(fix.accuracyMeters.toDouble())
                .fillColor(0x1C6393F2).strokeColor(0x406393F2).strokeWidth(density).clickable(false).zIndex(0f))
        } else {
            circle.center = point
            circle.radius = fix.accuracyMeters.toDouble()
        }
        val icon = descriptors.getOrPut("location-dot") {
            BitmapDescriptorFactory.fromBitmap(circleBitmap(0xFF0C79FE.toInt(), radiusDp = 8f, strokeDp = 4f))
        }
        if (dot == null) {
            dot = map.addMarker(MarkerOptions().position(point).icon(icon).anchor(0.5f, 0.5f).flat(false).zIndex(30f))
        } else {
            dot?.position = point
            dot?.setIcon(icon)
        }
    }

    private fun drawHeading() {
        if (!active) return
        val fix = location
        val display = heading
        val bitmap = if (display?.lowAccuracy == true) artwork?.headingLowAccuracy else artwork?.heading
        if (fix == null || display == null || bitmap == null) {
            cone?.isVisible = false
            return
        }
        val coneKey = if (display.lowAccuracy) "location-heading-low" else "location-heading"
        val icon = descriptors.getOrPut(coneKey) { BitmapDescriptorFactory.fromBitmap(bitmap) }
        val point = toMapLatLng(fix.latitude, fix.longitude)
        val rotation = ((display.degrees - map.cameraPosition.bearing - HEADING_ARTWORK_BEARING) % 360.0 + 360.0).toFloat() % 360f
        if (cone == null) {
            cone = map.addMarker(MarkerOptions().position(point).icon(icon).anchor(0.5f, 0.5f)
                .flat(false).rotation(rotation).zIndex(20f))
            renderedConeKey = coneKey
        } else {
            cone?.apply {
                position = point
                this.rotation = rotation
                isVisible = true
                if (renderedConeKey != coneKey) {
                    setIcon(icon)
                    renderedConeKey = coneKey
                }
            }
        }
    }

    private fun circleBitmap(color: Int, radiusDp: Float, strokeDp: Float): Bitmap {
        val side = ((radiusDp + strokeDp) * 2 * density).roundToInt().coerceAtLeast(1)
        return Bitmap.createBitmap(side, side, Bitmap.Config.ARGB_8888).apply {
            this.density = (160 * this@GooglePlaceRenderer.density).roundToInt()
            val canvas = Canvas(this)
            val paint = Paint(Paint.ANTI_ALIAS_FLAG)
            val center = side / 2f
            paint.color = Color.WHITE
            canvas.drawCircle(center, center, (radiusDp + strokeDp) * this@GooglePlaceRenderer.density, paint)
            paint.color = color
            canvas.drawCircle(center, center, radiusDp * this@GooglePlaceRenderer.density, paint)
        }
    }

    fun dispose() {
        if (disposed) return
        disposed = true
        // Parent/provider teardown can destroy its MapView before sibling effects are disposed.
        if (listening) {
            runCatching { map.setOnMarkerClickListener(null) }
            runCatching { map.setOnCameraMoveListener(null) }
            listening = false
        }
        markers.values.forEach { runCatching { it.remove() } }
        runCatching { accuracy?.remove() }
        runCatching { dot?.remove() }
        runCatching { cone?.remove() }
        markers.clear()
        descriptors.clear()
        symbols = emptyMap()
        renderedSymbols.clear()
        renderedArtwork = null
        renderedConeKey = null
        accuracy = null; dot = null; cone = null
    }
}
