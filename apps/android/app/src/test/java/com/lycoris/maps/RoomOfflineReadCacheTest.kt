package com.lycoris.maps

import com.lycoris.maps.core.data.AccountRepository
import com.lycoris.maps.core.data.cache.CachedFavoritePlaceEntity
import com.lycoris.maps.core.data.cache.CachedPublicPlaceEntity
import com.lycoris.maps.core.data.cache.OfflineCacheDao
import com.lycoris.maps.core.data.cache.RoomOfflineReadCache
import com.lycoris.maps.core.model.GeoBounds
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.model.Marker
import com.lycoris.maps.core.network.ApiClients
import com.lycoris.maps.core.network.MemoryCookiePersistence
import com.lycoris.maps.core.network.SessionCookieJar
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * Direct unit tests for [RoomOfflineReadCache], [SessionCookieJar] persisted owner support,
 * and cold-start offline favorite restoration.
 */
class RoomOfflineReadCacheTest {
    private val origin = "https://api.lycoris-map.com/"

    @Test
    fun publicCacheFiltersPrivateRowsAndTrimsOldestEntries() = runBlocking {
        val dao = InMemoryOfflineCacheDao()
        val cache = RoomOfflineReadCache(dao, maxPublicPerScope = 2, instanceId = "proc-1")
        val m1 = sampleMarker(1, "First")
        val m2 = sampleMarker(2, "Second")
        val m3 = sampleMarker(3, "Third")
        val privatePending = sampleMarker(4, "Private", isPublic = false, reviewStatus = "PENDING")

        cache.savePublicMarkers(origin, Language.EN, listOf(m1, privatePending))
        // Advance timestamps deterministically so trimPublic keeps newest 2.
        dao.shiftPublicSavedAt(1, -2000L)
        cache.savePublicMarkers(origin, Language.EN, listOf(m2))
        dao.shiftPublicSavedAt(2, -1000L)
        cache.savePublicMarkers(origin, Language.EN, listOf(m3))

        val loaded = cache.loadPublicMarkers(origin, Language.EN, GeoBounds(30.0, 32.0, 120.0, 122.0))
        assertEquals(setOf(2L, 3L), loaded.map { it.id }.toSet())
        assertNull(cache.loadPublicMarker(origin, Language.EN, 4L))
    }

    @Test
    fun privateCacheInvalidatesAcrossSimulatedProcessRestartsAndRejectsStaleWrites() = runBlocking {
        val dao = InMemoryOfflineCacheDao()
        val proc1 = RoomOfflineReadCache(dao, instanceId = "proc-1")
        val gen1 = proc1.privateGeneration()
        val favA = sampleMarker(10, "Owner A Fav", isPublic = false, reviewStatus = "PENDING")
        val favB = sampleMarker(11, "Owner B Fav", isPublic = false, reviewStatus = "PENDING")

        proc1.saveFavorites(origin, "user-a", Language.EN, listOf(favA), gen1)
        proc1.saveFavorites(origin, "user-b", Language.EN, listOf(favB), gen1)

        // Simulate a cold restart with a new RoomOfflineReadCache instanceId on the same DAO.
        val proc2 = RoomOfflineReadCache(dao, instanceId = "proc-2")
        assertEquals(listOf(10L), proc2.loadFavorites(origin, "user-a", Language.EN).map { it.id })

        // Prune other owners leaves only active owner intact.
        proc2.pruneOtherOwners(origin, "user-a")
        assertEquals(listOf(10L), proc2.loadFavorites(origin, "user-a", Language.EN).map { it.id })
        assertTrue(proc2.loadFavorites(origin, "user-b", Language.EN).isEmpty())

        // Synchronous invalidation immediately hides prior-process rows BEFORE clearPrivateUpTo runs.
        val staleGen = proc2.privateGeneration()
        val cutoff = proc2.beginPrivateInvalidation()
        assertTrue(proc2.loadFavorites(origin, "user-a", Language.EN).isEmpty())

        // A stale in-flight write captured before invalidation must be dropped.
        proc2.saveFavorites(origin, "user-a", Language.EN, listOf(favA), staleGen)
        assertTrue(proc2.loadFavorites(origin, "user-a", Language.EN).isEmpty())

        // clearPrivateUpTo deletes prior-process & invalidated rows; new generation writes remain visible.
        val freshGen = proc2.privateGeneration()
        proc2.saveFavorites(origin, "user-a", Language.EN, listOf(sampleMarker(12, "Fresh")), freshGen)
        proc2.clearPrivateUpTo(cutoff)
        assertEquals(listOf(12L), proc2.loadFavorites(origin, "user-a", Language.EN).map { it.id })
    }

