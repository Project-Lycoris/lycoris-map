package com.lycoris.maps.core.data

import com.lycoris.maps.core.data.cache.OfflineReadCache
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.model.Marker
import com.lycoris.maps.core.model.ReportReason
import com.lycoris.maps.core.model.Submission
import com.lycoris.maps.core.model.User
import com.lycoris.maps.core.model.validMarkers
import com.lycoris.maps.core.network.ApiClients
import com.lycoris.maps.core.network.ApiFailure
import com.lycoris.maps.core.network.ChangePasswordRequest
import com.lycoris.maps.core.network.CreatedReportReceipt
import com.lycoris.maps.core.network.DeleteAccountRequest
import com.lycoris.maps.core.network.LoginRequest
import com.lycoris.maps.core.network.LycorisApi
import com.lycoris.maps.core.network.LycorisJson
import com.lycoris.maps.core.network.RegisterRequest
import com.lycoris.maps.core.network.ReportPlaceRequest
import com.lycoris.maps.core.network.EmailCodeRequest
import com.lycoris.maps.core.network.EmailCodeReceipt
import com.lycoris.maps.core.network.ResetPasswordRequest
import com.lycoris.maps.core.network.SessionCookieJar
import com.lycoris.maps.core.network.UpdateProfileRequest
import com.lycoris.maps.core.network.apiCall
import com.lycoris.maps.core.network.requireBody
import com.lycoris.maps.core.network.requireEnvelope
import com.lycoris.maps.core.network.requireSuccess
import com.lycoris.maps.core.network.requireUserData
import com.lycoris.maps.core.network.requestId
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.RequestBody.Companion.asRequestBody

// Origin, owner, and epoch form one scope; user ID alone cannot reject a stale response
// after logout/login or a service change.
data class SessionIdentity(val origin: String, val publicId: String, val epoch: Long)

enum class DeleteAccountOutcome { DELETED, CONFIRMED_AFTER_DISCONNECT }

data class AccountState(
    val initialized: Boolean = false,
    val user: User? = null,
    val epoch: Long = 0,
    val busy: Boolean = false,
    val failure: ApiFailure? = null,
    val favoriteIds: Set<Long> = emptySet(),
    val favoritesInitialized: Boolean = false,
    val favoritePlaces: List<Marker> = emptyList(),
    val createdPlaces: List<Marker> = emptyList(),
    val submissions: List<Submission> = emptyList(),
    val submissionsSupported: Boolean = true,
    val privateLanguage: Language? = null,
    val favoritesLoading: Boolean = false,
    val createdLoading: Boolean = false,
    val submissionsLoading: Boolean = false,
    val pendingFavoriteIds: Set<Long> = emptySet(),
    val loginLockedUntilMs: Long = 0L,
    val deleteAccountLockedUntilMs: Long = 0L,
    /** Non-null when read-only offline favorites are available for a persisted cookie whose `/me` failed offline. */
    val offlineCachedOwner: String? = null,
)

