package com.lycoris.maps.core.device

import org.junit.Assert.*
import org.junit.Test

class DevicePoliciesTest {
    private fun fix(
        elapsed: Long = 100_000_000_000L,
        latitude: Double = 31.2,
        longitude: Double = 121.4,
        accuracy: Float = 15f,
        approximate: Boolean = false,
    ) = DeviceLocation(latitude, longitude, accuracy, null, 1_750_000_000_000L, elapsed, approximate)

    @Test fun `coarse fix is usable without pretending it is precise`() {
        val coarse = fix(accuracy = 2500f, approximate = true)
        assertTrue(LocationFixPolicy.isValid(coarse, 110_000_000_000L))
        assertTrue(coarse.approximate)
    }

    @Test fun `invalid stale future and reboot fixes are rejected`() {
        assertFalse(LocationFixPolicy.isValid(fix(latitude = Double.NaN), 110_000_000_000L))
        assertFalse(LocationFixPolicy.isValid(fix(latitude = 91.0), 110_000_000_000L))
        assertFalse(LocationFixPolicy.isValid(fix(longitude = -181.0), 110_000_000_000L))
        assertFalse(LocationFixPolicy.isValid(fix(accuracy = 0f), 110_000_000_000L))
        assertFalse(LocationFixPolicy.isValid(fix(accuracy = Float.POSITIVE_INFINITY), 110_000_000_000L))
        assertFalse(LocationFixPolicy.isValid(fix(elapsed = 0), 110_000_000_000L))
        assertFalse(LocationFixPolicy.isValid(fix(), 161_000_000_000L))
        assertFalse(LocationFixPolicy.isValid(fix(), 99_000_000_000L))
        assertTrue(LocationFixPolicy.isValid(fix(), 160_000_000_000L))
    }

    @Test fun `an older provider cannot overwrite a new fix`() {
        assertFalse(LocationFixPolicy.shouldReplace(fix(), fix(elapsed = 99_000_000_000L, accuracy = 1f)))
        assertTrue(LocationFixPolicy.shouldReplace(fix(), fix(elapsed = 101_000_000_000L, accuracy = 100f)))
        assertFalse(LocationFixPolicy.shouldReplace(fix(), fix(elapsed = 101_000_000_000L, accuracy = 500f)))
        assertTrue(LocationFixPolicy.shouldReplace(fix(), fix(elapsed = 116_000_000_000L, accuracy = 500f)))
        assertTrue(LocationFixPolicy.shouldReplace(fix(), fix(accuracy = 5f)))
        assertFalse(LocationFixPolicy.shouldReplace(fix(), fix(accuracy = 20f)))
    }

    @Test fun `heading interpolation crosses north in the short direction`() {
        assertEquals(0.0, HeadingMath.interpolate(359.0, 1.0, 0.5), 1e-9)
        assertEquals(0.0, HeadingMath.interpolate(1.0, 359.0, 0.5), 1e-9)
        assertEquals(350.0, HeadingMath.normalize(-10.0), 1e-9)
        assertEquals(30.0, HeadingMath.relativeToMap(10.0, 340.0), 1e-9)
        assertEquals(5.0, HeadingMath.trueNorth(355.0, 10.0), 1e-9)
    }

    @Test fun `time based smoothing is frame rate independent`() {
        val oneFrame = HeadingMath.interpolate(355.0, 5.0, HeadingMath.smoothingFraction(100_000_000L))
        var twoFrames = HeadingMath.interpolate(355.0, 5.0, HeadingMath.smoothingFraction(50_000_000L))
        twoFrames = HeadingMath.interpolate(twoFrames, 5.0, HeadingMath.smoothingFraction(50_000_000L))
        assertEquals(oneFrame, twoFrames, 1e-9)
        assertEquals(0.0, HeadingMath.smoothingFraction(-1L), 0.0)
    }

