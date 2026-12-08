package com.lycoris.maps.core.data

import com.lycoris.maps.core.data.cache.OfflineReadCache
import com.lycoris.maps.core.data.preferences.SearchType
import com.lycoris.maps.core.model.GeoBounds
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.model.Marker
import com.lycoris.maps.core.model.PlaceCategory
import com.lycoris.maps.core.model.validCoordinate
import com.lycoris.maps.core.model.validMarkers
import com.lycoris.maps.core.network.ApiFailure
import com.lycoris.maps.core.network.LycorisApi
import com.lycoris.maps.core.network.apiCall
import com.lycoris.maps.core.network.requireBody
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class PlaceListState(
    val places: List<Marker> = emptyList(),
    val language: Language = Language.ZH,
    val loading: Boolean = false,
    val failure: ApiFailure? = null,
    val loaded: Boolean = false,
    val query: String = "",
)

data class PlaceDetailState(
    val id: Long? = null,
    val place: Marker? = null,
    val language: Language = Language.ZH,
    val loading: Boolean = false,
    val failure: ApiFailure? = null,
    val missing: Boolean = false,
)

/** Independent request channels keep search cancellation from interfering with the map. */
class PlaceRepository(
    private val publicApi: LycorisApi,
    private val scope: CoroutineScope,
    private val accounts: AccountRepository? = null,
    private val offlineCache: OfflineReadCache? = null,
    private val origin: String = "",
) {
    private class Channel {
        val state = MutableStateFlow(PlaceListState())
        var generation = 0L
        var job: Job? = null
    }
    private val viewportChannel = Channel()
    private val searchChannel = Channel()
    private val nearbyChannel = Channel()
    val viewport: StateFlow<PlaceListState> = viewportChannel.state.asStateFlow()
    val search: StateFlow<PlaceListState> = searchChannel.state.asStateFlow()
    val nearby: StateFlow<PlaceListState> = nearbyChannel.state.asStateFlow()
    private val detailMutable = MutableStateFlow(PlaceDetailState())
    val detail: StateFlow<PlaceDetailState> = detailMutable.asStateFlow()
    private val lock = Any()
    private val inaccessible = mutableSetOf<Long>()
    private var detailGeneration = 0L
    private var detailJob: Job? = null
    private var detailAwaitingRestore = false
    private var observedEpoch = accounts?.state?.value?.epoch

    init {
        if (accounts != null) scope.launch {
            accounts.state.map { it.epoch }.distinctUntilChanged().collect { epoch ->
                synchronized(lock) {
                    if (observedEpoch != epoch) {
                        observedEpoch = epoch
                        inaccessible.clear() // A new account may legitimately see a previously hidden place.
                        // A cold-start deep link that started before initial session restore has not issued
                        // any HTTP request yet (it is parked in awaitReadyState) and has not shown private data;
                        // let it finish with the restored epoch instead of wiping the detail sheet blank.
                        if (!(detailAwaitingRestore && detailMutable.value.place == null)) {
                            detailGeneration++
                            detailJob?.cancel()
                            detailAwaitingRestore = false
                            // Public viewport/search data is identity independent. A private detail is not.
                            detailMutable.update {
                                if (it.place?.publiclyVisible == true) it.copy(loading = false)
                                else PlaceDetailState(language = it.language)
                            }
                        }
                    }
                }
            }
        }
    }

    fun loadViewport(bounds: GeoBounds, language: Language, categories: Set<PlaceCategory> = emptySet()): Job =
        requestList(
            channel = viewportChannel,
            query = "${bounds}|${categories.sortedBy { it.wireValue }}",
            language = language,
            retainSameLanguage = true,
            onLoaded = { markers ->
                if (categories.isEmpty()) offlineCache?.savePublicMarkers(origin, language, markers)
            },
            offlineFallback = {
                val cached = offlineCache?.loadPublicMarkers(origin, language, bounds).orEmpty()
                if (categories.isEmpty()) cached
                else {
                    val allowed = categories.map { it.wireValue }.toSet()
                    cached.filter { marker -> marker.facilityCategories.any { it in allowed } }
                }
            },
        ) {
            coroutineScope {
                bounds.segments().map { segment -> async {
                    publicApi.viewport(
                        segment.south, segment.north, segment.west, segment.east,
                        categories.takeIf { it.isNotEmpty() }?.map { it.wireValue }?.sorted()?.joinToString(","), language.tag,
                    ).requireBody()
                } }.awaitAll().flatten()
            }
        }

    fun search(query: String, language: Language, debounceMillis: Long = 300): Job =
        requestList(searchChannel, query.trim(), language, debounceMillis = debounceMillis) {
            if (query.isBlank()) emptyList() else publicApi.search(query.trim(), language.tag).requireBody()
        }

    // Search returns the complete result set. Keep it intact so changing the preference
    // re-filters existing and in-flight results without new requests or affecting Nearby.
    fun searchResults(types: Flow<SearchType>): Flow<PlaceListState> = combine(search, types) { result, type ->
        val category = type.category
        if (category == null) result else result.copy(places = result.places.filter { category.wireValue in it.facilityCategories })
    }

    fun loadNearby(lat: Double, lng: Double, radiusMeters: Int, category: PlaceCategory, language: Language): Job =
        requestList(nearbyChannel, "$lat|$lng|$radiusMeters|${category.wireValue}", language) {
            if (!validCoordinate(lat, lng)) throw ApiFailure.InvalidInput("coordinate")
            if (radiusMeters !in 1..50000) throw ApiFailure.InvalidInput("radius")
            publicApi.nearby(lat, lng, radiusMeters, category.wireValue, language.tag).requireBody()
        }

    fun loadDetail(id: Long, language: Language): Job = synchronized(lock) {
        val currentEpoch = accounts?.state?.value?.epoch
        if (currentEpoch != null && observedEpoch != currentEpoch) {
            // Sync observedEpoch before starting a new request so a delayed epoch collector cannot
            // retroactively cancel a detail load that was already started under the new epoch.
            observedEpoch = currentEpoch
            inaccessible.clear()
        }
        detailJob?.cancel()
        val generation = ++detailGeneration
        detailAwaitingRestore = accounts?.state?.value?.initialized == false
        val previous = detailMutable.value
        detailMutable.value = PlaceDetailState(
            id = id, language = language, loading = true,
            place = previous.place.takeIf { previous.id == id && previous.language == language },
        )
        scope.launch {
            var requestEpoch: Long? = null
            var detailRequestStarted = false
            try {
                if (id <= 0) throw ApiFailure.InvalidInput("marker")
                // A cold private deep link must not issue an anonymous 404 while /me is restoring.
                val ready = accounts?.awaitReadyState()
                val epoch = ready?.epoch
                requestEpoch = epoch
                synchronized(lock) {
                    if (generation == detailGeneration) {
                        detailAwaitingRestore = false
                        if (epoch != null && observedEpoch != epoch) {
                            observedEpoch = epoch
                            inaccessible.clear()
                        }
                    }
                }
                val identity = if (ready?.user != null) accounts?.identity()?.takeIf {
                    it.epoch == epoch && it.publicId == ready.user.publicId
                } ?: throw ApiFailure.SessionChanged() else null
                detailRequestStarted = true
                val place = apiCall {
                    if (identity != null && accounts != null) accounts.withAuthenticatedRead(expectedIdentity = identity) { api, _ -> api.marker(id, language.tag).requireBody() }
                    else publicApi.marker(id, language.tag).requireBody()
                }
                if (!place.hasValidLocation || place.id != id || place.deactivated) throw ApiFailure.InvalidResponse()
                synchronized(lock) {
                    if (generation == detailGeneration && epoch == accounts?.state?.value?.epoch) {
                        inaccessible.remove(id)
                        detailMutable.value = PlaceDetailState(id, place, language)
                    }
                }
                if (place.publiclyVisible) {
                    offlineCache?.savePublicMarkers(origin, language, listOf(place))
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: ApiFailure) {
                val cachedDetail = if (failure is ApiFailure.Network && detailMutable.value.place == null) {
                    offlineCache?.loadPublicMarker(origin, language, id)
                        ?: accounts?.state?.value?.favoritePlaces?.firstOrNull { it.id == id }
                        ?: accounts?.identity()?.let { identity ->
                            offlineCache?.loadFavorites(identity.origin, identity.publicId, language)
                                ?.firstOrNull { it.id == id }
                        }
                        ?: accounts?.state?.value?.offlineCachedOwner?.takeIf { accounts.hasUnverifiedSession() }?.let { owner ->
                            offlineCache?.loadFavorites(origin, owner, language)
                                ?.firstOrNull { it.id == id }
                        }
                } else null
                synchronized(lock) {
                    if (generation == detailGeneration && (!detailRequestStarted || requestEpoch == accounts?.state?.value?.epoch)) {
                        val missing = detailRequestStarted && failure is ApiFailure.Http && failure.status == 404
                        if (missing) pruneLocked(id)
                        detailMutable.update {
                            it.copy(
                                place = if (missing) null else (it.place ?: cachedDetail),
                                loading = false,
                                failure = failure,
                                missing = missing,
                            )
                        }
                    }
                }
            } finally {
                synchronized(lock) {
                    if (generation == detailGeneration) {
                        detailAwaitingRestore = false
                        detailMutable.update { it.copy(loading = false) }
                    }
                }
            }
        }.also { detailJob = it }
    }

    fun closeDetail() = synchronized(lock) {
        detailGeneration++
        detailJob?.cancel()
        detailAwaitingRestore = false
        detailMutable.value = PlaceDetailState(language = detailMutable.value.language)
    }

    fun cancelSearch() = synchronized(lock) {
        searchChannel.generation++
        searchChannel.job?.cancel()
        searchChannel.state.update { it.copy(loading = false) }
    }

    fun prune(id: Long) = synchronized(lock) { pruneLocked(id) }

    private fun pruneLocked(id: Long) {
        inaccessible += id
        accounts?.prunePlace(id)
        offlineCache?.let { cache -> scope.launch { cache.removePublicMarker(origin, id) } }
        for (channel in listOf(viewportChannel, searchChannel, nearbyChannel)) {
            channel.state.update { it.copy(places = it.places.filterNot { place -> place.id == id }) }
        }
        detailMutable.update { if (it.id == id) it.copy(place = null, missing = true) else it }
    }

    private fun requestList(
        channel: Channel,
        query: String,
        language: Language,
        retainSameLanguage: Boolean = false,
        debounceMillis: Long = 0,
        onLoaded: (suspend (List<Marker>) -> Unit)? = null,
        offlineFallback: (suspend () -> List<Marker>)? = null,
        load: suspend () -> List<Marker>,
    ): Job = synchronized(lock) {
        channel.job?.cancel()
        val generation = ++channel.generation
        val previous = channel.state.value
        val retain = previous.language == language && (retainSameLanguage || previous.query == query)
        channel.state.value = PlaceListState(
            places = if (retain) previous.places else emptyList(),
            language = language, loading = true, loaded = retain && previous.loaded, query = query,
        )
        scope.launch {
            try {
                if (debounceMillis > 0) delay(debounceMillis)
                val result = apiCall { load() }.validMarkers().filter { it.publiclyVisible }
                val filtered = synchronized(lock) {
                    result.filterNot { it.id in inaccessible }.also { items ->
                        if (generation == channel.generation) channel.state.value = PlaceListState(
                            items, language, loaded = true, query = query,
                        )
                    }
                }
                onLoaded?.invoke(filtered)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: ApiFailure) {
                val cached = if (failure is ApiFailure.Network) {
                    offlineFallback?.invoke().orEmpty()
                } else emptyList()
                synchronized(lock) {
                    if (generation == channel.generation) {
                        channel.state.update {
                            if (cached.isNotEmpty()) {
                                it.copy(
                                    places = cached.filterNot { place -> place.id in inaccessible },
                                    loading = false,
                                    loaded = true,
                                    failure = failure,
                                )
                            } else {
                                it.copy(loading = false, failure = failure)
                            }
                        }
                    }
                }
            } finally {
                synchronized(lock) {
                    if (generation == channel.generation) channel.state.update { it.copy(loading = false) }
                }
            }
        }.also { channel.job = it }
    }
}
