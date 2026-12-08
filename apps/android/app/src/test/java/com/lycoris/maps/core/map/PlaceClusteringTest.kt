package com.lycoris.maps.core.map

import com.lycoris.maps.core.device.HeadingAccuracy
import com.lycoris.maps.core.device.HeadingState
import com.lycoris.maps.core.device.HeadingStatus
import com.lycoris.maps.core.model.Marker
import com.lycoris.maps.core.model.PlaceCategory
import org.junit.Assert.*
import org.junit.Test

class PlaceClusteringTest {
    private fun marker(id: Long, category: String = "baby_room", lat: Double = 31.2304, lng: Double = 121.4737) =
        Marker(id, lat, lng, category, "Synthetic $id")

    @Test fun nearbyPlacesNeverClusterAndStayIndividualColoredPins() {
        val result = PlaceSymbols.from((1L..30L).map(::marker))
        assertEquals(30, result.size)
        assertEquals((1L..30L).toList(), result.map { it.id })
        assertTrue(result.all { it.category == PlaceCategory.BABY_ROOM })
    }

    @Test fun mixedCategoriesAndUnknownCategoryStayIndividualWithExpectedCategory() {
        val result = PlaceSymbols.from(
            (1L..12L).map { marker(it, if (it == 1L) "friendly_clinic" else "baby_room") } +
                marker(13, "unknown_category"),
        )
        assertEquals(13, result.size)
        assertEquals(PlaceCategory.FRIENDLY_CLINIC, result.first { it.id == 1L }.category)
        assertEquals(PlaceCategory.BABY_ROOM, result.first { it.id == 2L }.category)
        assertEquals(PlaceCategory.OTHER, result.first { it.id == 13L }.category)
    }

    @Test fun orderingAndIdentifiersAreStableAcrossInputOrder() {
        val points = (1L..30L).map { marker(Long.MAX_VALUE - it, lng = if (it < 15) 121.47 else 122.0) }
        val expected = PlaceSymbols.from(points)
        assertEquals(expected, PlaceSymbols.from(points.reversed()))
        assertEquals(points.map { it.id }.sorted(), expected.map { it.id })
        val single = PlaceSymbols.from(listOf(marker(Long.MAX_VALUE))).single()
        assertEquals("p:9223372036854775807", single.key)
    }

    @Test fun invalidDeactivatedAndDuplicatePointsAreFilteredDeterministically() {
        val points = (1L..9L).map(::marker) + marker(9).copy(version = 2, lat = 31.24) +
            marker(10).copy(lat = Double.NaN) + marker(11).copy(deactivated = true) + marker(-1)
        val result = PlaceSymbols.from(points)
        assertEquals(9, result.size)
        assertEquals(31.24, result.first { it.id == 9L }.latitude, 0.0)
        assertEquals(result, PlaceSymbols.from(points.reversed()))
    }

    @Test fun headingAcceptsLowAccuracyAndMinorClockSkewWhileRejectingStaleOrUnreliable() {
        val now = 10_000_000_000L
        val valid = HeadingState(HeadingStatus.READY, magneticDegrees = 359.0, trueDegrees = 1.0,
            accuracy = HeadingAccuracy.HIGH, elapsedRealtimeNanos = now)
        assertEquals(1.0, reliableHeadingDegrees(valid, now)!!, 0.0)
        assertEquals(359.0, reliableHeadingDegrees(valid.copy(trueDegrees = null), now)!!, 0.0)
        assertEquals(1.0, reliableHeadingDegrees(valid.copy(accuracy = HeadingAccuracy.LOW), now)!!, 0.0)
        assertEquals(1.0, reliableHeadingDegrees(valid.copy(elapsedRealtimeNanos = now + 100_000_000L), now)!!, 0.0)
        assertNull(reliableHeadingDegrees(valid.copy(accuracy = HeadingAccuracy.UNRELIABLE), now))
        assertNull(reliableHeadingDegrees(valid.copy(status = HeadingStatus.CALIBRATING), now))
        assertNull(reliableHeadingDegrees(valid.copy(elapsedRealtimeNanos = now - 3_000_000_000L), now))
        assertNull(reliableHeadingDegrees(valid.copy(elapsedRealtimeNanos = now + 1_000_000_000L), now))
        assertNull(reliableHeadingDegrees(valid.copy(trueDegrees = Double.NaN), now))
        assertEquals(1.0, displayHeadingDegrees(valid.copy(accuracy = HeadingAccuracy.LOW))!!, 0.0)
        assertNull(displayHeadingDegrees(valid.copy(accuracy = HeadingAccuracy.UNRELIABLE)))
        assertNull(displayHeadingDegrees(valid.copy(status = HeadingStatus.CALIBRATING)))
    }

    @Test fun colocatedHitsCycleThroughAllTiedIdsOnRepeatedTaps() {
        val tied = listOf(PlaceHit(10L, 4f), PlaceHit(20L, 4f), PlaceHit(30L, 4.5f), PlaceHit(40L, 400f))
        val first = selectPlaceHit(tied, emptyList(), -1)!!
        assertEquals(10L, first.id)
        val second = selectPlaceHit(tied, first.tiedIds, first.tiedIndex)!!
        assertEquals(20L, second.id)
        val third = selectPlaceHit(tied, second.tiedIds, second.tiedIndex)!!
        assertEquals(30L, third.id)
        val wrapped = selectPlaceHit(tied, third.tiedIds, third.tiedIndex)!!
        assertEquals(10L, wrapped.id)

        // Single closest pin does not include distant candidates and resets tie tracking.
        val distinct = selectPlaceHit(listOf(PlaceHit(7L, 1f), PlaceHit(8L, 100f)), first.tiedIds, first.tiedIndex)!!
        assertEquals(7L, distinct.id)
        assertTrue(distinct.tiedIds.isEmpty())
    }
}
