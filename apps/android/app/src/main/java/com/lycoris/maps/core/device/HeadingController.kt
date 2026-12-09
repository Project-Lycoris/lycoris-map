package com.lycoris.maps.core.device

import android.content.Context
import android.hardware.GeomagneticField
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Surface
import androidx.annotation.MainThread
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlin.math.abs

/**
 * North-referenced foreground compass. No game rotation vector, GPS-course substitution, or GMS.
 * Bind start/stop to the visible map's lifecycle. Supply the current display rotation (also on
 * configuration/display changes) and the latest permitted location for true-north correction.
 * Use HeadingState.degrees minus the map bearing when drawing the cone; null hides it.
 */
class HeadingController(context: Context) : SensorEventListener {
    private val manager = context.applicationContext.getSystemService(SensorManager::class.java)
    private val handler = Handler(Looper.getMainLooper())
    private val mutableState = MutableStateFlow(HeadingState())
    val state: StateFlow<HeadingState> = mutableState.asStateFlow()
    private val smoother = HeadingSmoother()
    private val axisSelector = HeadingAxisSelector()
    private val rotationMatrix = FloatArray(9)
    private val screenMatrix = FloatArray(9)
    private val gravity = FloatArray(3)
    private val magnetic = FloatArray(3)
    private var gravityTimestamp = 0L
    private var magneticTimestamp = 0L
    private var lastSampleTimestamp = 0L
    private var magneticAccuracy = HeadingAccuracy.UNRELIABLE
    private var source: HeadingSource? = null
    private var started = false
    private var receivedSampleInSession = false
    private var triedFallbackInSession = false
    private var displayRotation = Surface.ROTATION_0
    private var declination: Double? = null
    private var expiry: Runnable? = null
    private var silentFallback: Runnable? = null

