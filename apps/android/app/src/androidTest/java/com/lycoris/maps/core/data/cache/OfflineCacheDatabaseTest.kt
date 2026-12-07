package com.lycoris.maps.core.data.cache

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lycoris.maps.core.model.GeoBounds
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.model.Marker
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class OfflineCacheDatabaseTest {
    private lateinit var db: OfflineCacheDatabase
    private val origin = "https://api.lycoris-map.com/"

    @Before
    fun setUp() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        db = Room.inMemoryDatabaseBuilder(context, OfflineCacheDatabase::class.java)
            .allowMainThreadQueries()
            .build()
    }

    @After
    fun tearDown() {
        db.close()
    }

    @Test
    fun roomSqlQueriesEnforcePublicTrimOwnerPruningAndCrossInstanceInvalidation() = runBlocking {
        val proc1 = RoomOfflineReadCache(db.cache(), maxPublicPerScope = 2, instanceId = "proc-1")
        proc1.savePublicMarkers(
            origin,
            Language.EN,
            listOf(
                marker(1, "A"),
                marker(2, "B"),
                marker(3, "Private", isPublic = false, reviewStatus = "PENDING"),
            ),
        )
        assertEquals(setOf(1L, 2L), proc1.loadPublicMarkers(origin, Language.EN, GeoBounds(30.0, 32.0, 120.0, 122.0)).map { it.id }.toSet())
        assertNull(proc1.loadPublicMarker(origin, Language.EN, 3L))

        val gen1 = proc1.privateGeneration()
        proc1.saveFavorites(origin, "user-a", Language.EN, listOf(marker(10, "FavA", isPublic = false, reviewStatus = "PENDING")), gen1)
        proc1.saveFavorites(origin, "user-b", Language.EN, listOf(marker(11, "FavB", isPublic = false, reviewStatus = "PENDING")), gen1)

        val proc2 = RoomOfflineReadCache(db.cache(), maxPublicPerScope = 2, instanceId = "proc-2")
        proc2.pruneOtherOwners(origin, "user-a")
        assertEquals(listOf(10L), proc2.loadFavorites(origin, "user-a", Language.EN).map { it.id })
        assertTrue(proc2.loadFavorites(origin, "user-b", Language.EN).isEmpty())

        val cutoff = proc2.beginPrivateInvalidation()
        assertTrue(proc2.loadFavorites(origin, "user-a", Language.EN).isEmpty())
        proc2.clearPrivateUpTo(cutoff)
        assertTrue(db.cache().queryFavorites(origin, "user-a", Language.EN.tag).isEmpty())
    }

    private fun marker(
        id: Long,
        title: String,
        isPublic: Boolean = true,
        reviewStatus: String = "APPROVED",
    ) = Marker(
        id = id,
        version = 1L,
        lat = 31.23,
        lng = 121.47,
        category = "accessible_toilet",
        title = title,
        contentLanguage = "en",
        isPublic = isPublic,
        reviewStatus = reviewStatus,
    )
}