    @Test
    fun cancellationExceptionIsRethrownNotSwallowed() = runBlocking {
        val cancellingDao = object : InMemoryOfflineCacheDao() {
            override suspend fun queryFavorites(origin: String, owner: String, language: String): List<CachedFavoritePlaceEntity> {
                throw CancellationException("cancelled")
            }
        }
        val cache = RoomOfflineReadCache(cancellingDao, instanceId = "proc-cancel")
        try {
            cache.loadFavorites(origin, "user-a", Language.EN)
            fail("Expected CancellationException to propagate")
        } catch (_: CancellationException) {
            // Expected.
        }
    }

    @Test
    fun coldStartOfflineRestoreLoadsPersistedOwnerFavoritesAndWipesOn401() = runBlocking {
        val dao = InMemoryOfflineCacheDao()
        val persistence = MemoryCookiePersistence()
        val server = MockWebServer()
        var mode = "online"
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (mode == "offline") {
                    return MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                }
                if (mode == "expired") {
                    return MockResponse().setResponseCode(401)
                }
                return when (request.path) {
                    "/api/login" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Set-Cookie", "LYCORIS_SESSION=abc; Path=/; Max-Age=3600; HttpOnly")
                        .setBody("""{"code":0,"data":{"publicId":"owner-1","username":"nora"}}""")
                    "/api/me" -> MockResponse()
                        .setResponseCode(200)
                        .setBody("""{"code":0,"data":{"publicId":"owner-1","username":"nora"}}""")
                    "/api/markers/me/favorites" -> MockResponse().setResponseCode(200).setBody("[99]")
                    "/api/markers/me/favorites/details?lang=en" -> MockResponse().setResponseCode(200).setBody(
                        """[{"id":99,"version":1,"lat":31.23,"lng":121.47,"category":"accessible_toilet","title":"Subway Saved","contentLanguage":"en","isPublic":false,"reviewStatus":"PENDING"}]""",
                    )
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
        val scope1 = CoroutineScope(SupervisorJob())
        val scope2 = CoroutineScope(SupervisorJob())
        try {
            val baseUrl = server.url("/").toString()
            val cache1 = RoomOfflineReadCache(dao, instanceId = "proc-1")
            val clients1 = ApiClients(baseUrl, SessionCookieJar(baseUrl.toHttpUrl(), persistence), "test")
            val repo1 = AccountRepository(clients1, scope1, offlineCache = cache1)
            repo1.login("nora", "secret123")
            repo1.refreshFavorites(Language.EN)
            assertEquals(listOf(99L), repo1.state.value.favoritePlaces.map { it.id })
            assertEquals("owner-1", clients1.cookies.persistedOwner())

            // Simulate process kill + cold launch while offline.
            mode = "offline"
            val cache2 = RoomOfflineReadCache(dao, instanceId = "proc-2")
            val clients2 = ApiClients(baseUrl, SessionCookieJar(baseUrl.toHttpUrl(), persistence), "test")
            val repo2 = AccountRepository(clients2, scope2, offlineCache = cache2)
            repo2.restore()
            assertNull(repo2.state.value.user)
            assertEquals("owner-1", repo2.state.value.offlineCachedOwner)

            repo2.loadOfflineFavorites(Language.EN)
            assertNull(repo2.state.value.user)
            assertEquals(false, repo2.state.value.favoritesInitialized)
            assertEquals(listOf(99L), repo2.state.value.favoritePlaces.map { it.id })

            // Network returns with 401 -> read-only offline favorites, cookie owner, and Room rows are wiped.
            mode = "expired"
            repo2.restore()
            assertNull(repo2.state.value.user)
            assertNull(repo2.state.value.offlineCachedOwner)
            assertTrue(repo2.state.value.favoritePlaces.isEmpty())
            assertNull(clients2.cookies.persistedOwner())
            assertTrue(cache2.loadFavorites(baseUrl, "owner-1", Language.EN).isEmpty())
        } finally {
            scope1.cancel()
            scope2.cancel()
            server.shutdown()
        }
    }

    @Test
    fun sessionCookieJarReadsLegacyCookieArraySnapshotCleanly() {
        val persistence = MemoryCookiePersistence()
        val future = System.currentTimeMillis() + 3_600_000L
        persistence.write(
            """[{"name":"LYCORIS_SESSION","value":"legacy","domain":"api.lycoris-map.com","path":"/","secure":true,"httpOnly":true,"hostOnly":true,"expiresAt":$future}]"""
                .encodeToByteArray(),
        )
        val jar = SessionCookieJar("https://api.lycoris-map.com/".toHttpUrl(), persistence)
        jar.restore()
        assertTrue(jar.hasCookies())
        assertNull(jar.persistedOwner())
        jar.saveOwner("owner-legacy")
        assertEquals("owner-legacy", jar.persistedOwner())
    }

    private fun sampleMarker(
        id: Long,
        title: String,
        isPublic: Boolean = true,
        reviewStatus: String = "APPROVED",
    ) = Marker(
        id = id,
        version = 1L,
        lat = 31.2304,
        lng = 121.4737,
        category = "accessible_toilet",
        title = title,
        contentLanguage = "en",
        isPublic = isPublic,
        reviewStatus = reviewStatus,
    )
}

private open class InMemoryOfflineCacheDao : OfflineCacheDao {
    private val publicRows = mutableListOf<CachedPublicPlaceEntity>()
    private val favoriteRows = mutableListOf<CachedFavoritePlaceEntity>()