    @MainThread
    fun start() {
        checkMainThread()
        if (started && source != null && state.value.status != HeadingStatus.UNAVAILABLE) return
        if (started) {
            runCatching { manager?.unregisterListener(this) }
            cancelTimers()
        }
        started = true
        receivedSampleInSession = false
        triedFallbackInSession = false
        smoother.reset()
        axisSelector.reset()
        gravityTimestamp = 0L
        magneticTimestamp = 0L
        lastSampleTimestamp = 0L
        magneticAccuracy = HeadingAccuracy.UNRELIABLE
        if (manager == null) { unavailable(); return }
        val vector = manager.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR)
        val vectorRegistered = vector != null && runCatching {
            manager.registerListener(this, vector, SensorManager.SENSOR_DELAY_UI, handler)
        }.getOrDefault(false)
        if (vectorRegistered) {
            source = HeadingSource.ROTATION_VECTOR
            scheduleSilentFallback()
        } else if (!registerFallbackSensors()) {
            unavailable()
            return
        }
        mutableState.value = HeadingState(status = HeadingStatus.CALIBRATING, source = source)
    }

    /**
     * Re-registers sensor listeners if no live sample has arrived yet (e.g. after granting an OEM
     * motion-sensor prompt or on first location grant). No-op once samples are streaming.
     */
    @MainThread
    fun retryIfInactive() {
        checkMainThread()
        if (!started || receivedSampleInSession || state.value.status == HeadingStatus.READY) return
        stop()
        start()
    }

    private fun registerFallbackSensors(): Boolean {
        val activeManager = manager ?: return false
        // TYPE_GAME_ROTATION_VECTOR intentionally excluded: it cannot reference north.
        val acceleration = activeManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
        val magnetometer = activeManager.getDefaultSensor(Sensor.TYPE_MAGNETIC_FIELD)
        val accelRegistered = acceleration != null && runCatching {
            activeManager.registerListener(this, acceleration, SensorManager.SENSOR_DELAY_UI, handler)
        }.getOrDefault(false)
        val magRegistered = magnetometer != null && runCatching {
            activeManager.registerListener(this, magnetometer, SensorManager.SENSOR_DELAY_UI, handler)
        }.getOrDefault(false)
        if (!accelRegistered || !magRegistered) {
            runCatching { activeManager.unregisterListener(this) }
            return false
        }
        source = HeadingSource.ACCELEROMETER_MAGNETOMETER
        return true
    }

    private fun scheduleSilentFallback() {
        silentFallback?.let(handler::removeCallbacks)
        silentFallback = Runnable {
            if (!started || receivedSampleInSession || triedFallbackInSession ||
                source != HeadingSource.ROTATION_VECTOR
            ) return@Runnable
            triedFallbackInSession = true
            runCatching { manager?.unregisterListener(this) }
            smoother.reset()
            axisSelector.reset()
            if (registerFallbackSensors()) {
                mutableState.value = HeadingState(status = HeadingStatus.CALIBRATING, source = source)
            } else {
                // Re-attach rotation vector if fallback sensors are absent on this device.
                val vector = manager?.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR)
                if (vector == null || !runCatching {
                        manager?.registerListener(this, vector, SensorManager.SENSOR_DELAY_UI, handler) == true
                    }.getOrDefault(false)
                ) {
                    unavailable()
                }
            }
        }.also { handler.postDelayed(it, SILENT_FALLBACK_MILLIS) }
    }

    private fun cancelTimers() {
        expiry?.let(handler::removeCallbacks)
        expiry = null
        silentFallback?.let(handler::removeCallbacks)
        silentFallback = null
    }

    @MainThread
    fun stop() {
        checkMainThread()
        started = false
        receivedSampleInSession = false
        triedFallbackInSession = false
        lastSampleTimestamp = 0L
        runCatching { manager?.unregisterListener(this) }
        cancelTimers()
        smoother.reset()
        axisSelector.reset()
        mutableState.value = HeadingState()
    }

    @MainThread
    fun setDisplayRotation(rotation: Int) {
        checkMainThread()
        require(rotation in Surface.ROTATION_0..Surface.ROTATION_270)
        if (displayRotation == rotation) return
        displayRotation = rotation
        // A 90° screen change is not physical motion and must not be animated through old axes.
        smoother.reset()
        axisSelector.reset()
        if (started && source != null) calibrating()
    }

    @MainThread
    fun updateLocation(fix: DeviceLocation?) {
        checkMainThread()
        declination = fix?.takeIf { LocationFixPolicy.isValid(it, SystemClock.elapsedRealtimeNanos()) }?.let {
            GeomagneticField(
                it.latitude.toFloat(), it.longitude.toFloat(), (it.altitudeMeters ?: 0.0).toFloat(),
                System.currentTimeMillis(),
            ).declination.toDouble().takeIf(Double::isFinite)
        }
        val current = state.value
        if (current.status == HeadingStatus.READY) {
            mutableState.value = current.copy(
                trueDegrees = current.magneticDegrees?.let { magnetic ->
                    declination?.let { HeadingMath.trueNorth(magnetic, it) }
                },
            )
        }
    }

    override fun onSensorChanged(event: SensorEvent) {
        if (!started || source == null) return
        val now = SystemClock.elapsedRealtimeNanos()
        var accuracy: HeadingAccuracy
        when (event.sensor.type) {
            Sensor.TYPE_ROTATION_VECTOR -> {
                if (source != HeadingSource.ROTATION_VECTOR) return
                if (event.accuracy == SensorManager.SENSOR_STATUS_NO_CONTACT) {
                    calibrating(HeadingAccuracy.UNRELIABLE); return
                }
                val estimatedError = event.values.getOrNull(4)
                accuracy = rotationVectorAccuracy(event.accuracy, estimatedError)
                if (event.values.size < 3 || event.values.take(4).any { !it.isFinite() } ||
                    !HeadingSamplePolicy.canUse(accuracy, event.timestamp, now, estimatedError)) {
                    calibrating(accuracy); return
                }
                SensorManager.getRotationMatrixFromVector(rotationMatrix, event.values)
            }
            Sensor.TYPE_ACCELEROMETER, Sensor.TYPE_MAGNETIC_FIELD -> {
                if (source != HeadingSource.ACCELEROMETER_MAGNETOMETER) return
                if (event.values.size < 3 || event.values.take(3).any { !it.isFinite() }) {
                    calibrating(); return
                }
                if (event.sensor.type == Sensor.TYPE_ACCELEROMETER) {
                    event.values.copyInto(gravity, endIndex = 3)
                    gravityTimestamp = event.timestamp
                } else {
                    event.values.copyInto(magnetic, endIndex = 3)
                    magneticTimestamp = event.timestamp
                    magneticAccuracy = event.accuracy.toHeadingAccuracy()
                }
                accuracy = magneticAccuracy
                if (!HeadingSamplePolicy.canUse(accuracy, gravityTimestamp, now) ||
                    !HeadingSamplePolicy.canUse(accuracy, magneticTimestamp, now) ||
                    abs(gravityTimestamp - magneticTimestamp) > 250_000_000L ||
                    !SensorManager.getRotationMatrix(rotationMatrix, null, gravity, magnetic)) {
                    calibrating(accuracy); return
                }
            }
            else -> return
        }
        receivedSampleInSession = true
        silentFallback?.let(handler::removeCallbacks)
        silentFallback = null
        val axes = when (displayRotation) {
            Surface.ROTATION_90 -> SensorManager.AXIS_Y to SensorManager.AXIS_MINUS_X
            Surface.ROTATION_180 -> SensorManager.AXIS_MINUS_X to SensorManager.AXIS_MINUS_Y
            Surface.ROTATION_270 -> SensorManager.AXIS_MINUS_Y to SensorManager.AXIS_X
            else -> SensorManager.AXIS_X to SensorManager.AXIS_Y
        }
        if (!SensorManager.remapCoordinateSystem(rotationMatrix, axes.first, axes.second, screenMatrix)) {
            calibrating(accuracy); return
        }
        // Use hysteresis between flat screen-top (+Y) and upright rear-camera (-Z) axes
        // so tilting an upright phone through 90° vertical never flips the cone 180°.
        val rawHeading = axisSelector.selectBearing(screenMatrix)
            ?: run { calibrating(accuracy); return }
        val magneticHeading = smoother.update(rawHeading, event.timestamp) ?: return
        val next = HeadingState(
            status = HeadingStatus.READY,
            magneticDegrees = magneticHeading,
            trueDegrees = declination?.let { HeadingMath.trueNorth(magneticHeading, it) },
            accuracy = accuracy, source = source, elapsedRealtimeNanos = event.timestamp,
        )
        // Refresh freshness privately on every sample, but only publish to observers when
        // status/accuracy/source or visible bearing changes meaningfully (>= 1°).
        lastSampleTimestamp = event.timestamp
        if (HeadingPublishPolicy.shouldPublish(mutableState.value, next)) {
            mutableState.value = next
        }
        expiry?.let(handler::removeCallbacks)
        val sampleTimestamp = event.timestamp
        expiry = Runnable {
            if (started && lastSampleTimestamp == sampleTimestamp) calibrating()
        }.also { handler.postDelayed(it, HeadingSamplePolicy.STALE_NANOS / 1_000_000L) }
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {
        if (!started) return
        if (sensor?.type == Sensor.TYPE_MAGNETIC_FIELD) {
            magneticAccuracy = accuracy.toHeadingAccuracy()
            if (magneticAccuracy < HeadingAccuracy.LOW) calibrating(magneticAccuracy)
        } else if (sensor?.type == Sensor.TYPE_ROTATION_VECTOR &&
            accuracy.toHeadingAccuracy() < HeadingAccuracy.LOW) {
            calibrating(HeadingAccuracy.UNRELIABLE)
        }
    }

    private fun unavailable() {
        source = null
        mutableState.value = HeadingState(status = HeadingStatus.UNAVAILABLE)
    }

    private fun calibrating(accuracy: HeadingAccuracy = HeadingAccuracy.UNRELIABLE) {
        smoother.reset()
        axisSelector.reset()
        lastSampleTimestamp = 0L
        val next = HeadingState(status = HeadingStatus.CALIBRATING, accuracy = accuracy, source = source)
        if (mutableState.value != next) mutableState.value = next
    }

    companion object {
        private const val SILENT_FALLBACK_MILLIS = 2_000L
    }
}

