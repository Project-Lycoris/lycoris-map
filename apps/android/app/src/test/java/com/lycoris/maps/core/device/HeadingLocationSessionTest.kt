package com.lycoris.maps.core.device

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class HeadingLocationSessionTest {
    private val firstTime = 100_000_000_000L
    private fun fix(time: Long = firstTime, approximate: Boolean = false) =
        DeviceLocation(31.2, 121.4, if (approximate) 2500f else 15f, null,
            1_750_000_000_000L, time, approximate)

    private fun located(fix: DeviceLocation = fix(), status: LocationStatus = LocationStatus.READY) =
        LocationState(status, if (fix.approximate) LocationPermission.APPROXIMATE else LocationPermission.PRECISE, fix)

    private class Sensor {
        var running = false
        val events = mutableListOf<String>()
        var location: DeviceLocation? = null
        var retries = 0
        fun update(fix: DeviceLocation?) { location = fix; events += "location:${fix?.elapsedRealtimeNanos}" }
        fun start() { running = true; events += "start" }
        fun stop() { running = false; events += "stop" }
        fun retryIfInactive() { retries += 1; events += "retry" }
    }

    private fun TestScope.observe(locations: MutableStateFlow<LocationState>, sensor: Sensor, now: () -> Long = { firstTime }) =
        backgroundScope.launch {
            collectLocatedHeading(locations, now, sensor::update, sensor::start, sensor::stop, sensor::retryIfInactive)
        }

    @Test fun `heading starts immediately on session entry before location permission or fix`() = runTest {
        val locations = MutableStateFlow(LocationState(LocationStatus.PERMISSION_REQUIRED))
        val sensor = Sensor()
        val session = observe(locations, sensor)
        runCurrent()
        assertTrue("Heading must start immediately upon entering the app", sensor.running)
        assertNull(sensor.location)
        locations.value = LocationState(LocationStatus.ACQUIRING, LocationPermission.APPROXIMATE)
        runCurrent()
        assertTrue(sensor.running)
        assertNull(sensor.location)
        val coarse = fix(approximate = true)
        locations.value = located(coarse)
        runCurrent()
        assertTrue(sensor.running)
        assertEquals(coarse, sensor.location)
        assertEquals(1, sensor.events.count { it == "start" })
        assertEquals(1, sensor.retries)
        session.cancelAndJoin()
        assertFalse(sensor.running)
    }

    @Test fun `fresh location updates and reacquisition do not restart direction smoothing`() = runTest {
        var now = firstTime
        val locations = MutableStateFlow(located())
        val sensor = Sensor()
        val session = observe(locations, sensor) { now }
        runCurrent()
        locations.value = located(status = LocationStatus.ACQUIRING)
        runCurrent()
        assertTrue("A fresh retained fix remains usable while acquiring", sensor.running)
        now += 2_000_000_000L
        locations.value = located(fix(now))
        runCurrent()
        assertEquals(now, sensor.location?.elapsedRealtimeNanos)
        assertEquals(1, sensor.events.count { it == "start" })
        assertEquals(0, sensor.events.count { it == "stop" })
        assertEquals(1, sensor.retries)
        session.cancelAndJoin()
        assertFalse(sensor.running)
    }

    @Test fun `permission downgrade and revocation clear declination location while keeping compass active`() = runTest {
        val locations = MutableStateFlow(located())
        val sensor = Sensor()
        val session = observe(locations, sensor)
        runCurrent()
        assertTrue(sensor.running)
        assertNotNull(sensor.location)
        // refreshPermission clears the precise fix before beginning approximate acquisition.
        locations.value = LocationState(permission = LocationPermission.APPROXIMATE)
        runCurrent()
        assertTrue(sensor.running)
        assertNull(sensor.location)
        locations.value = located(fix(approximate = true))
        runCurrent()
        assertTrue(sensor.running)
        assertNotNull(sensor.location)
        locations.value = LocationState(LocationStatus.PERMISSION_REQUIRED)
        runCurrent()
        assertTrue(sensor.running)
        assertNull(sensor.location)
        assertEquals(1, sensor.events.count { it == "start" })
        assertEquals(2, sensor.retries)
        session.cancelAndJoin()
        assertFalse(sensor.running)
    }

    @Test fun `fix expiry and disabled providers clear stale declination location without stopping compass`() = runTest {
        var now = firstTime
        val locations = MutableStateFlow(located())
        val sensor = Sensor()
        val session = observe(locations, sensor) { now }
        runCurrent()
        assertNotNull(sensor.location)
        now += 60_001_000_000L
        // LocationController.watchFixExpiry emits ACQUIRING without the expired fix.
        locations.value = LocationState(LocationStatus.ACQUIRING, LocationPermission.PRECISE)
        runCurrent()
        assertTrue(sensor.running)
        assertNull(sensor.location)
        locations.value = located(fix(now))
        runCurrent()
        assertTrue(sensor.running)
        assertEquals(now, sensor.location?.elapsedRealtimeNanos)
        locations.value = LocationState(LocationStatus.DISABLED, LocationPermission.PRECISE)
        runCurrent()
        assertTrue(sensor.running)
        assertNull(sensor.location)
        session.cancelAndJoin()
        assertFalse(sensor.running)
    }

    @Test fun `rotation cancels the old session and replacement uses the current fix`() = runTest {
        val locations = MutableStateFlow(located())
        val oldSensor = Sensor()
        val oldSession = observe(locations, oldSensor)
        runCurrent()
        assertTrue(oldSensor.running)
        oldSession.cancelAndJoin()
        assertFalse(oldSensor.running)
        val replacement = Sensor()
        val newSession = observe(locations, replacement)
        runCurrent()
        assertTrue(replacement.running)
        assertEquals(locations.value.fix, replacement.location)
        assertEquals(1, oldSensor.events.count { it == "start" })
        newSession.cancelAndJoin()
        assertFalse(replacement.running)
    }

    @Test fun `background return rejects retained stopped and stale declination fixes while starting compass`() = runTest {
        var now = firstTime
        val locations = MutableStateFlow(located(status = LocationStatus.STOPPED))
        val sensor = Sensor()
        val session = observe(locations, sensor) { now }
        runCurrent()
        assertTrue(sensor.running)
        assertNull(sensor.location)
        now += 60_001_000_000L
        locations.value = located(status = LocationStatus.ACQUIRING)
        runCurrent()
        assertNull("An expired cached fix must not be applied to declination", sensor.location)
        locations.value = located(fix(now))
        runCurrent()
        assertEquals(now, sensor.location?.elapsedRealtimeNanos)
        session.cancelAndJoin()
        assertFalse(sensor.running)
    }
}
