package com.lycoris.maps.core.data

import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.model.ReportReason
import com.lycoris.maps.core.network.ApiClients
import com.lycoris.maps.core.network.ApiFailure
import com.lycoris.maps.core.network.MemoryCookiePersistence
import com.lycoris.maps.core.network.SessionCookieJar
import java.util.concurrent.TimeUnit
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Cookie
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class AccountRepositoryTest {
    private val userA = """{"code":0,"data":{"publicId":"user-a","nickname":"Synthetic A"}}"""
    private val userB = """{"code":0,"data":{"publicId":"user-b","nickname":"Synthetic B"}}"""
    private val registrationId = "01893a62-94ae-44f9-9202-29a810f572e2"
    private fun created() = MockResponse().setBody(userA)
        .setHeader("Set-Cookie", "session=synthetic-a; Path=/; Max-Age=600; HttpOnly")
        .setHeader("X-Request-ID", registrationId)
    private suspend fun AccountRepository.signUp() =
        register("synthetic", "", " Synthetic@Example.test ", "new-password", "123456")
    private val marker = """{"id":1,"lat":31.2,"lng":121.5,"category":"baby_room","title":"Synthetic"}"""

    private fun withRepository(block: suspend (MockWebServer, AccountRepository, SessionCookieJar) -> Unit) = runBlocking {
        MockWebServer().use { server ->
            server.start()
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
            val jar = SessionCookieJar(server.url("/"), MemoryCookiePersistence())
            val clients = ApiClients(server.url("/").toString(), jar, "LycorisAndroid/Test")
            try { block(server, AccountRepository(clients, scope), jar) } finally { scope.cancel() }
        }
    }

    private suspend fun login(server: MockWebServer, repository: AccountRepository) {
        server.enqueue(MockResponse().setBody(userA).setHeader("Set-Cookie", "session=synthetic-a; Path=/; Max-Age=600; HttpOnly"))
        repository.login("synthetic-a", "synthetic-password")
        assertEquals("/api/login", server.takeRequest().path)
    }

    @Test fun emailCodeAndRegistrationSendNormalizedEmailAndCode() = withRepository { server, repository, _ ->
        server.enqueue(MockResponse().setBody("""{"code":0,"data":{"retryAfterSeconds":60,"expiresInSeconds":600}}"""))
        val receipt = repository.sendEmailCode(" Synthetic@Example.test ", false, "zh")
        assertEquals(60, receipt.retryAfterSeconds)
        assertEquals(600, receipt.expiresInSeconds)
        val send = server.takeRequest()
        assertEquals("/api/auth/email-code", send.path)
        assertEquals("zh", send.getHeader("X-App-Language"))
        val fields = send.body.readUtf8()
        assertTrue(fields.contains("synthetic@example.test"))
        assertTrue(fields.contains("register"))
        server.enqueue(created())
        server.enqueue(MockResponse().setBody(userA))
        repository.signUp()
        val registration = server.takeRequest()
        assertEquals("/api/register", registration.path)
        assertTrue(registration.body.readUtf8().contains("\"verificationCode\":\"123456\""))
        val confirmation = server.takeRequest()
        assertEquals("/api/me", confirmation.path)
        assertEquals("session=synthetic-a", confirmation.getHeader("Cookie"))
        assertEquals("user-a", repository.identity()?.publicId)
    }

    @Test fun registrationMissingCookieIsCreatedButLoggedOut() = withRepository { server, repository, jar ->
        server.enqueue(MockResponse().setBody(userA).setHeader("X-Request-ID", registrationId))
        try { repository.signUp(); fail("Missing cookie") }
        catch (error: ApiFailure.RegistrationCreated) { assertEquals(registrationId, error.requestId) }
        assertNull(repository.identity())
        assertFalse(jar.hasCookies())
        assertTrue(repository.state.value.failure is ApiFailure.RegistrationCreated)
        assertEquals(1, server.requestCount)
    }

    @Test fun registrationNeverAdoptsAnUnverifiedOrDifferentIdentity() = withRepository { server, repository, jar ->
        for (response in listOf(MockResponse().setBody(userB), MockResponse().setResponseCode(401),
            MockResponse().setBody(userA).setHeader("Set-Cookie", "session=; Path=/; Max-Age=0"))) {
            server.enqueue(created())
            server.enqueue(response)
            try { repository.signUp(); fail("Should ask for sign-in") }
            catch (error: ApiFailure.RegistrationCreated) { assertEquals(registrationId, error.requestId) }
            assertEquals("/api/register", server.takeRequest().path)
            assertEquals("/api/me", server.takeRequest().path)
            assertNull(repository.identity())
            assertFalse(jar.hasCookies())
            assertFalse(repository.state.value.busy)
        }
        assertEquals(6, server.requestCount)
    }

    @Test fun registrationTransientFailureRetriesOnlyMeAndCanRecover() = withRepository { server, repository, _ ->
        server.enqueue(created())
        server.enqueue(MockResponse().setResponseCode(503))
        server.enqueue(MockResponse().setBody(userA))
        assertEquals("user-a", repository.signUp().publicId)
        assertEquals("user-a", repository.identity()?.publicId)
        assertNull(repository.state.value.failure)
        assertEquals(listOf("/api/register", "/api/me", "/api/me"), List(3) { server.takeRequest().path })
    }

    @Test fun registrationConfirmationOutageCannotTriggerAnotherPost() = withRepository { server, repository, jar ->
        server.enqueue(created())
        repeat(2) { server.enqueue(MockResponse().setResponseCode(503)) }
        try { repository.signUp(); fail("Unconfirmed session") }
        catch (_: ApiFailure.RegistrationCreated) { }
        assertEquals(listOf("/api/register", "/api/me", "/api/me"), List(3) { server.takeRequest().path })
        assertNull(repository.identity())
        assertFalse(jar.hasCookies())
    }

    @Test fun registrationFailureKeepsBusinessCodeAndNeverRestoresPreviousAccount() = withRepository { server, repository, jar ->
        login(server, repository)
        for (code in listOf(4002, 4007, 4008, 40021, 503, 50323)) {
            server.enqueue(MockResponse().setResponseCode(if (code in setOf(503, 50323)) 503 else 400)
                .setHeader("X-Request-ID", registrationId).setBody("""{"code":$code}"""))
            try { repository.signUp(); fail("Expected service rejection") }
            catch (failure: ApiFailure.Http) {
                assertEquals(code, failure.serviceCode)
                assertEquals(registrationId, failure.requestId)
            }
            val request = server.takeRequest()
            assertEquals("/api/register", request.path)
            assertNull(request.getHeader("Cookie"))
            assertNull(repository.identity())
            assertFalse(jar.hasCookies())
        }
        assertEquals(7, server.requestCount)
    }

    @Test fun dismissedOrDuplicateSignupDoesNotCancelOrReplayTheOriginal() = withRepository { server, repository, _ ->
        coroutineScope {
            server.enqueue(created().setBodyDelay(350, TimeUnit.MILLISECONDS))
            server.enqueue(MockResponse().setBody(userA))
            val caller = async(Dispatchers.Default) { repository.signUp() }
            assertEquals("/api/register", server.takeRequest(3, TimeUnit.SECONDS)?.path)
            caller.cancelAndJoin()
            try { repository.signUp(); fail("Duplicate registration") }
            catch (error: ApiFailure.InvalidInput) { assertEquals("registrationPending", error.field) }
            val result = withTimeout(5_000) { repository.state.first { it.initialized && !it.busy } }
            assertEquals("user-a", result.user?.publicId)
            assertEquals("/api/me", server.takeRequest().path)
            assertEquals(2, server.requestCount)
        }
    }

    @Test fun emailShapedUsernameIsRefusedBeforeAnyRequestOrSessionChange() = withRepository { server, repository, jar ->
        login(server, repository)
        try {
            repository.register("victim@example.test", "", "new@example.test", "new-password", "123456")
            fail("Expected the username rule")
        } catch (error: ApiFailure.InvalidInput) { assertEquals("usernameAt", error.field) }
        assertEquals(1, server.requestCount)
        assertEquals("user-a", repository.state.value.user?.publicId)
        assertTrue(jar.hasCookies())
        // Existing usernames containing @ still sign in.
        server.enqueue(MockResponse().setBody(userA))
        repository.login("legacy@handle", "synthetic-password")
        assertTrue(server.takeRequest().body.readUtf8().contains("legacy@handle"))
    }

    @Test fun recoveryClearsOldSessionWithoutAutomaticLogin() = withRepository { server, repository, jar ->
        login(server, repository)
        server.enqueue(MockResponse().setBody("""{"code":0,"data":null}"""))
        repository.resetPassword(" Synthetic@Example.test ", "123456", "new-password")
        val reset = server.takeRequest()
        assertEquals("/api/auth/reset-password", reset.path)
        val body = reset.body.readUtf8()
        assertTrue(body.contains("synthetic@example.test"))
        assertTrue(body.contains("newPassword"))
        assertNull(repository.state.value.user)
        assertFalse(jar.hasCookies())
    }

    @Test fun verificationCooldownRetainsServerRetryDeadlineAndDoesNotClearLogin() = withRepository { server, repository, jar ->
        login(server, repository)
        server.enqueue(MockResponse().setResponseCode(429).setHeader("Retry-After", "3598")
            .setBody("""{"code":42931,"message":"locked"}"""))
        try { repository.sendEmailCode("synthetic@example.test", true, "en"); fail("Expected cooldown") }
        catch (error: ApiFailure.Http) { assertEquals(42931, error.serviceCode); assertEquals(3598, error.retryAfterSeconds) }
        assertEquals("user-a", repository.state.value.user?.publicId)
        assertTrue(jar.hasCookies())
    }

    @Test fun loginFailureDoesNotPreservePriorIdentityOrCookies() = withRepository { server, repository, jar ->
        login(server, repository)
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"code":4001,"message":"Invalid credentials"}"""))
        try { repository.login("synthetic-b", "incorrect"); fail("Expected failure") } catch (_: ApiFailure.Http) { }
        assertNull(repository.state.value.user)
        assertFalse(jar.hasCookies())
        assertTrue(repository.state.value.failure is ApiFailure.Http)
    }

    @Test fun serviceFailureDoesNotPretendServerLoggedOut() = withRepository { server, repository, jar ->
        login(server, repository)
        val epoch = repository.state.value.epoch
        server.enqueue(MockResponse().setResponseCode(503))
        try { repository.logout(); fail("Expected failure") } catch (_: ApiFailure.Http) { }
        assertEquals("user-a", repository.state.value.user?.publicId)
        assertEquals(epoch, repository.state.value.epoch)
        assertTrue(jar.hasCookies())
    }

    @Test fun successfulLogoutClearsEveryPrivateListAndSession() = withRepository { server, repository, jar ->
        login(server, repository)
        server.enqueue(MockResponse().setBody("[1]"))
        server.enqueue(MockResponse().setBody("[$marker]"))
        repository.refreshFavorites(Language.EN)
        assertEquals(setOf(1L), repository.state.value.favoriteIds)
        assertEquals(1, repository.state.value.favoritePlaces.size)
        server.enqueue(MockResponse().setBody("""{"code":0,"data":null}""").setHeader("Set-Cookie", "session=; Path=/; Max-Age=0"))
        repository.logout()
        assertNull(repository.state.value.user)
        assertTrue(repository.state.value.favoriteIds.isEmpty())
        assertTrue(repository.state.value.favoritePlaces.isEmpty())
        assertTrue(repository.state.value.createdPlaces.isEmpty())
        assertFalse(jar.hasCookies())
    }

    @Test fun switchingAccountCannotKeepFavoriteCache() = withRepository { server, repository, _ ->
        login(server, repository)
        server.enqueue(MockResponse().setBody("[1]"))
        server.enqueue(MockResponse().setBody("[$marker]"))
        repository.refreshFavorites(Language.EN)
        server.enqueue(MockResponse().setBody(userB).setHeader("Set-Cookie", "session=synthetic-b; Path=/; Max-Age=600"))
        repository.login("synthetic-b", "synthetic-password")
        assertEquals("user-b", repository.state.value.user?.publicId)
        assertTrue(repository.state.value.favoriteIds.isEmpty())
        assertTrue(repository.state.value.favoritePlaces.isEmpty())
    }

    @Test fun firstToggleReadsAuthoritativeIdsAndHandlesEmptyDeleteSuccess() = withRepository { server, repository, _ ->
        login(server, repository)
        server.enqueue(MockResponse().setBody("[1]"))
        server.enqueue(MockResponse().setResponseCode(200))
        server.enqueue(MockResponse().setBody("[]"))
        server.enqueue(MockResponse().setBody("[]"))
        repository.toggleFavorite(1, Language.EN)
        assertTrue(repository.state.value.favoriteIds.isEmpty())
        assertTrue(repository.state.value.pendingFavoriteIds.isEmpty())
        assertTrue(repository.state.value.favoritesInitialized)
        assertEquals("GET", server.takeRequest().method)
        val write = server.takeRequest()
        assertEquals("DELETE", write.method)
        assertEquals("/api/markers/1/favorite", write.path)
    }

    @Test fun delayedFavoriteReadCannotOverwriteToggle() = withRepository { server, repository, _ ->
        login(server, repository)
        // Establish an empty initial favorite set.
        server.enqueue(MockResponse().setBody("[]"))
        server.enqueue(MockResponse().setBody("[]"))
        repository.refreshFavorites(Language.EN)
        server.takeRequest(); server.takeRequest()
        // The refresh's IDs are stale; hold only its details body while the mutation completes.
        server.enqueue(MockResponse().setBody("[]"))
        server.enqueue(MockResponse().setBody("[]").setBodyDelay(500, TimeUnit.MILLISECONDS))
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val old = scope.async { repository.refreshFavorites(Language.EN) }
            assertNotNull(server.takeRequest(2, TimeUnit.SECONDS))
            assertNotNull(server.takeRequest(2, TimeUnit.SECONDS))
            server.enqueue(MockResponse().setBody("[]")) // Toggle first reconciles IDs while refresh is incomplete.
            server.enqueue(MockResponse().setResponseCode(200))
            server.enqueue(MockResponse().setBody("[1]"))
            server.enqueue(MockResponse().setBody("[$marker]"))
            repository.toggleFavorite(1, Language.EN)
            old.await()
            assertEquals(setOf(1L), repository.state.value.favoriteIds)
            assertEquals(1L, repository.state.value.favoritePlaces.single().id)
        } finally { scope.cancel() }
    }

    @Test fun authenticated401ClearsIdentityWhere503DoesNot() = withRepository { server, repository, jar ->
        login(server, repository)
        server.enqueue(MockResponse().setResponseCode(503))
        repository.refreshFavorites(Language.EN)
        assertEquals("user-a", repository.state.value.user?.publicId)
        server.enqueue(MockResponse().setResponseCode(401))
        try { repository.refreshFavorites(Language.EN) } catch (_: kotlinx.coroutines.CancellationException) { }
        assertNull(repository.state.value.user)
        assertFalse(jar.hasCookies())
        assertTrue(repository.state.value.failure is ApiFailure.SessionRequired)
    }

    @Test fun ownerBoundMutationRejectsAnotherAccountBeforeNetwork() = withRepository { server, repository, _ ->
        login(server, repository)
        val count = server.requestCount
        try {
            repository.withAuthenticatedMutation(expectedOwner = "user-b") { _, _ -> fail("Must not run") }
            fail("Expected owner mismatch")
        } catch (_: ApiFailure.SessionChanged) { }
        assertEquals(count, server.requestCount)
    }

    @Test fun oldEpochMutationRejectsEvenWhenSameUserSignsInAgain() = withRepository { server, repository, _ ->
        login(server, repository)
        val old = repository.identity()!!
        login(server, repository)
        val count = server.requestCount
        try {
            repository.withAuthenticatedMutation(expectedIdentity = old) { _, _ -> fail("Must not run") }
            fail("Expected epoch mismatch")
        } catch (_: ApiFailure.SessionChanged) { }
        assertEquals(count, server.requestCount)
    }

    @Test fun importedAvatarCannotBeAppliedAfterAccountChanges() = withRepository { server, repository, _ ->
        login(server, repository)
        val pickerIdentity = repository.identity()!!
        server.enqueue(MockResponse().setBody(userB).setHeader("Set-Cookie", "session=synthetic-b; Path=/; Max-Age=600"))
        repository.login("synthetic-b", "synthetic-password")
        val file = File.createTempFile("synthetic-avatar-", ".jpg").apply { writeBytes(byteArrayOf(1, 2, 3)) }
        val count = server.requestCount
        try {
            try { repository.uploadAvatar(file, "image/jpeg", expectedIdentity = pickerIdentity); fail("Expected stale picker rejection") }
            catch (_: ApiFailure.SessionChanged) { }
            assertEquals(count, server.requestCount)
            assertEquals("user-b", repository.state.value.user?.publicId)
        } finally { file.delete() }
    }

    @Test fun profileAndPasswordFormsCannotWriteAfterAccountChanges() = withRepository { server, repository, _ ->
        login(server, repository)
        val formIdentity = repository.identity()!!
        server.enqueue(MockResponse().setBody(userB).setHeader("Set-Cookie", "session=synthetic-b; Path=/; Max-Age=600"))
        repository.login("synthetic-b", "synthetic-password")
        val count = server.requestCount
        try { repository.updateProfile("Old account name", "", "", expectedIdentity = formIdentity); fail("Expected stale form rejection") }
        catch (_: ApiFailure.SessionChanged) { }
        try { repository.changePassword("old-synthetic", "new-synthetic", expectedIdentity = formIdentity); fail("Expected stale password rejection") }
        catch (_: ApiFailure.SessionChanged) { }
        assertEquals(count, server.requestCount)
        assertEquals("user-b", repository.state.value.user?.publicId)
    }

    @Test fun cancellingLoginCannotRestoreSessionOrPublishNetworkFailure() = withRepository { server, repository, jar ->
        server.enqueue(MockResponse().setBody(userA).setHeader("Set-Cookie", "session=cancelled-synthetic; Path=/; Max-Age=600")
            .setBodyDelay(600, TimeUnit.MILLISECONDS))
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val login = scope.async { repository.login("synthetic-a", "synthetic-password") }
            assertNotNull(server.takeRequest(2, TimeUnit.SECONDS))
            login.cancelAndJoin()
            assertNull(repository.state.value.user)
            assertNull(repository.state.value.failure)
            assertFalse(repository.state.value.busy)
            assertFalse(jar.hasCookies())
        } finally { scope.cancel() }
    }

    @Test fun failedFavoriteRefreshCannotExposeAConfidentToggleState() = withRepository { server, repository, _ ->
        login(server, repository)
        server.enqueue(MockResponse().setBody("[1]"))
        server.enqueue(MockResponse().setBody("[$marker]"))
        repository.refreshFavorites(Language.EN)
        assertTrue(repository.state.value.favoritesInitialized)
        server.enqueue(MockResponse().setResponseCode(503))
        repository.refreshFavorites(Language.EN)
        assertFalse(repository.state.value.favoritesInitialized)
        assertEquals(setOf(1L), repository.state.value.favoriteIds)
        assertEquals(1, repository.state.value.favoritePlaces.size)
    }

    @Test fun changingPrivateLanguageInvalidatesFavoriteInitializationUntilReconciled() = withRepository { server, repository, _ ->
        login(server, repository)
        server.enqueue(MockResponse().setBody("[1]"))
        server.enqueue(MockResponse().setBody("[$marker]"))
        repository.refreshFavorites(Language.EN)
        assertTrue(repository.state.value.favoritesInitialized)
        server.enqueue(MockResponse().setBody("[]"))
        repository.refreshCreated(Language.ZH)
        assertFalse(repository.state.value.favoritesInitialized)
        assertTrue(repository.state.value.favoritePlaces.isEmpty())
        server.enqueue(MockResponse().setBody("[1]"))
        server.enqueue(MockResponse().setBody("[$marker]"))
        repository.refreshFavorites(Language.ZH)
        assertTrue(repository.state.value.favoritesInitialized)
        assertEquals(Language.ZH, repository.state.value.privateLanguage)
    }

    @Test fun deferredBookmarkIntentKeepsAnExistingBookmarkAfterLogin() = withRepository { server, repository, _ ->
        login(server, repository)
        server.enqueue(MockResponse().setBody("[1]"))
        server.enqueue(MockResponse().setBody("[1]"))
        server.enqueue(MockResponse().setBody("[$marker]"))
        repository.setFavorite(1, desired = true, language = Language.EN)
        assertEquals(setOf(1L), repository.state.value.favoriteIds)
        assertTrue(repository.state.value.favoritesInitialized)
        repeat(3) { assertEquals("GET", server.takeRequest(2, TimeUnit.SECONDS)!!.method) }
        assertEquals(4, server.requestCount) // Login plus reads; no destructive DELETE or redundant POST.
    }

    @Test fun deferredBookmarkIntentAddsAnAbsentBookmarkAfterLogin() = withRepository { server, repository, _ ->
        login(server, repository)
        server.enqueue(MockResponse().setBody("[]"))
        server.enqueue(MockResponse().setResponseCode(200))
        server.enqueue(MockResponse().setBody("[1]"))
        server.enqueue(MockResponse().setBody("[$marker]"))
        repository.setFavorite(1, desired = true, language = Language.EN)
        assertEquals(setOf(1L), repository.state.value.favoriteIds)
        assertTrue(repository.state.value.favoritesInitialized)
        assertEquals("GET", server.takeRequest().method)
        val write = server.takeRequest()
        assertEquals("POST", write.method)
        assertEquals("/api/markers/1/favorite", write.path)
    }

    @Test fun deferredBookmarkDoesNotGuessWhenAuthoritativeIdsFail() = withRepository { server, repository, _ ->
        login(server, repository)
        server.enqueue(MockResponse().setResponseCode(503))
        try { repository.setFavorite(1, desired = true, language = Language.EN); fail("Expected failed authoritative read") }
        catch (_: ApiFailure.Http) { }
        assertFalse(repository.state.value.favoritesInitialized)
        assertTrue(repository.state.value.pendingFavoriteIds.isEmpty())
        assertEquals(2, server.requestCount)
        assertEquals("GET", server.takeRequest().method)
    }

    @Test fun cancelledRestoreSettlesReadinessWithoutUsingUnverifiedCookieAsAnonymous() = withRepository { server, repository, jar ->
        jar.saveFromResponse(server.url("/"), listOf(Cookie.parse(server.url("/"), "session=owner; Path=/; Max-Age=600")!!))
        server.enqueue(MockResponse().setBody(userA).setBodyDelay(600, TimeUnit.MILLISECONDS))
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val restore = scope.async { repository.restore() }
            assertNotNull(server.takeRequest(2, TimeUnit.SECONDS))
            restore.cancelAndJoin()
            assertTrue(repository.state.value.initialized)
            assertFalse(repository.state.value.busy)
            assertNull(repository.state.value.failure)
            try { withTimeout(2_000) { repository.awaitReadyState() }; fail("Unverified session must not act as anonymous") }
            catch (_: ApiFailure.SessionRequired) { }
            assertTrue(jar.hasCookies())
        } finally { scope.cancel() }
    }

    @Test fun deleteAccountClearsSessionAndInvokesDraftCleanup() = withRepository { server, repository, jar ->
        login(server, repository)
        var cleanedOwner: String? = null
        repository.onAccountDeleted = { _, owner -> cleanedOwner = owner }
        server.enqueue(MockResponse().setBody("""{"code":0,"data":null}"""))
        repository.deleteAccount("my-secret", expectedIdentity = repository.identity())
        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/api/me/delete", req.path)
        assertTrue(req.body.readUtf8().contains("\"password\":\"my-secret\""))
        assertNull(repository.state.value.user)
        assertFalse(jar.hasCookies())
        assertEquals("user-a", cleanedOwner)
    }

    @Test fun deleteAccountRateLimitRetainsSessionAndSetsLockoutDeadline() = withRepository { server, repository, jar ->
        login(server, repository)
        server.enqueue(
            MockResponse().setResponseCode(429).setHeader("Retry-After", "180")
                .setBody("""{"code":42935,"message":"Too many attempts"}"""),
        )
        try {
            repository.deleteAccount("wrong-pass", expectedIdentity = repository.identity())
            fail("Expected rate limit failure")
        } catch (error: ApiFailure.Http) {
            assertEquals(42935, error.serviceCode)
        }
        assertEquals("user-a", repository.state.value.user?.publicId)
        assertTrue(jar.hasCookies())
        assertTrue(repository.state.value.deleteAccountLockedUntilMs > System.currentTimeMillis())
    }

    @Test fun deleteAccountConfirmsViaMeAfterDroppedResponseAndClearsCaches() = withRepository { server, repository, jar ->
        login(server, repository)
        var cleanedOwner: String? = null
        repository.onAccountDeleted = { _, owner -> cleanedOwner = owner }
        // Simulate server committing deletion then dropping response (503/disconnect), followed by /me returning 401.
        server.enqueue(MockResponse().setResponseCode(503))
        server.enqueue(MockResponse().setResponseCode(401))
        val outcome = repository.deleteAccount("my-secret", expectedIdentity = repository.identity())
        assertEquals(DeleteAccountOutcome.CONFIRMED_AFTER_DISCONNECT, outcome)
        assertNull(repository.state.value.user)
        assertFalse(jar.hasCookies())
        assertEquals("user-a", cleanedOwner)
    }

    @Test fun deleteAccountDoesNotReportFailureWhenKeystoreClearFailsAfterServerCommit() = runBlocking {
        val server = MockWebServer()
        server.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            var failClear = false
            val flakyPersistence = object : com.lycoris.maps.core.network.CookiePersistence {
                private var data: ByteArray? = null
                override fun read(): ByteArray? = data?.clone()
                override fun write(bytes: ByteArray) { data = bytes.clone() }
                override fun clear() {
                    if (failClear) throw ApiFailure.SecureStorage()
                    data = null
                }
            }
            val jar = com.lycoris.maps.core.network.SessionCookieJar(server.url("/"), flakyPersistence)
            val clients = ApiClients(server.url("/").toString(), jar, "LycorisAndroid/Test")
            val clearedOrigins = mutableListOf<String>()
            val fakeCache = object : com.lycoris.maps.core.data.cache.OfflineReadCache {
                override suspend fun savePublicMarkers(origin: String, language: Language, markers: List<com.lycoris.maps.core.model.Marker>) {}
                override suspend fun loadPublicMarkers(origin: String, language: Language, bounds: com.lycoris.maps.core.model.GeoBounds) = emptyList<com.lycoris.maps.core.model.Marker>()
                override suspend fun loadPublicMarker(origin: String, language: Language, id: Long): com.lycoris.maps.core.model.Marker? = null
                override suspend fun removePublicMarker(origin: String, id: Long) {}
                override suspend fun clearPublic(origin: String) { clearedOrigins += origin }
                override fun privateGeneration() = 0L
                override fun beginPrivateInvalidation() = 0L
                override suspend fun saveFavorites(origin: String, ownerPublicId: String, language: Language, markers: List<com.lycoris.maps.core.model.Marker>, generation: Long) {}
                override suspend fun loadFavorites(origin: String, ownerPublicId: String, language: Language) = emptyList<com.lycoris.maps.core.model.Marker>()
                override suspend fun removeFavorite(origin: String, ownerPublicId: String, id: Long) {}
                override suspend fun pruneOtherOwners(origin: String, activeOwnerPublicId: String) {}
                override suspend fun clearPrivateUpTo(upToGeneration: Long) {}
                override suspend fun clearAllPrivate() {}
            }
            val pending = InMemoryPendingDeletionStore()
            val repo = AccountRepository(clients, scope, io = Dispatchers.IO, offlineCache = fakeCache, pendingDeletion = pending)
            var cleanedOwner: String? = null
            repo.onAccountDeleted = { _, owner -> cleanedOwner = owner }
            login(server, repo)
            failClear = true
            server.enqueue(MockResponse().setBody("""{"code":0,"data":null}"""))
            val outcome = repo.deleteAccount("my-secret", expectedIdentity = repo.identity())
            assertEquals(DeleteAccountOutcome.DELETED, outcome)
            assertNull(repo.state.value.user)
            assertNull(repo.state.value.failure)
            assertEquals("user-a", cleanedOwner)
            assertEquals(listOf(server.url("/").toString()), clearedOrigins)
            assertNull(pending.read())
        } finally {
            scope.cancel()
            server.shutdown()
        }
    }

    @Test fun photoFilesDeleteByFilenamePurgesCorruptCheckpointPhotosSafely() {
        val dir = kotlin.io.path.createTempDirectory("lycoris-photo-purge").toFile()
        try {
            val files = com.lycoris.maps.core.media.PhotoFiles(dir)
            val photo = java.io.File(dir, "11111111-1111-1111-1111-111111111111.jpg")
            photo.writeBytes(byteArrayOf(1, 2, 3))
            assertTrue(photo.isFile)
            files.deleteByFilename("../escape.jpg")
            assertTrue(photo.isFile)
            files.deleteByFilename(photo.name)
            assertFalse(photo.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun reportPlaceSubmitsValidPayloadAndValidatesInputsLocally() = withRepository { server, repository, _ ->
        login(server, repository)
        try {
            repository.reportPlace(42L, ReportReason.OTHER, "   ")
            fail("Expected detailRequired")
        } catch (error: ApiFailure.InvalidInput) {
            assertEquals("detailRequired", error.field)
        }
        try {
            repository.reportPlace(42L, ReportReason.INACCURATE_INFO, "a".repeat(501))
            fail("Expected detailLength")
        } catch (error: ApiFailure.InvalidInput) {
            assertEquals("detailLength", error.field)
        }
        assertEquals(1, server.requestCount)

        server.enqueue(
            MockResponse().setBody(
                """{"code":0,"message":"ok","data":{"id":99,"markerId":42,"reason":"wrong_location","detail":"Moved east","status":"PENDING","createdAt":"2026-12-11T08:00:00Z"}}""",
            ),
        )
        val receipt = repository.reportPlace(42L, ReportReason.WRONG_LOCATION, "  Moved east  ")
        assertEquals(99L, receipt.id)
        assertEquals("wrong_location", receipt.reason)
        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/api/markers/42/reports", req.path)
        val body = req.body.readUtf8()
        assertTrue(body.contains("\"reason\":\"wrong_location\""))
        assertTrue(body.contains("\"detail\":\"Moved east\""))
    }

    @Test fun reportPlaceMapsDuplicateRateLimitNonZeroEnvelopeAnd401Properly() = withRepository { server, repository, jar ->
        login(server, repository)

        server.enqueue(
            MockResponse().setResponseCode(409)
                .setBody("""{"code":4091,"message":"duplicate"}"""),
        )
        try {
            repository.reportPlace(42L, ReportReason.DUPLICATE, null)
            fail("Expected 4091")
        } catch (error: ApiFailure.Http) {
            assertEquals(409, error.status)
            assertEquals(4091, error.serviceCode)
        }
        assertNull(repository.state.value.failure)
        assertEquals("user-a", repository.state.value.user?.publicId)

        server.enqueue(
            MockResponse().setResponseCode(429)
                .setHeader("Retry-After", "120")
                .setBody("""{"code":42936,"message":"too many","data":{"retryAfterSeconds":120}}"""),
        )
        try {
            repository.reportPlace(42L, ReportReason.PERMANENTLY_CLOSED, null)
            fail("Expected 42936")
        } catch (error: ApiFailure.Http) {
            assertEquals(429, error.status)
            assertEquals(42936, error.serviceCode)
            assertEquals(120, error.retryAfterSeconds)
        }
        assertNull(repository.state.value.failure)

        server.enqueue(
            MockResponse().setResponseCode(200)
                .setBody("""{"code":42936,"message":"too many","data":{"retryAfterSeconds":120}}"""),
        )
        try {
            repository.reportPlace(42L, ReportReason.DUPLICATE, null)
            fail("Expected HTTP 200 rate-limit envelope rejection")
        } catch (error: ApiFailure.Http) {
            assertEquals(429, error.status)
            assertEquals(42936, error.serviceCode)
            assertEquals(120, error.retryAfterSeconds)
        }

        server.enqueue(
            MockResponse().setResponseCode(200)
                .setBody("""{"code":0,"message":"ok","data":null}"""),
        )
        try {
            repository.reportPlace(42L, ReportReason.DUPLICATE, null)
            fail("Expected null creation receipt rejection")
        } catch (_: ApiFailure.InvalidResponse) {
            // Expected.
        }

        val staleIdentity = repository.identity()!!
        server.enqueue(MockResponse().setBody(userB).setHeader("Set-Cookie", "session=synthetic-b; Path=/; Max-Age=600; HttpOnly"))
        repository.login("synthetic-b", "synthetic-password")
        server.takeRequest()
        val countBeforeStale = server.requestCount
        try {
            repository.reportPlace(42L, ReportReason.DUPLICATE, null, expectedIdentity = staleIdentity)
            fail("Expected SessionChanged for stale dialog identity")
        } catch (_: ApiFailure.SessionChanged) {
            // Expected.
        }
        assertEquals(countBeforeStale, server.requestCount)

        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"code":401,"message":"expired"}"""))
        try {
            repository.reportPlace(42L, ReportReason.DUPLICATE, null)
            fail("Expected 401")
        } catch (error: ApiFailure.Http) {
            assertEquals(401, error.status)
        }
        assertNull(repository.state.value.user)
        assertFalse(jar.hasCookies())
    }

    @Test fun registrationRejectsShortPasswordAndInvalidEmailLocallyButLegacyLoginStillWorks() = withRepository { server, repository, _ ->
        try {
            repository.register("name", "", "me@example.test", "1234567", "123456")
            fail("Expected registration password rule")
        } catch (error: ApiFailure.InvalidInput) { assertEquals("registrationPassword", error.field) }
        try {
            repository.sendEmailCode("bad@", false, "zh")
            fail("Expected email validation")
        } catch (error: ApiFailure.InvalidInput) { assertEquals("email", error.field) }
        assertEquals(0, server.requestCount)
        server.enqueue(MockResponse().setBody(userA))
        repository.login("legacy", "1234")
        assertEquals("/api/login", server.takeRequest().path)
        assertTrue(validRegistrationPassword("12345678"))
        assertTrue(validRegistrationPassword("水".repeat(24)))
        assertFalse(validRegistrationPassword("水".repeat(25)))
    }

    @Test fun emailFailureReadsRetryAfterOnUnavailable() = withRepository { server, repository, _ ->
        server.enqueue(MockResponse().setResponseCode(503).setBody("""{"code":50321,"data":{"retryAfterSeconds":43}}"""))
        try { repository.sendEmailCode("test@example.test", false, "zh"); fail("Expected error") }
        catch (error: ApiFailure.Http) { assertEquals(50321, error.serviceCode); assertEquals(43, error.retryAfterSeconds) }
    }
}