private val HIGH_ACCURACY_ERROR_RADIANS = Math.toRadians(20.0)
private val MEDIUM_ACCURACY_ERROR_RADIANS = Math.toRadians(35.0)

internal fun rotationVectorAccuracy(rawAccuracy: Int, estimatedErrorRadians: Float?): HeadingAccuracy {
    val reported = rawAccuracy.toHeadingAccuracy()
    // Never display samples Android marks UNRELIABLE or NO_CONTACT; if a fused HAL stays stuck
    // at 0, HeadingController's 2s silent fallback switches to accelerometer + magnetometer.
    if (reported == HeadingAccuracy.UNRELIABLE) return HeadingAccuracy.UNRELIABLE
    if (estimatedErrorRadians == null || estimatedErrorRadians == -1f || estimatedErrorRadians == 0f) {
        // -1f (documented unavailable) and 0f (uninitialized HAL slot) carry no positive error bound.
        return reported
    }
    if (!estimatedErrorRadians.isFinite() || estimatedErrorRadians < 0f) {
        return HeadingAccuracy.UNRELIABLE
    }
    val fromError = when {
        estimatedErrorRadians <= HIGH_ACCURACY_ERROR_RADIANS -> HeadingAccuracy.HIGH
        estimatedErrorRadians <= MEDIUM_ACCURACY_ERROR_RADIANS -> HeadingAccuracy.MEDIUM
        estimatedErrorRadians <= HeadingSamplePolicy.MAX_ESTIMATED_ERROR_RADIANS -> HeadingAccuracy.LOW
        else -> HeadingAccuracy.UNRELIABLE
    }
    return if (fromError.ordinal < reported.ordinal) fromError else reported
}

private fun Int.toHeadingAccuracy(): HeadingAccuracy = when (this) {
    SensorManager.SENSOR_STATUS_ACCURACY_HIGH -> HeadingAccuracy.HIGH
    SensorManager.SENSOR_STATUS_ACCURACY_MEDIUM -> HeadingAccuracy.MEDIUM
    SensorManager.SENSOR_STATUS_ACCURACY_LOW -> HeadingAccuracy.LOW
    else -> HeadingAccuracy.UNRELIABLE
}