    fun shiftPublicSavedAt(markerId: Long, deltaMs: Long) {
        val idx = publicRows.indexOfFirst { it.markerId == markerId }
        if (idx >= 0) {
            val row = publicRows[idx]
            publicRows[idx] = row.copy(savedAt = row.savedAt + deltaMs)
        }
    }

    override suspend fun upsertPublic(items: List<CachedPublicPlaceEntity>) {
        for (item in items) {
            publicRows.removeAll { it.origin == item.origin && it.language == item.language && it.markerId == item.markerId }
            publicRows += item
        }
    }

    override suspend fun queryPublicInBounds(
        origin: String,
        language: String,
        south: Double,
        north: Double,
        west: Double,
        east: Double,
    ): List<CachedPublicPlaceEntity> = publicRows
        .filter { it.origin == origin && it.language == language && it.lat in south..north && it.lng in west..east }
        .sortedByDescending { it.savedAt }
        .take(500)

    override suspend fun getPublic(origin: String, language: String, id: Long): CachedPublicPlaceEntity? =
        publicRows.firstOrNull { it.origin == origin && it.language == language && it.markerId == id }

    override suspend fun deletePublic(origin: String, id: Long) {
        publicRows.removeAll { it.origin == origin && it.markerId == id }
    }

    override suspend fun clearPublic(origin: String) {
        publicRows.removeAll { it.origin == origin }
    }

    override suspend fun trimPublic(origin: String, language: String, limit: Int) {
        val keep = publicRows
            .filter { it.origin == origin && it.language == language }
            .sortedByDescending { it.savedAt }
            .take(limit)
            .map { it.markerId }
            .toSet()
        publicRows.removeAll { it.origin == origin && it.language == language && it.markerId !in keep }
    }

    override suspend fun deleteFavoritesForScope(origin: String, owner: String, language: String) {
        favoriteRows.removeAll { it.origin == origin && it.ownerPublicId == owner && it.language == language }
    }

    override suspend fun upsertFavorites(items: List<CachedFavoritePlaceEntity>) {
        for (item in items) {
            favoriteRows.removeAll {
                it.origin == item.origin && it.ownerPublicId == item.ownerPublicId &&
                    it.language == item.language && it.markerId == item.markerId
            }
            favoriteRows += item
        }
    }

    override suspend fun queryFavorites(origin: String, owner: String, language: String): List<CachedFavoritePlaceEntity> =
        favoriteRows
            .filter { it.origin == origin && it.ownerPublicId == owner && it.language == language }
            .sortedBy { it.sortOrder }

    override suspend fun deleteFavorite(origin: String, owner: String, id: Long) {
        favoriteRows.removeAll { it.origin == origin && it.ownerPublicId == owner && it.markerId == id }
    }

    override suspend fun deleteOtherOwners(origin: String, activeOwner: String) {
        favoriteRows.removeAll { it.origin == origin && it.ownerPublicId != activeOwner }
    }

    override suspend fun deleteFavoritesInvalidated(instanceId: String, upToGeneration: Long) {
        favoriteRows.removeAll { it.cacheInstance != instanceId || it.cacheGeneration <= upToGeneration }
    }

    override suspend fun clearAllFavorites() {
        favoriteRows.clear()
    }
}
