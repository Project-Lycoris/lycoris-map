package com.lycoris.maps.app

import android.content.Context
import com.lycoris.maps.core.data.cache.OfflineCacheDatabase
import com.lycoris.maps.core.data.cache.OfflineReadCache
import com.lycoris.maps.core.data.cache.RoomOfflineReadCache
import com.lycoris.maps.core.data.drafts.*
import com.lycoris.maps.core.media.PhotoImporter
import com.lycoris.maps.feature.contributions.*
import com.lycoris.maps.BuildConfig
import com.lycoris.maps.core.data.AccountRepository
import com.lycoris.maps.core.data.PrefsPendingDeletionStore
import com.lycoris.maps.core.data.preferences.PreferencesRepository
import com.lycoris.maps.core.network.ApiClients
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

class AppContainer(context: Context) {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val clients = ApiClients.create(context, BuildConfig.API_BASE_URL,
        "LycorisAndroid/${BuildConfig.VERSION_NAME} (+https://lycoris-map.com)", BuildConfig.TEST_ENVIRONMENT)
    private val offlineDatabase = OfflineCacheDatabase.open(context)
    val offlineCache: OfflineReadCache = RoomOfflineReadCache(offlineDatabase.cache())
    val accounts = AccountRepository(
        clients,
        scope,
        offlineCache = offlineCache,
        pendingDeletion = PrefsPendingDeletionStore(context),
    )
    val googleMapsAvailability = com.lycoris.maps.core.map.GoogleMapsAvailability.check(context)
    val preferences = PreferencesRepository(context, scope, tiandituAvailable = BuildConfig.TIANDITU_MAPS_CONFIGURED,
        googleAvailable = googleMapsAvailability == com.lycoris.maps.core.map.GoogleMapsAvailability.AVAILABLE,
        tencentAvailable = BuildConfig.TENCENT_MAPS_CONFIGURED)
    private val database = ContributionDatabase.open(context)
    private val drafts = RoomDraftStore(database.drafts())
    private val locks = DraftLocks()
    private val photos = PhotoImporter(context)
    val contributionEngine = ContributionEngine(drafts, locks, AccountContributionTransport(accounts), photos.files)
    val contributions = ContributionCoordinator(accounts, drafts, locks, photos, contributionEngine, WorkContributionScheduler(context), scope)
    init {
        accounts.onAccountDeleted = { origin, owner ->
            contributions.purgeOwner(origin, owner)
        }
        scope.launch { accounts.restore() }
    }
}
