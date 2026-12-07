package com.lycoris.maps

import com.lycoris.maps.app.filterPlaces
import com.lycoris.maps.core.data.AccountRepository
import com.lycoris.maps.core.data.PlaceRepository
import com.lycoris.maps.core.data.cache.OfflineReadCache
import com.lycoris.maps.core.model.GeoBounds
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.model.Marker
import com.lycoris.maps.core.model.PlaceCategory
import com.lycoris.maps.core.model.Submission
import com.lycoris.maps.core.model.SubmissionReason
import com.lycoris.maps.core.model.hoursLabel
import com.lycoris.maps.core.network.ApiClients
import com.lycoris.maps.core.network.ApiFailure
import com.lycoris.maps.core.network.LycorisJson
import com.lycoris.maps.core.network.MemoryCookiePersistence
import com.lycoris.maps.core.network.SessionCookieJar
import com.lycoris.maps.feature.account.AccountPage
import com.lycoris.maps.feature.account.accountFailureMessage
import java.time.Instant
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class MobileOverhaulTest {

    @Test
    fun login42933ParsesBodyRetryAfterSetsLockoutAndClearsOnSuccess() = runTest {
        val server = MockWebServer()
        var locked = true
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/api/login" -> if (locked) {
                    MockResponse().setResponseCode(429)
                        .setBody("""{"code":42933,"data":{"retryAfterSeconds":75}}""")
                } else {
                    MockResponse().setResponseCode(200)
                        .addHeader("Set-Cookie", "LYCORIS_SESSION=ok; Path=/; HttpOnly")
                        .setBody("""{"code":0,"data":{"publicId":"u1","username":"nora"}}""")
                }
                else -> MockResponse().setResponseCode(404)
            }
        }
        server.start()
        try {
            val base = server.url("/")
            val clients = ApiClients(base.toString(), SessionCookieJar(base, MemoryCookiePersistence()), "LycorisAndroid/Test")
            val dispatcher = StandardTestDispatcher(testScheduler)
            val accounts = AccountRepository(clients, backgroundScope, io = dispatcher)
            val before = System.currentTimeMillis()
            val failure = runCatching { accounts.login("nora", "bad") }.exceptionOrNull() as? ApiFailure.Http
            assertNotNull(failure)
            assertEquals(429, failure!!.status)
            assertEquals(42933, failure.serviceCode)
            assertEquals(75, failure.retryAfterSeconds)
            assertTrue(accounts.state.value.loginLockedUntilMs >= before + 70_000L)
            assertEquals("Too many sign-in attempts. Try again later.", accountFailureMessage(failure, Language.EN, AccountPage.LOGIN))
            assertEquals("登录尝试次数过多，请稍后再试。", accountFailureMessage(failure, Language.ZH, AccountPage.LOGIN))

            locked = false
            val user = accounts.login("nora", "good")
            assertEquals("u1", user.publicId)
            assertEquals(0L, accounts.state.value.loginLockedUntilMs)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun submissionsDecodeHandle404GracefullyAndDeleteMarkerPrunesStateAndCache() = runTest {
        val server = MockWebServer()
        var submissions404 = false
        var deleted = false
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/login" -> MockResponse().setResponseCode(200)
                    .addHeader("Set-Cookie", "LYCORIS_SESSION=ok; Path=/; HttpOnly")
                    .setBody("""{"code":0,"data":{"publicId":"owner-1","username":"owner"}}""")
                request.path?.startsWith("/api/markers/me/submissions") == true -> if (submissions404) {
                    MockResponse().setResponseCode(404)
                } else {
                    MockResponse().setResponseCode(200).setBody(
                        """[
                            {"kind":"marker","id":5,"markerId":10,"markerTitle":"Park Toilet","status":"APPROVED","reviewNote":null,"createdAt":"2026-12-01T08:00:00Z"},
                            {"kind":"edit","id":5,"markerId":10,"markerTitle":"Park Toilet","status":"REJECTED","reviewNote":"Information is inaccurate · blurry","createdAt":"2026-12-02T08:00:00Z"}
                        ]""",
                    )
                }
                request.path == "/api/markers/10" && request.method == "DELETE" -> {
                    deleted = true
                    MockResponse().setResponseCode(200)
                }
                else -> MockResponse().setResponseCode(404)
            }
        }
        server.start()
        try {
            val base = server.url("/")
            val cache = FakeOfflineCache()
            val clients = ApiClients(base.toString(), SessionCookieJar(base, MemoryCookiePersistence()), "LycorisAndroid/Test")
            val dispatcher = StandardTestDispatcher(testScheduler)
            val accounts = AccountRepository(clients, backgroundScope, io = dispatcher, offlineCache = cache)
            accounts.login("owner", "secret")

            accounts.refreshSubmissions(Language.ZH)
            assertTrue(accounts.state.value.submissionsSupported)
            assertEquals(listOf("marker-5", "edit-5"), accounts.state.value.submissions.map { it.stableKey })
            assertEquals("信息不准确 · blurry", SubmissionReason.localized(accounts.state.value.submissions[1].reviewNote!!, chinese = true))

            accounts.deleteMarker(10L)
            assertTrue(deleted)
            assertTrue(accounts.state.value.submissions.isEmpty())

            submissions404 = true
            accounts.refreshSubmissions(Language.EN)
            assertFalse(accounts.state.value.submissionsSupported)
            assertNull(accounts.state.value.failure)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun offlineReadCacheServesPublicViewportAndWipesPrivateFavoritesOnLogout() = runTest {
        val server = MockWebServer()
        var failNetwork = false
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (failNetwork) return MockResponse().setSocketPolicy(okhttp3.mockwebserver.SocketPolicy.DISCONNECT_AFTER_REQUEST)
                return when {
                    request.path?.startsWith("/api/markers/viewport") == true -> MockResponse().setResponseCode(200).setBody(
                        """[{"id":42,"lat":31.23,"lng":121.47,"category":"accessible_toilet","title":"Metro Station","isPublic":true,"reviewStatus":"APPROVED"}]""",
                    )
                    request.path == "/api/login" -> MockResponse().setResponseCode(200)
                        .addHeader("Set-Cookie", "LYCORIS_SESSION=ok; Path=/; HttpOnly")
                        .setBody("""{"code":0,"data":{"publicId":"u-a","username":"a"}}""")
                    request.path == "/api/logout" -> MockResponse().setResponseCode(200).setBody("""{"code":0,"data":null}""")
                    request.path == "/api/markers/me/favorites" -> MockResponse().setResponseCode(200).setBody("[42]")
                    request.path?.startsWith("/api/markers/me/favorites/details") == true -> MockResponse().setResponseCode(200).setBody(
                        """[{"id":42,"lat":31.23,"lng":121.47,"category":"accessible_toilet","title":"Metro Station","isPublic":true,"reviewStatus":"APPROVED"}]""",
                    )
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
        try {
            val base = server.url("/")
            val cache = FakeOfflineCache()
            val clients = ApiClients(base.toString(), SessionCookieJar(base, MemoryCookiePersistence()), "LycorisAndroid/Test")
            val dispatcher = StandardTestDispatcher(testScheduler)
            val accounts = AccountRepository(clients, backgroundScope, io = dispatcher, offlineCache = cache)
            val places = PlaceRepository(clients.publicApi, backgroundScope, accounts, offlineCache = cache, origin = base.toString())
            val bounds = GeoBounds(31.0, 32.0, 121.0, 122.0)

            places.loadViewport(bounds, Language.EN).join()
            assertEquals(listOf(42L), places.viewport.value.places.map { it.id })

            accounts.login("a", "pw")
            accounts.refreshFavorites(Language.EN)
            assertEquals(listOf(42L), accounts.state.value.favoritePlaces.map { it.id })

            // Simulate fresh app session offline: public cache serves viewport cleanly.
            failNetwork = true
            val offlinePlaces = PlaceRepository(clients.publicApi, backgroundScope, accounts, offlineCache = cache, origin = base.toString())
            offlinePlaces.loadViewport(bounds, Language.EN).join()
            assertEquals(listOf(42L), offlinePlaces.viewport.value.places.map { it.id })

            // Logout immediately wipes private favorites cache while keeping public cache intact.
            failNetwork = false
            accounts.logout()
            advanceUntilIdle()
            assertTrue(cache.loadFavorites(base.toString(), "u-a", Language.EN).isEmpty())
            assertEquals(listOf(42L), cache.loadPublicMarkers(base.toString(), Language.EN, bounds).map { it.id })
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun filterPlacesAndOvernightHoursLabelMatchCrossPlatformContract() {
        val openToilet = Marker(1, 31.2, 121.4, "accessible_toilet", "Open Toilet", openTimeStart = "00:00", openTimeEnd = "00:00", hoursTimezone = "Asia/Shanghai")
        val overnightNursing = Marker(2, 31.2, 121.4, "baby_room", "Overnight", openTimeStart = "21:00", openTimeEnd = "06:00", hoursTimezone = "Asia/Shanghai")

        assertEquals("21:00–06:00 (next day)", overnightNursing.hoursLabel(chinese = false))
        assertEquals("21:00–06:00（次日）", overnightNursing.hoursLabel(chinese = true))

        // 10:00 UTC == 18:00 Asia/Shanghai: openToilet is open, overnightNursing is closed.
        val now = Instant.parse("2026-12-06T10:00:00Z")
        assertEquals(listOf(2L), filterPlaces(listOf(openToilet, overnightNursing), setOf(PlaceCategory.BABY_ROOM), false, now).map { it.id })
        assertEquals(listOf(1L), filterPlaces(listOf(openToilet, overnightNursing), emptySet(), true, now).map { it.id })
        assertEquals(emptyList<Long>(), filterPlaces(listOf(openToilet, overnightNursing), setOf(PlaceCategory.BABY_ROOM), true, now).map { it.id })

        // Verify Submission JSON serialization compatibility with nullable markerId.
        val sub = LycorisJson.decodeFromString<Submission>(
            """{"kind":"image","id":9,"markerId":null,"markerTitle":"Clinic","status":"PENDING","createdAt":"2026-12-05T00:00:00Z"}""",
        )
        assertEquals("image-9", sub.stableKey)
        assertNull(sub.markerId)
    }
}

private class FakeOfflineCache : OfflineReadCache {
    private val publicStore = mutableMapOf<Triple<String, Language, Long>, Marker>()
    private val favStore = mutableMapOf<Triple<String, String, Language>, Pair<Long, List<Marker>>>()
    private val gen = AtomicLong(0L)

    override suspend fun savePublicMarkers(origin: String, language: Language, markers: List<Marker>) {
        markers.filter { it.publiclyVisible }.forEach { publicStore[Triple(origin, language, it.id)] = it }
    }

    override suspend fun loadPublicMarkers(origin: String, language: Language, bounds: GeoBounds): List<Marker> =
        publicStore.filterKeys { it.first == origin && it.second == language }.values.filter { m ->
            bounds.segments().any { s -> m.lat in s.south..s.north && m.lng in s.west..s.east }
        }

    override suspend fun loadPublicMarker(origin: String, language: Language, id: Long): Marker? =
        publicStore[Triple(origin, language, id)]

    override suspend fun removePublicMarker(origin: String, id: Long) {
        publicStore.keys.removeAll { it.first == origin && it.third == id }
    }

    override fun privateGeneration(): Long = gen.get()
    override fun beginPrivateInvalidation(): Long = gen.getAndIncrement()

    override suspend fun saveFavorites(origin: String, ownerPublicId: String, language: Language, markers: List<Marker>, generation: Long) {
        if (gen.get() != generation) return
        favStore[Triple(origin, ownerPublicId, language)] = generation to markers
    }

    override suspend fun loadFavorites(origin: String, ownerPublicId: String, language: Language): List<Marker> =
        favStore[Triple(origin, ownerPublicId, language)]?.second.orEmpty()

    override suspend fun removeFavorite(origin: String, ownerPublicId: String, id: Long) {
        favStore.entries.forEach { (k, v) ->
            if (k.first == origin && k.second == ownerPublicId) {
                favStore[k] = v.first to v.second.filterNot { it.id == id }
            }
        }
    }

    override suspend fun pruneOtherOwners(origin: String, activeOwnerPublicId: String) {
        favStore.keys.removeAll { it.first == origin && it.second != activeOwnerPublicId }
    }

    override suspend fun clearPrivateUpTo(upToGeneration: Long) {
        favStore.entries.removeAll { it.value.first <= upToGeneration }
    }

    override suspend fun clearAllPrivate() {
        gen.incrementAndGet()
        favStore.clear()
    }
}