    @Test fun `heading smoother ignores late samples and resets after a stale gap`() {
        val smoother = HeadingSmoother()
        assertEquals(359.0, smoother.update(359.0, 1_000_000_000L)!!, 1e-9)
        assertNull(smoother.update(180.0, 1_000_000_000L))
        assertNull(smoother.update(180.0, 999_999_999L))
        val nearNorth = smoother.update(1.0, 1_100_000_000L)!!
        assertTrue(nearNorth > 359.0 || nearNorth < 1.0)
        assertEquals(180.0, smoother.update(180.0, 4_000_000_000L)!!, 1e-9)
        smoother.reset()
        assertEquals(90.0, smoother.update(90.0, 5_000_000_000L)!!, 1e-9)
    }

    @Test fun `compass rejects unreliable status zero-error inflation and over-45-degree errors while clamping reported accuracy`() {
        assertFalse(HeadingSamplePolicy.canUse(HeadingAccuracy.UNRELIABLE, 1L, 1L))
        assertTrue(HeadingSamplePolicy.canUse(HeadingAccuracy.LOW, 1L, 1L))
        assertFalse(HeadingSamplePolicy.canUse(HeadingAccuracy.HIGH, 0L, 1L))
        assertTrue(HeadingSamplePolicy.canUse(HeadingAccuracy.HIGH, 100_000_001L, 1L))
        assertFalse(HeadingSamplePolicy.canUse(HeadingAccuracy.HIGH, 600_000_002L, 1L))
        assertFalse(HeadingSamplePolicy.canUse(HeadingAccuracy.HIGH, 1L, 3_000_000_000L))
        assertFalse(HeadingSamplePolicy.canUse(HeadingAccuracy.HIGH, 1L, 1L, Float.NaN))
        // 45° (~0.785 rad) limit: 0.7f (~40°) is usable, 0.85f (~49°) and 1.0f (~57°) are rejected.
        assertTrue(HeadingSamplePolicy.canUse(HeadingAccuracy.LOW, 1L, 1L, 0.7f))
        assertFalse(HeadingSamplePolicy.canUse(HeadingAccuracy.HIGH, 1L, 1L, 0.85f))
        assertFalse(HeadingSamplePolicy.canUse(HeadingAccuracy.HIGH, 1L, 1L, 1f))
        assertTrue(HeadingSamplePolicy.canUse(HeadingAccuracy.MEDIUM, 1L, 1L, -1f))
        assertTrue(HeadingSamplePolicy.canUse(HeadingAccuracy.HIGH, 1L, 1L, 0.1f))
        assertNull(HeadingState(HeadingStatus.CALIBRATING, magneticDegrees = 10.0).degrees)

        // Android SENSOR_STATUS_UNRELIABLE (0) and SENSOR_STATUS_NO_CONTACT (-1) must NEVER be promoted.
        assertEquals(HeadingAccuracy.UNRELIABLE, rotationVectorAccuracy(0, null))
        assertEquals(HeadingAccuracy.UNRELIABLE, rotationVectorAccuracy(0, -1f))
        assertEquals(HeadingAccuracy.UNRELIABLE, rotationVectorAccuracy(0, 0f))
        assertEquals(HeadingAccuracy.UNRELIABLE, rotationVectorAccuracy(0, 0.2f))
        assertEquals(HeadingAccuracy.UNRELIABLE, rotationVectorAccuracy(-1, 0.1f))

        // Valid reported accuracy is preserved when error is absent/0/-1 and clamped downward by larger errors.
        assertEquals(HeadingAccuracy.HIGH, rotationVectorAccuracy(3, null))
        assertEquals(HeadingAccuracy.HIGH, rotationVectorAccuracy(3, -1f))
        assertEquals(HeadingAccuracy.HIGH, rotationVectorAccuracy(3, 0f))
        assertEquals(HeadingAccuracy.HIGH, rotationVectorAccuracy(3, 0.2f))
        assertEquals(HeadingAccuracy.MEDIUM, rotationVectorAccuracy(3, 0.5f))
        assertEquals(HeadingAccuracy.LOW, rotationVectorAccuracy(3, 0.7f))
        assertEquals(HeadingAccuracy.UNRELIABLE, rotationVectorAccuracy(3, 0.9f))
        assertEquals(HeadingAccuracy.UNRELIABLE, rotationVectorAccuracy(3, Float.NaN))
        assertEquals(HeadingAccuracy.LOW, rotationVectorAccuracy(1, 0.1f))
    }