/** Session transitions and writes share a gate; reads are cancelled on an epoch change. */
class AccountRepository(
    private val cookies: SessionCookieJar,
    private val apiForEpoch: (Long) -> LycorisApi,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val offlineCache: OfflineReadCache? = null,
    private val pendingDeletion: PendingDeletionStore = InMemoryPendingDeletionStore(),
) {
    constructor(
        clients: ApiClients,
        scope: CoroutineScope,
        io: CoroutineDispatcher = Dispatchers.IO,
        offlineCache: OfflineReadCache? = null,
        pendingDeletion: PendingDeletionStore = InMemoryPendingDeletionStore(),
    ) : this(clients.cookies, clients::authenticatedApi, scope, io, offlineCache, pendingDeletion)

    private val mutable = MutableStateFlow(AccountState(epoch = cookies.epoch()))
    val state: StateFlow<AccountState> = mutable.asStateFlow()
    private val gate = Mutex()
    private val registrationPending = AtomicBoolean()
    private val sessionLock = Any()
    private var privateScope = newPrivateScope()
    private var favoritesRead = 0L
    private var createdRead = 0L
    private var submissionsRead = 0L
    private val inaccessiblePlaces = mutableSetOf<Long>()
    @Volatile var onAccountDeleted: (suspend (origin: String, owner: String) -> Unit)? = null

    private fun newPrivateScope(): CoroutineScope = CoroutineScope(
        scope.coroutineContext + SupervisorJob(scope.coroutineContext[Job]),
    )

    fun identity(): SessionIdentity? = state.value.let { current ->
        current.user?.let { SessionIdentity(cookies.origin.toString(), it.publicId, current.epoch) }
    }

    fun hasUnverifiedSession(): Boolean = state.value.let { current ->
        current.initialized && !current.busy && current.user == null && cookies.hasCookies()
    }

    /** A retained cookie after a failed restore is an unknown session, not proven anonymity. */
    internal suspend fun awaitReadyState(): AccountState {
        val ready = state.first { it.initialized && !it.busy }
        if (ready.user == null && cookies.hasCookies()) throw ready.failure ?: ApiFailure.SessionRequired()
        return ready
    }

    suspend fun restore() = withContext(io) {
        gate.withLock {
            if (state.value.initialized && state.value.user != null) return@withLock
            cookies.restore()
            val epoch = transition(clearCookies = false, initialized = false, busy = true, clearPrivateCache = false)
            if (!cookies.hasCookies()) {
                clearOfflinePrivateCache()
                reconcilePendingDeletion(activeOwner = null)
                mutable.update { it.copy(initialized = true, busy = false) }
                return@withLock
            }
            try {
                val user = apiCall { apiForEpoch(epoch).me().requireUserData().validUser() }
                publishUser(epoch, user)
                reconcilePendingDeletion(activeOwner = user.publicId)
            } catch (failure: ApiFailure) {
                if (failure is ApiFailure.Http && failure.status == 401) {
                    expire(epoch)
                    reconcilePendingDeletion(activeOwner = null)
                } else {
                    val cachedOwner = if (failure is ApiFailure.Network) cookies.persistedOwner() else null
                    mutable.update {
                        if (it.epoch == epoch) it.copy(
                            initialized = true,
                            failure = failure,
                            offlineCachedOwner = cachedOwner,
                        ) else it
                    }
                }
            } finally {
                mutable.update { if (it.epoch == epoch) it.copy(busy = false, initialized = true) else it }
            }
        }
    }

    /**
     * Loads read-only cached favorites when the app cold-starts offline with a valid session cookie
     * and persisted owner identity. Leaves `user == null` and `favoritesInitialized == false` so
     * no authenticated writes can run until `/me` verifies the session online.
     */
    suspend fun loadOfflineFavorites(language: Language) {
        val snapshot = state.value
        if (snapshot.user != null || offlineCache == null) return
        val owner = snapshot.offlineCachedOwner ?: cookies.persistedOwner() ?: return
        if (!cookies.hasCookies()) return
        val epoch = snapshot.epoch
        val cached = offlineCache.loadFavorites(cookies.origin.toString(), owner, language)
        synchronized(sessionLock) {
            val current = state.value
            if (current.epoch == epoch && current.user == null && cookies.hasCookies()) {
                mutable.update {
                    it.copy(
                        offlineCachedOwner = owner,
                        privateLanguage = language,
                        favoriteIds = cached.map { m -> m.id }.toSet(),
                        favoritePlaces = cached,
                        favoritesInitialized = false,
                    )
                }
            }
        }
    }

    suspend fun login(username: String, password: String): User {
        if (username.isBlank() || password.isEmpty()) throw ApiFailure.InvalidInput("credentials")
        return authenticate { login(LoginRequest(username.trim(), password)).requireUserData() }
    }

    suspend fun register(username: String, nickname: String, email: String, password: String, verificationCode: String): User {
        validateRegistration(username, nickname, email, password)
        if (!verificationCode.matches(Regex("[0-9]{6}"))) throw ApiFailure.InvalidInput("verificationCode")
        // Serializing a duplicate behind the first POST would clear the new session and reuse a
        // spent code. Keep the original request alive if the panel disappears while it is running.
        if (!registrationPending.compareAndSet(false, true)) throw ApiFailure.InvalidInput("registrationPending")
        val work = scope.async(io) {
            authenticate {
                val response = register(RegisterRequest(username.trim(), nickname.trim(), email.trim().lowercase(), password, verificationCode))
                val created = response.requireUserData().validUser()
                confirmRegistration(created, response.requestId())
            }
        }
        work.invokeOnCompletion { registrationPending.set(false) }
        return work.await()
    }

    /** Only a matching /me may publish the new identity. Retry a transient read once, never the POST. */
    private suspend fun LycorisApi.confirmRegistration(created: User, requestId: String?): User {
        val meUrl = requireNotNull(cookies.origin.resolve("/api/me"))
        var retried = false
        while (cookies.loadForRequest(meUrl).isNotEmpty()) {
            val current = try {
                apiCall { me().requireUserData().validUser() }
            } catch (failure: ApiFailure) {
                val transient = failure is ApiFailure.Network ||
                    (failure is ApiFailure.Http && failure.status in 502..504)
                if (retried || !transient) break
                retried = true
                continue
            }
            if (current.publicId == created.publicId && cookies.loadForRequest(meUrl).isNotEmpty()) return current
            break
        }
        throw ApiFailure.RegistrationCreated(requestId)
    }

    suspend fun sendEmailCode(email: String, reset: Boolean, language: String): EmailCodeReceipt = withContext(io) {
        if (!validEmailAddress(email)) throw ApiFailure.InvalidInput("email")
        gate.withLock {
            apiCall {
                apiForEpoch(state.value.epoch).sendEmailCode(
                    EmailCodeRequest(email.trim().lowercase(), if (reset) "reset_password" else "register"), language,
                ).requireUserData().also {
                    if (it.retryAfterSeconds !in 0..86400 || it.expiresInSeconds !in 1..86400) {
                        throw ApiFailure.InvalidResponse()
                    }
                }
            }
        }
    }

    suspend fun resetPassword(email: String, code: String, password: String) = withContext(io) {
        if (!code.matches(Regex("[0-9]{6}"))) throw ApiFailure.InvalidInput("verificationCode")
        if (password.length < 4 || password.toByteArray(Charsets.UTF_8).size > 72) throw ApiFailure.InvalidInput("password")
        gate.withLock {
            apiCall { apiForEpoch(state.value.epoch).resetPassword(ResetPasswordRequest(email.trim().lowercase(), code, password)).requireEnvelope() }
            transition(clearCookies = true)
        }
    }

    private suspend fun authenticate(block: suspend LycorisApi.() -> User): User = withContext(io) {
        gate.withLock {
            val epoch = transition(clearCookies = true, busy = true)
            try {
                val user = apiCall { apiForEpoch(epoch).block().validUser() }
                publishUser(epoch, user)
                mutable.update { it.copy(loginLockedUntilMs = 0L) }
                user
            } catch (failure: ApiFailure) {
                // Login's 401 means invalid credentials, not an additional session-expired event.
                val lockUntil = if (failure is ApiFailure.Http && failure.serviceCode == 42933) {
                    System.currentTimeMillis() + (failure.retryAfterSeconds ?: 60).coerceIn(1, 86400) * 1000L
                } else state.value.loginLockedUntilMs
                if (state.value.epoch == epoch) {
                    transition(clearCookies = true, failure = failure, loginLockedUntilMs = lockUntil)
                }
                throw failure
            } catch (cancelled: CancellationException) {
                if (state.value.epoch == epoch) transition(clearCookies = true)
                throw cancelled
            } finally {
                mutable.update { it.copy(busy = false, initialized = true) }
            }
        }
    }

    suspend fun logout() {
        // Run on the repository scope so dismissing the account panel cannot cancel an in-flight logout.
        scope.async(io) {
            gate.withLock {
                val identity = identity()
                if (identity == null) {
                    transition(clearCookies = true)
                    return@withLock
                }
                mutable.update { it.copy(busy = true, failure = null) }
                try {
                    apiCall { apiForEpoch(identity.epoch).logout().requireEnvelope() }
                    transition(clearCookies = true)
                } catch (failure: ApiFailure) {
                    if (failure is ApiFailure.Http && failure.status == 401) {
                        expire(identity.epoch)
                    } else {
                        // A 503 is not proof of logout: preserve the identity and explain the error.
                        mutable.update { if (it.epoch == identity.epoch) it.copy(failure = failure) else it }
                        throw failure
                    }
                } finally {
                    mutable.update { it.copy(busy = false) }
                }
            }
        }.await()
    }

    /** Explicit local lock, distinct from successful server logout. */
    suspend fun clearLocalSession() = withContext(io) { gate.withLock { transition(clearCookies = true); Unit } }

    suspend fun updateProfile(nickname: String?, pronouns: String?, signature: String?, expectedIdentity: SessionIdentity? = null): User {
        if (nickname != null && nickname.scalarCount() > 255) throw ApiFailure.InvalidInput("nickname")
        if (pronouns != null && pronouns.scalarCount() > 64) throw ApiFailure.InvalidInput("pronouns")
        if (signature != null && signature.scalarCount() > 200) throw ApiFailure.InvalidInput("signature")
        return withAuthenticatedMutation(expectedIdentity = expectedIdentity) { api, identity ->
            val user = try {
                api.updateProfile(UpdateProfileRequest(nickname, pronouns, signature)).requireUserData().validUser()
            } catch (failure: ApiFailure.Http) {
                if (failure.status == 409) {
                    val fresh = api.me().requireUserData().validUser()
                    publishUser(identity.epoch, fresh)
                }
                throw failure
            }
            publishUser(identity.epoch, user)
            user
        }
    }

    suspend fun uploadAvatar(file: File, mime: String, expectedIdentity: SessionIdentity? = null): User {
        if (!file.isFile || file.length() !in 1..5L * 1024 * 1024 || mime !in setOf("image/jpeg", "image/png", "image/webp")) {
            throw ApiFailure.InvalidInput("avatar")
        }
        return withAuthenticatedMutation(expectedIdentity = expectedIdentity) { api, identity ->
            val part = MultipartBody.Part.createFormData("file", "avatar.${if (mime == "image/png") "png" else if (mime == "image/webp") "webp" else "jpg"}", file.asRequestBody(mime.toMediaType()))
            val user = api.uploadAvatar(part).requireUserData().validUser()
            publishUser(identity.epoch, user)
            user
        }
    }

    suspend fun changePassword(oldPassword: String, newPassword: String, expectedIdentity: SessionIdentity? = null) {
        validatePassword(newPassword)
        withAuthenticatedMutation(expectedIdentity = expectedIdentity) { api, identity ->
            api.changePassword(ChangePasswordRequest(oldPassword, newPassword)).requireEnvelope()
            try {
                val user = api.me().requireUserData().validUser()
                publishUser(identity.epoch, user)
            } catch (failure: ApiFailure.Http) {
                if (failure.status == 401) expire(identity.epoch) else throw failure
            }
        }
    }

    suspend fun deleteAccount(password: String, expectedIdentity: SessionIdentity? = null): DeleteAccountOutcome {
        if (password.isEmpty()) throw ApiFailure.InvalidInput("password")
        // Run on the repository scope so dismissing the account panel cannot cancel an in-flight deletion.
        return scope.async(io) {
            gate.withLock {
                val identity = identity() ?: throw ApiFailure.SessionRequired()
                if (expectedIdentity != null && expectedIdentity != identity) throw ApiFailure.SessionChanged()
                mutable.update { it.copy(busy = true, failure = null) }
                pendingDeletion.mark(identity.origin, identity.publicId)
                try {
                    apiCall { apiForEpoch(identity.epoch).deleteAccount(DeleteAccountRequest(password)).requireEnvelope() }
                    finalizeConfirmedDeletion(identity)
                    DeleteAccountOutcome.DELETED
                } catch (failure: ApiFailure) {
                    if (failure is ApiFailure.Http && failure.status == 401) {
                        pendingDeletion.clear(identity.origin, identity.publicId)
                        expire(identity.epoch)
                    } else if (failure is ApiFailure.Http && failure.serviceCode == 42935) {
                        pendingDeletion.clear(identity.origin, identity.publicId)
                        val lockUntil = System.currentTimeMillis() + (failure.retryAfterSeconds ?: 60).coerceIn(1, 86400) * 1000L
                        mutable.update { if (it.epoch == identity.epoch) it.copy(failure = failure, deleteAccountLockedUntilMs = lockUntil) else it }
                    } else if (failure is ApiFailure.Network || (failure is ApiFailure.Http && failure.status >= 500)) {
                        // A dropped response may mean the server already committed deletion. Probe /api/me once
                        // to confirm whether the session was revoked so local drafts and caches are not stranded.
                        val probe = runCatching {
                            apiCall { apiForEpoch(identity.epoch).me().requireUserData().validUser() }
                        }
                        val probeError = probe.exceptionOrNull()
                        if (probeError is ApiFailure.Http && probeError.status == 401) {
                            finalizeConfirmedDeletion(identity)
                            return@withLock DeleteAccountOutcome.CONFIRMED_AFTER_DISCONNECT
                        }
                        if (probe.isSuccess) {
                            // Server confirmed the account is still alive; clear pending marker.
                            pendingDeletion.clear(identity.origin, identity.publicId)
                        }
                        mutable.update { if (it.epoch == identity.epoch) it.copy(failure = failure) else it }
                    } else {
                        pendingDeletion.clear(identity.origin, identity.publicId)
                        mutable.update { if (it.epoch == identity.epoch) it.copy(failure = failure) else it }
                    }
                    throw failure
                } finally {
                    mutable.update { it.copy(busy = false) }
                }
            }
        }.await()
    }

    private suspend fun finalizeConfirmedDeletion(identity: SessionIdentity) {
        // Server has permanently deleted the account: local Keystore errors must not report deletion failure.
        runCatching { transition(clearCookies = true) }
        mutable.update { it.copy(user = null, failure = null, deleteAccountLockedUntilMs = 0L, offlineCachedOwner = null) }
        runCatching { offlineCache?.clearPublic(identity.origin) }
        val draftsCleared = runCatching { onAccountDeleted?.invoke(identity.origin, identity.publicId) }.isSuccess
        if (draftsCleared) {
            pendingDeletion.clear(identity.origin, identity.publicId)
        }
    }

    private suspend fun reconcilePendingDeletion(activeOwner: String?) {
        val pending = pendingDeletion.read() ?: return
        if (pending.origin != cookies.origin.toString()) return
        if (activeOwner == pending.owner) {
            // The user is still signed in as that owner, so the previous deletion attempt did not commit.
            pendingDeletion.clear(pending.origin, pending.owner)
            return
        }
        runCatching { offlineCache?.clearPublic(pending.origin) }
        val draftsCleared = runCatching { onAccountDeleted?.invoke(pending.origin, pending.owner) }.isSuccess
        if (draftsCleared) {
            pendingDeletion.clear(pending.origin, pending.owner)
        }
    }

    suspend fun reportPlace(
        markerId: Long,
        reason: ReportReason,
        detail: String?,
        expectedIdentity: SessionIdentity? = null,
    ): CreatedReportReceipt {
        if (detail != null && '\u0000' in detail) throw ApiFailure.InvalidInput("detail")
        val normalizedDetail = detail?.trim()?.takeIf { it.isNotEmpty() }
        if (normalizedDetail != null && normalizedDetail.scalarCount() > ReportReason.DETAIL_MAX_CHARS) {
            throw ApiFailure.InvalidInput("detailLength")
        }
        if (reason == ReportReason.OTHER && normalizedDetail == null) {
            throw ApiFailure.InvalidInput("detailRequired")
        }
        return withContext(io) {
            gate.withLock {
                val identity = identity() ?: throw ApiFailure.SessionRequired()
                if (expectedIdentity != null && expectedIdentity != identity) throw ApiFailure.SessionChanged()
                try {
                    val receipt = apiCall {
                        val envelope = apiForEpoch(identity.epoch)
                            .reportMarker(markerId, ReportPlaceRequest(reason.wireValue, normalizedDetail))
                            .requireEnvelope()
                        val data = envelope.data ?: throw ApiFailure.InvalidResponse()
                        val parsed = LycorisJson.decodeFromJsonElement(CreatedReportReceipt.serializer(), data)
                        if (parsed.id <= 0L || parsed.markerId != markerId) throw ApiFailure.InvalidResponse()
                        parsed
                    }
                    ensureIdentity(identity)
                    receipt
                } catch (failure: ApiFailure) {
                    if (failure is ApiFailure.Http && failure.status == 401) {
                        expire(identity.epoch)
                    }
                    throw failure
                }
            }
        }
    }

    /** Also used by owner-bound contribution workers, once per POST/chunk, never around backoff. */
    suspend fun <T> withAuthenticatedMutation(
        expectedOwner: String? = null,
        expectedIdentity: SessionIdentity? = null,
        block: suspend (LycorisApi, SessionIdentity) -> T,
    ): T = withContext(io) {
        gate.withLock {
            val identity = identity() ?: throw ApiFailure.SessionRequired()
            if (expectedOwner != null && expectedOwner != identity.publicId) throw ApiFailure.SessionChanged()
            if (expectedIdentity != null && expectedIdentity != identity) throw ApiFailure.SessionChanged()
            mutable.update { it.copy(failure = null) }
            try {
                val value = apiCall { block(apiForEpoch(identity.epoch), identity) }
                ensureIdentity(identity)
                value
            } catch (failure: ApiFailure) {
                handleFailure(identity, failure)
                throw failure
            }
        }
    }

    /** Authenticated reads use the epoch's cancellable scope and never borrow the next user's jar. */
    suspend fun <T> withAuthenticatedRead(
        expectedIdentity: SessionIdentity? = null,
        block: suspend (LycorisApi, SessionIdentity) -> T,
    ): T {
        val (identity, readScope) = synchronized(sessionLock) {
            (identity() ?: throw ApiFailure.SessionRequired()) to privateScope
        }
        if (expectedIdentity != null && expectedIdentity != identity) throw ApiFailure.SessionChanged()
        val task = readScope.async {
            try {
                apiCall { block(apiForEpoch(identity.epoch), identity) }.also { ensureIdentity(identity) }
            } catch (failure: ApiFailure) {
                handleFailure(identity, failure)
                throw failure
            }
        }
        return try { task.await() } finally { task.cancel() }
    }

    suspend fun refreshFavorites(language: Language) {
        val currentIdentity = identity() ?: return
        val epoch = currentIdentity.epoch
        val revision = synchronized(sessionLock) {
            if (state.value.epoch != epoch) return
            prepareLanguage(language)
            ++favoritesRead
        }
        val cacheGeneration = offlineCache?.privateGeneration() ?: 0L
        mutable.update { if (it.epoch == epoch) it.copy(
            favoritesLoading = true, favoritesInitialized = false, failure = null,
            favoritePlaces = if (it.privateLanguage == language) it.favoritePlaces else emptyList(),
            createdPlaces = if (it.privateLanguage == language) it.createdPlaces else emptyList(),
            submissions = if (it.privateLanguage == language) it.submissions else emptyList(),
            privateLanguage = language,
        ) else it }
        try {
            withAuthenticatedRead { api, _ ->
                val ids = api.favoriteIds().requireBody().filter { it > 0 }.toSet()
                val places = api.favoritePlaces(language.tag).requireBody().validMarkers().filter { it.id in ids }
                val visiblePlacesToCache = synchronized(sessionLock) {
                    if (favoritesRead != revision) null
                    else {
                        val visible = places.filterNot { place -> place.id in inaccessiblePlaces }
                        mutable.update {
                            if (it.epoch == epoch && it.privateLanguage == language && it.pendingFavoriteIds.isEmpty()) it.copy(
                                favoriteIds = ids - inaccessiblePlaces,
                                favoritePlaces = visible,
                                favoritesInitialized = true,
                            ) else it
                        }
                        if (state.value.epoch == epoch && state.value.user?.publicId == currentIdentity.publicId && state.value.pendingFavoriteIds.isEmpty()) visible else null
                    }
                }
                if (visiblePlacesToCache != null) {
                    offlineCache?.saveFavorites(currentIdentity.origin, currentIdentity.publicId, language, visiblePlacesToCache, cacheGeneration)
                }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: ApiFailure) {
            if (failure is ApiFailure.Network && offlineCache != null) {
                val cached = offlineCache.loadFavorites(currentIdentity.origin, currentIdentity.publicId, language)
                synchronized(sessionLock) {
                    if (favoritesRead == revision && cached.isNotEmpty()) {
                        val visible = cached.filterNot { place -> place.id in inaccessiblePlaces }
                        mutable.update {
                            if (it.epoch == epoch && it.privateLanguage == language && it.favoritePlaces.isEmpty()) {
                                // Keep favoritesInitialized = false so reconnecting fetches authoritative server IDs before mutating.
                                it.copy(
                                    favoriteIds = visible.map { m -> m.id }.toSet(),
                                    favoritePlaces = visible,
                                    favoritesInitialized = false,
                                )
                            } else it.copy(favoritesInitialized = false)
                        }
                    } else if (favoritesRead == revision) {
                        mutable.update { if (it.epoch == epoch) it.copy(favoritesInitialized = false) else it }
                    }
                }
            } else {
                // Shared authenticated read publishes a typed error; existing same-language items remain.
                synchronized(sessionLock) {
                    if (favoritesRead == revision) mutable.update { if (it.epoch == epoch) it.copy(favoritesInitialized = false) else it }
                }
            }
        } finally {
            synchronized(sessionLock) {
                if (favoritesRead == revision) mutable.update { if (it.epoch == epoch) it.copy(favoritesLoading = false) else it }
            }
        }
    }

    /** Per-id guard plus the mutation gate prevents duplicate taps and query/write races. */
    suspend fun toggleFavorite(id: Long, language: Language) = changeFavorite(id, language, desired = null)

    /** Used for deferred "sign in to bookmark" intent; an existing bookmark must not be removed. */
    suspend fun setFavorite(id: Long, desired: Boolean, language: Language) = changeFavorite(id, language, desired)

    private suspend fun changeFavorite(id: Long, language: Language, desired: Boolean?) {
        if (id <= 0) throw ApiFailure.InvalidInput("marker")
        val epoch = identity()?.epoch ?: throw ApiFailure.SessionRequired()
        val accepted = synchronized(sessionLock) {
            if (state.value.epoch != epoch) throw ApiFailure.SessionChanged()
            if (id in state.value.pendingFavoriteIds) false else {
                prepareLanguage(language)
                favoritesRead++ // A pre-write snapshot may no longer publish.
                mutable.update { it.copy(pendingFavoriteIds = it.pendingFavoriteIds + id, favoritesLoading = false) }
                true
            }
        }
        if (!accepted) return
        try {
            withAuthenticatedMutation { api, identity ->
                if (identity.epoch != epoch) throw ApiFailure.SessionChanged()
                if (!state.value.favoritesInitialized) {
                    val initialIds = api.favoriteIds().requireBody().filter { it > 0 }.toSet()
                    synchronized(sessionLock) {
                        mutable.update { if (it.epoch == epoch) it.copy(favoriteIds = initialIds - inaccessiblePlaces) else it }
                    }
                }
                val wasFavorite = id in state.value.favoriteIds
                val shouldBeFavorite = desired ?: !wasFavorite
                val cacheGeneration = offlineCache?.privateGeneration() ?: 0L
                if (wasFavorite != shouldBeFavorite) {
                    if (shouldBeFavorite) api.addFavorite(id).requireSuccess() else {
                        api.removeFavorite(id).requireSuccess()
                        offlineCache?.removeFavorite(identity.origin, identity.publicId, id)
                    }
                }
                mutable.update { if (it.epoch == epoch) it.copy(
                    favoriteIds = if (shouldBeFavorite) it.favoriteIds + id else it.favoriteIds - id,
                    favoritePlaces = if (shouldBeFavorite) it.favoritePlaces else it.favoritePlaces.filterNot { marker -> marker.id == id },
                ) else it }
                // The write already succeeded. Keep that fact even if this reconciliation GET fails.
                val ids = api.favoriteIds().requireBody().filter { it > 0 }.toSet()
                val places = api.favoritePlaces(language.tag).requireBody().validMarkers().filter { it.id in ids }
                val visiblePlaces = synchronized(sessionLock) {
                    val visible = places.filterNot { place -> place.id in inaccessiblePlaces }
                    mutable.update { if (it.epoch == epoch) it.copy(
                        favoriteIds = ids - inaccessiblePlaces, favoritesInitialized = it.privateLanguage == language,
                        favoritePlaces = if (it.privateLanguage == language) visible else it.favoritePlaces,
                    ) else it }
                    if (state.value.epoch == epoch && state.value.privateLanguage == language) visible else null
                }
                if (visiblePlaces != null) {
                    offlineCache?.saveFavorites(identity.origin, identity.publicId, language, visiblePlaces, cacheGeneration)
                }
            }
        } catch (failure: ApiFailure) {
            mutable.update { if (it.epoch == epoch) it.copy(favoritesInitialized = false) else it }
            throw failure
        } finally {
            synchronized(sessionLock) {
                favoritesRead++ // Reject a read that started during this write as well.
                mutable.update { if (it.epoch == epoch) it.copy(pendingFavoriteIds = it.pendingFavoriteIds - id, favoritesLoading = false) else it }
            }
        }
    }

    suspend fun refreshCreated(language: Language) {
        val epoch = identity()?.epoch ?: return
        val revision = synchronized(sessionLock) {
            if (state.value.epoch != epoch) return
            prepareLanguage(language)
            ++createdRead
        }
        mutable.update { if (it.epoch == epoch) it.copy(
            createdLoading = true, failure = null,
            createdPlaces = if (it.privateLanguage == language) it.createdPlaces else emptyList(),
            favoritePlaces = if (it.privateLanguage == language) it.favoritePlaces else emptyList(),
            privateLanguage = language,
        ) else it }
        try {
            withAuthenticatedRead { api, _ ->
                val places = api.createdPlaces(language.tag).requireBody().validMarkers()
                synchronized(sessionLock) {
                    if (createdRead == revision) mutable.update { if (it.epoch == epoch && it.privateLanguage == language) it.copy(createdPlaces = places.filterNot { place -> place.id in inaccessiblePlaces }) else it }
                }
            }
        } catch (_: ApiFailure) {
            // Preserve only the current account's last successful content.
        } finally {
            synchronized(sessionLock) {
                if (createdRead == revision) mutable.update { if (it.epoch == epoch) it.copy(createdLoading = false) else it }
            }
        }
    }

    suspend fun refreshSubmissions(language: Language) {
        val epoch = identity()?.epoch ?: return
        val revision = synchronized(sessionLock) {
            if (state.value.epoch != epoch) return
            prepareLanguage(language)
            ++submissionsRead
        }
        mutable.update {
            if (it.epoch == epoch) it.copy(
                submissionsLoading = true,
                submissions = if (it.privateLanguage == language) it.submissions else emptyList(),
                privateLanguage = language,
            ) else it
        }
        try {
            withAuthenticatedRead { api, _ ->
                val items = api.mySubmissions(language.tag).requireBody().distinctBy { it.stableKey }
                synchronized(sessionLock) {
                    if (submissionsRead == revision) {
                        val visible = items.filterNot { sub -> sub.markerId != null && sub.markerId in inaccessiblePlaces }
                        mutable.update {
                            if (it.epoch == epoch && it.privateLanguage == language) {
                                it.copy(submissions = visible, submissionsSupported = true)
                            } else it
                        }
                    }
                }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: ApiFailure) {
            if (failure is ApiFailure.Http && failure.status == 404) {
                synchronized(sessionLock) {
                    if (submissionsRead == revision) {
                        mutable.update {
                            if (it.epoch == epoch) it.copy(submissions = emptyList(), submissionsSupported = false, failure = null) else it
                        }
                    }
                }
            }
        } finally {
            synchronized(sessionLock) {
                if (submissionsRead == revision) mutable.update { if (it.epoch == epoch) it.copy(submissionsLoading = false) else it }
            }
        }
    }

    suspend fun deleteMarker(id: Long) {
        if (id <= 0L) throw ApiFailure.InvalidInput("marker")
        withAuthenticatedMutation { api, identity ->
            api.deleteMarker(id).requireSuccess()
            prunePlace(id)
            offlineCache?.removePublicMarker(identity.origin, id)
            offlineCache?.removeFavorite(identity.origin, identity.publicId, id)
        }
    }

    fun dismissFailure() { mutable.update { it.copy(failure = null) } }

    fun prunePlace(id: Long) = synchronized(sessionLock) {
        inaccessiblePlaces += id
        mutable.update { it.copy(
            favoriteIds = it.favoriteIds - id,
            favoritePlaces = it.favoritePlaces.filterNot { marker -> marker.id == id },
            createdPlaces = it.createdPlaces.filterNot { marker -> marker.id == id },
            submissions = it.submissions.filterNot { sub -> sub.markerId == id },
        ) }
    }

    private fun prepareLanguage(language: Language) {
        if (state.value.privateLanguage != language) {
            favoritesRead++
            createdRead++
            submissionsRead++
            mutable.update {
                it.copy(
                    privateLanguage = language,
                    favoritePlaces = emptyList(),
                    createdPlaces = emptyList(),
                    submissions = emptyList(),
                    favoritesInitialized = false,
                    favoritesLoading = false,
                    createdLoading = false,
                    submissionsLoading = false,
                )
            }
        }
    }

    private fun ensureIdentity(expected: SessionIdentity) {
        if (identity() != expected) throw ApiFailure.SessionChanged()
    }

    private fun handleFailure(identity: SessionIdentity, failure: ApiFailure) {
        if (failure is ApiFailure.Http && failure.status == 401) expire(identity.epoch)
        else mutable.update { if (it.epoch == identity.epoch) it.copy(failure = failure) else it }
    }

    private fun publishUser(epoch: Long, user: User) {
        synchronized(sessionLock) {
            val previous = state.value
            if (previous.epoch != epoch) throw ApiFailure.SessionChanged()
            val priorOwner = previous.user?.publicId ?: previous.offlineCachedOwner
            if (priorOwner != null && priorOwner != user.publicId) {
                // Even an unexpected server-side identity replacement (or offline-cache owner mismatch)
                // must not keep private caches.
                transition(clearCookies = false, clearPrivateCache = true)
                mutable.update { it.copy(user = user, initialized = true, busy = false, offlineCachedOwner = null) }
            } else {
                mutable.update { it.copy(user = user, initialized = true, busy = false, failure = null, offlineCachedOwner = null) }
                offlineCache?.let { cache ->
                    val origin = cookies.origin.toString()
                    scope.launch(io) { cache.pruneOtherOwners(origin, user.publicId) }
                }
            }
            cookies.saveOwner(user.publicId)
        }
    }

    private fun expire(epoch: Long) {
        synchronized(sessionLock) {
            if (state.value.epoch == epoch) transition(clearCookies = true, failure = ApiFailure.SessionRequired())
        }
    }

    private fun clearOfflinePrivateCache() {
        offlineCache?.let { cache ->
            val invalidated = cache.beginPrivateInvalidation()
            scope.launch(io) { cache.clearPrivateUpTo(invalidated) }
        }
    }

    private fun transition(
        clearCookies: Boolean,
        failure: ApiFailure? = null,
        initialized: Boolean = true,
        busy: Boolean = false,
        loginLockedUntilMs: Long = state.value.loginLockedUntilMs,
        clearPrivateCache: Boolean = clearCookies,
    ): Long = synchronized(sessionLock) {
        privateScope.cancel()
        privateScope = newPrivateScope()
        favoritesRead++
        createdRead++
        submissionsRead++
        inaccessiblePlaces.clear()
        if (clearPrivateCache) clearOfflinePrivateCache()
        var transitionFailure: ApiFailure? = null
        try {
            cookies.advanceEpoch(clearCookies)
        } catch (error: ApiFailure) {
            transitionFailure = error
            throw error
        } finally {
            mutable.value = AccountState(
                initialized = transitionFailure != null || initialized,
                busy = transitionFailure == null && busy,
                epoch = cookies.epoch(), failure = transitionFailure ?: failure,
                loginLockedUntilMs = loginLockedUntilMs,
            )
        }
        cookies.epoch()
    }
}

private fun User.validUser(): User = also { if (publicId.isBlank()) throw ApiFailure.InvalidResponse() }
private fun String.scalarCount(): Int = codePointCount(0, length)
private fun validatePassword(password: String) {
    if (password.length < 4 || password.toByteArray(Charsets.UTF_8).size > 72) throw ApiFailure.InvalidInput("password")
}
/**
 * Registration only. Sign-in matches a username or an email, so a new username shaped like an
 * address could shadow someone's email; existing usernames containing `@` still sign in.
 */
fun isRegistrableUsername(username: String): Boolean = '@' !in username
private fun validateRegistration(username: String, nickname: String, email: String, password: String) {
    if (username.isBlank() || username.trim().scalarCount() > 255) throw ApiFailure.InvalidInput("username")
    if (!isRegistrableUsername(username)) throw ApiFailure.InvalidInput("usernameAt")
    if (nickname.trim().scalarCount() > 255) throw ApiFailure.InvalidInput("nickname")
    if (!validEmailAddress(email)) throw ApiFailure.InvalidInput("email")
    if (!validRegistrationPassword(password)) throw ApiFailure.InvalidInput("registrationPassword")
}

internal fun validEmailAddress(email: String): Boolean {
    val normalized = email.trim().lowercase()
    if (normalized.toByteArray().size > 254 || normalized.any { it.isWhitespace() } || ".." in normalized) return false
    val parts = normalized.split('@')
    if (parts.size != 2 || parts.first().isEmpty() || parts.first().toByteArray().size > 64 ||
        parts.first().startsWith('.') || parts.first().endsWith('.')) return false
    val labels = parts.last().split('.')
    return labels.size >= 2 && labels.all { it.isNotEmpty() && !it.startsWith('-') && !it.endsWith('-') }
}

internal fun validRegistrationPassword(password: String): Boolean =
    password.length >= 8 && password.toByteArray().size <= 72
