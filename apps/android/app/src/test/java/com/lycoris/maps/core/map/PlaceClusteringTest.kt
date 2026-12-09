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

    @Test fun displayHeadingCarriesAccuracyTierAndRejectsUnreliableOrCalibrating() {
        val valid = HeadingState(
            HeadingStatus.READY,
            magneticDegrees = 359.0,
            trueDegrees = 1.0,
            accuracy = HeadingAccuracy.HIGH,
            elapsedRealtimeNanos = 10_000_000_000L,
        )
        assertEquals(HeadingDisplay(1.0, lowAccuracy = false), displayHeading(valid))
        assertEquals(HeadingDisplay(359.0, lowAccuracy = false), displayHeading(valid.copy(trueDegrees = null)))
        assertEquals(HeadingDisplay(1.0, lowAccuracy = false), displayHeading(valid.copy(accuracy = HeadingAccuracy.MEDIUM)))
        assertEquals(HeadingDisplay(1.0, lowAccuracy = true), displayHeading(valid.copy(accuracy = HeadingAccuracy.LOW)))
        assertNull(displayHeading(valid.copy(accuracy = HeadingAccuracy.UNRELIABLE)))
        assertNull(displayHeading(valid.copy(status = HeadingStatus.CALIBRATING)))
        assertNull(displayHeading(valid.copy(trueDegrees = Double.NaN)))
        assertNull(displayHeading(null))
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

    @Test fun googleAndTencentCoincidentSymbolSelectionCyclesThroughIdenticalCoordinates() {
        val symbols = PlaceSymbols.from(
            listOf(
                marker(101, lat = 31.2304, lng = 121.4737),
                marker(202, lat = 31.2304, lng = 121.4737),
                marker(303, lat = 31.2400, lng = 121.4800),
            ),
        )
        val topTapped = symbols.first { it.id == 202L }
        val first = selectCoincidentSymbol(topTapped, symbols, emptyList(), -1)
        assertEquals(101L, first.id)
        assertEquals(listOf(101L, 202L), first.tiedIds)

        val second = selectCoincidentSymbol(topTapped, symbols, first.tiedIds, first.tiedIndex)
        assertEquals(202L, second.id)

        val wrapped = selectCoincidentSymbol(topTapped, symbols, second.tiedIds, second.tiedIndex)
        assertEquals(101L, wrapped.id)

        // Distinct marker resets tie cycling and selects itself directly.
        val far = symbols.first { it.id == 303L }
        val isolated = selectCoincidentSymbol(far, symbols, wrapped.tiedIds, wrapped.tiedIndex)
        assertEquals(303L, isolated.id)
        assertTrue(isolated.tiedIds.isEmpty())
    }

    @Test fun nativeMarkerCapKeepsAllBelowLimitAndDistributesAcrossGridWhenDense() {
        val small = PlaceSymbols.from((1L..50L).map { marker(it, lat = 31.0 + it * 0.01, lng = 121.0) })
        val camera = MapCamera(latitude = 31.23, longitude = 121.47, zoom = 6.0)
        val bounds = MapBounds(south = 20.0, north = 45.0, west = 100.0, east = 130.0)
        assertEquals(small, selectNativeMarkerSymbols(small, bounds, camera, maxMarkers = 250))

        // Build 600 markers across two distinct cities (Shanghai + Beijing) plus one distant selected place.
        val denseMarkers = (1L..400L).map {
            marker(it, lat = 31.0 + (it % 20) * 0.02, lng = 121.0 + (it / 20) * 0.02)
        } + (401L..600L).map {
            val offset = it - 400
            marker(it, lat = 39.5 + (offset % 10) * 0.02, lng = 116.0 + (offset / 10) * 0.02)
        } + marker(9999L, lat = 23.13, lng = 113.26)
        val denseSymbols = PlaceSymbols.from(denseMarkers)

        val capped = selectNativeMarkerSymbols(
            symbols = denseSymbols,
            visibleBounds = bounds,
            camera = camera,
            priorityPlaceId = 9999L,
            maxMarkers = 120,
        )
        assertEquals(120, capped.size)
        assertTrue("Selected priority place must always survive capping", capped.any { it.id == 9999L })
        assertTrue("Shanghai area stays represented", capped.any { it.id in 1L..400L })
        assertTrue("Beijing area stays represented across geographic grid", capped.any { it.id in 401L..600L })
        // Deterministic regardless of input order.
        assertEquals(
            capped,
            selectNativeMarkerSymbols(denseSymbols.reversed(), bounds, camera, priorityPlaceId = 9999L, maxMarkers = 120),
        )
    }
}