    @Test fun `screen top projection preserves compass quadrants and rejects vertical ambiguity`() {
        assertEquals(0.0, HeadingSamplePolicy.projectedBearing(0f, 1f)!!, 1e-9)
        assertEquals(90.0, HeadingSamplePolicy.projectedBearing(1f, 0f)!!, 1e-9)
        assertEquals(180.0, HeadingSamplePolicy.projectedBearing(0f, -1f)!!, 1e-9)
        assertEquals(270.0, HeadingSamplePolicy.projectedBearing(-1f, 0f)!!, 1e-9)
        assertNull(HeadingSamplePolicy.projectedBearing(0.001f, 0.001f))
        assertNull(HeadingSamplePolicy.projectedBearing(Float.NaN, 1f))
    }

    @Test fun `upright pitch sweep through vertical never flips heading 180 degrees`() {
        // Rotate a north-facing phone around its +X (East) axis from 0° (flat) through 90° (vertical)
        // to 115° (tilted slightly forward) and back to 0°: bearing must remain 0° (North) throughout.
        val selector = HeadingAxisSelector()
        val sweep = listOf(0, 15, 30, 45, 60, 75, 85, 89, 90, 91, 95, 96, 105, 115, 96, 90, 60, 35, 25, 0)
        for (pitchDeg in sweep) {
            val rad = Math.toRadians(pitchDeg.toDouble())
            val c = kotlin.math.cos(rad).toFloat()
            val s = kotlin.math.sin(rad).toFloat()
            // Rotation matrix mapping device (X=East, Y=top, Z=out-of-screen) to world (East, North, Up):
            // X_dev -> (1, 0, 0), Y_dev -> (0, cos(p), sin(p)), Z_dev -> (0, -sin(p), cos(p))
            val matrix = floatArrayOf(
                1f, 0f, 0f,
                0f, c, -s,
                0f, s, c,
            )
            val bearing = selector.selectBearing(matrix)
            assertNotNull("Expected valid bearing at pitch=$pitchDeg", bearing)
            val delta = kotlin.math.abs(HeadingMath.shortestDelta(0.0, bearing!!))
            assertTrue("Bearing flipped at pitch=$pitchDeg: got $bearing (delta=$delta)", delta < 0.01)
        }
    }

    @Test fun `heading publish policy suppresses stationary timestamp churn while publishing real changes`() {
        val base = HeadingState(
            status = HeadingStatus.READY,
            magneticDegrees = 42.0,
            trueDegrees = 40.0,
            accuracy = HeadingAccuracy.MEDIUM,
            source = HeadingSource.ROTATION_VECTOR,
            elapsedRealtimeNanos = 1_000_000_000L,
        )
        // Stationary phone: identical or <1° jitter with advancing timestamp MUST NOT republish!
        assertFalse(HeadingPublishPolicy.shouldPublish(base, base.copy(elapsedRealtimeNanos = 1_020_000_000L)))
        assertFalse(HeadingPublishPolicy.shouldPublish(base, base.copy(trueDegrees = 40.4, elapsedRealtimeNanos = 1_040_000_000L)))
        // Real >=1° rotation, status/accuracy change, or true-north update MUST publish.
        assertTrue(HeadingPublishPolicy.shouldPublish(base, base.copy(trueDegrees = 41.2, elapsedRealtimeNanos = 1_060_000_000L)))
        assertTrue(HeadingPublishPolicy.shouldPublish(base, base.copy(status = HeadingStatus.CALIBRATING)))
        assertTrue(HeadingPublishPolicy.shouldPublish(base, base.copy(accuracy = HeadingAccuracy.HIGH)))
        assertTrue(HeadingPublishPolicy.shouldPublish(base, base.copy(trueDegrees = null)))
    }
}
