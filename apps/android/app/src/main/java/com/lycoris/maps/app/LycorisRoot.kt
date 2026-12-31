package com.lycoris.maps.app

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lycoris.maps.R
import com.lycoris.maps.core.data.PlaceListState
import com.lycoris.maps.core.data.preferences.MapSource
import com.lycoris.maps.core.designsystem.ProvideLycorisLocale
import com.lycoris.maps.core.designsystem.localizedFor
import com.lycoris.maps.core.designsystem.lycorisString
import com.lycoris.maps.core.map.*
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.model.Marker
import com.lycoris.maps.core.model.OpeningStatus
import com.lycoris.maps.core.model.PlaceCategory
import com.lycoris.maps.core.model.Submission
import com.lycoris.maps.core.model.SubmissionReason
import com.lycoris.maps.core.model.openingStatus
import com.lycoris.maps.core.platform.*
import com.lycoris.maps.feature.account.*
import com.lycoris.maps.feature.contributions.ContributionPanel
import com.lycoris.maps.feature.contributions.DraftPhase
import com.lycoris.maps.feature.map.*
import com.lycoris.maps.feature.places.*
import com.lycoris.maps.feature.settings.SettingsDialog
import com.lycoris.maps.feature.settings.TencentPrivacyDialog
import java.time.Instant

@Composable
fun LycorisRoot(model: HomeViewModel) {
    val baseContext = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(lifecycle, model) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) model.onNetworkAvailable()
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    DisposableEffect(baseContext, model) {
        val connectivity = runCatching { baseContext.getSystemService(ConnectivityManager::class.java) }.getOrNull()
        val mainHandler = Handler(Looper.getMainLooper())
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                mainHandler.post { model.onNetworkAvailable() }
            }
        }
        val registered = connectivity != null && runCatching {
            connectivity.registerDefaultNetworkCallback(callback)
            true
        }.getOrDefault(false)
        onDispose {
            mainHandler.removeCallbacksAndMessages(null)
            if (registered) runCatching { connectivity?.unregisterNetworkCallback(callback) }
        }
    }
    val map = rememberNativeMapState()
    val preferences by model.preferences.collectAsStateWithLifecycle()
    val account by model.accounts.state.collectAsStateWithLifecycle()
    val section by model.section.collectAsStateWithLifecycle()
    val page by model.page.collectAsStateWithLifecycle()
    val query by model.query.collectAsStateWithLifecycle()
    val notice by model.notice.collectAsStateWithLifecycle()
    val viewport by model.places.viewport.collectAsStateWithLifecycle()
    val search by model.search.collectAsStateWithLifecycle()
    val nearby by model.places.nearby.collectAsStateWithLifecycle()
    val nearbyCategory by model.nearbyCategory.collectAsStateWithLifecycle()
    val selectedCategories by model.selectedCategories.collectAsStateWithLifecycle()
    val openNowOnly by model.openNowOnly.collectAsStateWithLifecycle()
    val detail by model.places.detail.collectAsStateWithLifecycle()
    val allowInitialCenter by model.allowInitialCenter.collectAsStateWithLifecycle()
    val picking by model.pickingLocation.collectAsStateWithLifecycle()
    val draftId by model.draftId.collectAsStateWithLifecycle()
    val reportMarkerId by model.reportMarkerId.collectAsStateWithLifecycle()
    val reportLock by model.reportLock.collectAsStateWithLifecycle()
    val deletingMarkerId by model.deletingMarkerId.collectAsStateWithLifecycle()
    val drafts by model.container.contributions.drafts.collectAsStateWithLifecycle()
    val zh = preferences.language == Language.ZH

    ProvideLycorisLocale(preferences.language) {
        val context = LocalContext.current
        val needsTencentPrivacy = preferences.initialized && preferences.mapSource == MapSource.TENCENT && !preferences.tencentPrivacyAccepted
        val renderSource = if (needsTencentPrivacy) MapSource.OSM else preferences.mapSource
        val devices = rememberDeviceActions(
            map, preferences.language, { model.setQuery(it); model.search() }, model::message,
            allowInitialCenter = allowInitialCenter, onBackgroundMessage = model::backgroundMessage,
            onLocalNetworkGranted = model::retryViewport,
        )
        var setting by rememberSaveable { mutableStateOf<String?>(null) }
        var accountPage by rememberSaveable { mutableStateOf(AccountPage.LOGIN) }
        var centeredDetailId by rememberSaveable { mutableStateOf<Long?>(null) }
        val navigation = remember(baseContext) {
            NavigationLauncher(baseContext, tencentDeveloperKey = readTencentApiKey(baseContext))
        }
        var webFallback by remember { mutableStateOf<NavigationDestination?>(null) }
        var previousPage by rememberSaveable { mutableStateOf(page) }
        var awaitingAccountRestore by remember { mutableStateOf(true) }
        LaunchedEffect(page, account.initialized) {
            val restored = awaitingAccountRestore && account.initialized
            if (!account.initialized) awaitingAccountRestore = true
            else awaitingAccountRestore = false
            if (page == SecondaryPage.ACCOUNT && previousPage != SecondaryPage.ACCOUNT) accountPage = if (account.user == null) AccountPage.LOGIN else AccountPage.PROFILE
            else if (restored && page == SecondaryPage.ACCOUNT && account.user != null && accountPage == AccountPage.LOGIN) accountPage = AccountPage.PROFILE
            previousPage = page
        }
        LaunchedEffect(page) { devices.cancelVoice() }
        LaunchedEffect(page, viewport.failure, detail.failure, detail.missing, search.failure, nearby.failure, preferences.language) {
            val failure = when (page) {
                SecondaryPage.DETAIL -> detail.failure?.takeUnless { detail.missing }
                SecondaryPage.NEARBY -> nearby.failure
                SecondaryPage.SEARCH -> search.failure
                else -> null
            } ?: viewport.failure
            model.backgroundMessage(failure?.displayMessage(preferences.language))
        }
        LaunchedEffect(detail.place?.id, page, map.ready) {
            if (page != SecondaryPage.DETAIL) {
                centeredDetailId = null
            } else if (map.ready) {
                detail.place?.takeIf { it.id != centeredDetailId }?.let {
                    centeredDetailId = it.id
                    map.moveTo(it.lat, it.lng, map.camera.zoom.coerceAtLeast(15.0))
                }
            }
        }
        fun close() {
            if (page == SecondaryPage.ACCOUNT && accountPage == AccountPage.DELETE_ACCOUNT && account.busy) return
            devices.cancelVoice()
            if (page == SecondaryPage.ACCOUNT && accountPage in setOf(AccountPage.EDIT_PROFILE, AccountPage.PASSWORD, AccountPage.DELETE_ACCOUNT)) accountPage = AccountPage.PROFILE
            else if (page == SecondaryPage.ACCOUNT && accountPage in setOf(AccountPage.REGISTER, AccountPage.RESET)) accountPage = AccountPage.LOGIN
            else model.closeSecondary()
        }
        BackHandler(picking) { model.cancelPicking() }
        val title = when (page) {
            SecondaryPage.SEARCH -> lycorisString(R.string.title_search_results, preferences.language)
            SecondaryPage.NEARBY -> lycorisString(R.string.title_nearby, preferences.language)
            SecondaryPage.DETAIL -> detail.place?.title ?: lycorisString(R.string.title_place_details, preferences.language)
            SecondaryPage.ACCOUNT -> if (!account.initialized) lycorisString(R.string.title_account, preferences.language) else accountPage.title(preferences.language)
            SecondaryPage.CREATED -> lycorisString(R.string.title_my_places, preferences.language)
            SecondaryPage.SUBMISSIONS -> lycorisString(R.string.title_my_submissions, preferences.language)
            SecondaryPage.CONTRIBUTION -> lycorisString(R.string.title_contribute, preferences.language)
            null -> null
        }
        val refLat = devices.location.fix?.latitude ?: map.camera.latitude
        val refLng = devices.location.fix?.longitude ?: map.camera.longitude
        PlaceImageScope(model.container.clients, account) {
            val now = LocalPlaceTime.current
            val filteredViewport = remember(viewport, selectedCategories, openNowOnly, now) {
                viewport.copy(places = filterPlaces(viewport.places, selectedCategories, openNowOnly, now))
            }
            val renderedPlaces = remember(filteredViewport.places, detail.place, page) {
                (filteredViewport.places + listOfNotNull(detail.place?.takeIf { page == SecondaryPage.DETAIL })).distinctBy { it.id }
            }
            HomeScreen(
                map, zh, section, model::selectSection, query, model::setQuery, model::search, devices.onVoice,
                { SearchAccountAvatar(account, model.container.clients, preferences.language) }, model::account, devices.onLocate,
                { category ->
                    val fix = devices.location.fix
                    model.nearby(category, fix?.latitude ?: map.camera.latitude, fix?.longitude ?: map.camera.longitude)
                },
                model::contribute, { setting = "source" }, { setting = it }, preferences.radiusMeters, renderSource.title(preferences.language),
                mapSource = if (preferences.initialized) renderSource else MapSource.OSM,
                searchType = preferences.searchType,
                secondaryTitle = title,
                secondaryKey = page?.let { if (it == SecondaryPage.DETAIL) "detail:${detail.id}" else if (it == SecondaryPage.ACCOUNT) "account:$accountPage" else it.name },
                onCloseSecondary = model::closeSecondary,
                onBackSecondary = ::close,
                notice = if (picking) lycorisString(R.string.picking_notice, preferences.language) else notice,
                onDismissNotice = { if (picking) model.cancelPicking() else model.message(null) },
                onAttribution = {
                    val url = if (renderSource == MapSource.TIANDITU) "https://www.tianditu.gov.cn/" else "https://www.openstreetmap.org/copyright"
                    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                        .onFailure { model.message(context.localizedFor(preferences.language).getString(R.string.error_no_browser)) }
                },
                onUserGesture = model::mapGesture,
                onCameraIdle = model::cameraIdle,
                onMapClick = { lat, lng -> model.pickLocation(lat, lng) },
                selectedCategories = selectedCategories,
                openNowOnly = openNowOnly,
                onToggleCategory = model::toggleCategory,
                onToggleOpenNow = model::toggleOpenNow,
                onClearFilters = model::clearFilters,
                pickingLocation = picking,
                onConfirmCenter = {
                    val center = map.snapshotCamera()
                    model.pickLocation(center.latitude, center.longitude)
                },
                onCancelPicking = model::cancelPicking,
                mapLayers = {
                    val selectedPlaceId = detail.place?.id?.takeIf { page == SecondaryPage.DETAIL }
                    if (renderSource == MapSource.GOOGLE) GooglePlaceLayers(
                        map, renderedPlaces,
                        { if (!picking) model.detail(it) }, devices.location.fix, devices.headingState,
                        onPickCoordinate = if (picking) model::pickLocation else null,
                        selectedPlaceId = selectedPlaceId,
                    )
                    else if (renderSource == MapSource.TENCENT && preferences.initialized) TencentPlaceLayers(
                        map, renderedPlaces,
                        { if (!picking) model.detail(it) }, devices.location.fix, devices.headingState,
                        onPickCoordinate = if (picking) model::pickLocation else null,
                        selectedPlaceId = selectedPlaceId,
                    )
                    else PlaceLayers(
                        map, renderedPlaces, { if (!picking) model.detail(it) },
                        devices.location.fix, devices.headingState, pickingLocation = picking,
                    )
                },
                panelContent = {
                    when (page) {
                        SecondaryPage.SEARCH -> placeItems(
                            search, model.container.clients, account, zh, model::detail, model::search,
                            referenceLat = refLat, referenceLng = refLng,
                        )
                        SecondaryPage.NEARBY -> {
                            item(key = "nearby-subtitle", contentType = "summary") {
                                Column(Modifier.padding(horizontal = 30.dp).padding(bottom = 11.dp), verticalArrangement = Arrangement.spacedBy(11.dp)) {
                                    val radiusText = if (preferences.radiusMeters % 1000 == 0) "${preferences.radiusMeters / 1000}km" else "${preferences.radiusMeters}m"
                                    val categoryLabel = nearbyCategories.firstOrNull { it.key == nearbyCategory.wireValue }
                                        ?.let { if (zh) it.zh else it.en } ?: categoryName(nearbyCategory.wireValue, zh)
                                    Text("$categoryLabel · $radiusText", style = MaterialTheme.typography.bodyMedium)
                                    if (devices.location.fix == null) Text(
                                        lycorisString(R.string.nearby_center_hint, preferences.language),
                                        style = MaterialTheme.typography.bodySmall,
                                    )
                                }
                            }
                            placeItems(
                                nearby, model.container.clients, account, zh, model::detail, { model.nearby(null) },
                                referenceLat = refLat, referenceLng = refLng,
                            )
                        }
                        SecondaryPage.DETAIL -> item(key = "place-detail", contentType = "detail") {
                            Column {
                                if (detail.loading) LinearProgressIndicator(Modifier.fillMaxWidth().padding(horizontal = 30.dp))
                                if (detail.missing) {
                                    Text(lycorisString(R.string.place_unavailable, preferences.language), Modifier.padding(horizontal = 30.dp))
                                } else {
                                    detail.failure?.let { failure ->
                                        Text(failure.displayMessage(preferences.language), Modifier.padding(horizontal = 30.dp))
                                        TextButton(model::retryDetail, Modifier.padding(horizontal = 30.dp)) {
                                            Text(lycorisString(R.string.action_retry, preferences.language))
                                        }
                                    }
                                    if (!detail.loading && detail.place == null && detail.failure == null) {
                                        TextButton(model::retryDetail, Modifier.padding(horizontal = 30.dp)) {
                                            Text(lycorisString(R.string.action_retry, preferences.language))
                                        }
                                    }
                                }
                                detail.place?.let { place ->
                                    val fix = devices.location.fix
                                    val isOwner = account.user != null && (
                                        place.userPublicId == account.user?.publicId ||
                                            account.createdPlaces.any { it.id == place.id }
                                        )
                                    PlaceDetailContent(
                                        place, model.container.clients, account, zh, fix?.latitude, fix?.longitude,
                                        onFavorite = { model.favorite(place.id) },
                                        onNavigate = {
                                            val destination = NavigationDestination(place.id, place.title, place.lat, place.lng)
                                            val chooserTitle = context.localizedFor(preferences.language).getString(R.string.nav_choose_app)
                                            if (navigation.showChooser(context, destination, chooserTitle) is ExternalActionResult.NoNavigationApp) {
                                                webFallback = destination
                                            }
                                        },
                                        onShare = {
                                            if (PlaceSharing.share(context, place.id, place.title, preferences.language.tag) == ExternalActionResult.Unavailable) {
                                                model.message(context.localizedFor(preferences.language).getString(R.string.error_no_share_app))
                                            }
                                        },
                                        onEdit = { model.edit(place) },
                                        onReport = { model.startReport(place.id) },
                                        canDelete = isOwner,
                                        deleteBusy = deletingMarkerId == place.id || account.busy,
                                        onDelete = { model.deletePlace(place.id) },
                                    )
                                }
                            }
                        }
                        SecondaryPage.ACCOUNT -> item(key = "account-content", contentType = "account") {
                            if (!account.initialized) Column(Modifier.fillMaxWidth().padding(horizontal = 30.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                LinearProgressIndicator(Modifier.fillMaxWidth())
                                Text(lycorisString(R.string.account_restoring, preferences.language))
                            } else AccountPanel(
                                model.accounts, model.container.clients, preferences.language, accountPage,
                                { accountPage = it }, model::signedIn, model::closeSecondary, model::myPlaces,
                                onMySubmissions = model::mySubmissions, verificationTimers = model.verificationTimers,
                            )
                        }
                        SecondaryPage.CREATED -> {
                            item(key = "drafts-heading") {
                                Text(lycorisString(R.string.drafts_heading, preferences.language), Modifier.padding(horizontal = 30.dp))
                            }
                            items(drafts.filter { it.phase != DraftPhase.COMPLETE }, key = { "draft:${it.id}" }, contentType = { "draft" }) { draft ->
                                TextButton({ model.openDraft(draft.id) }, Modifier.fillMaxWidth().padding(horizontal = 30.dp)) {
                                    Column(Modifier.fillMaxWidth()) {
                                        Text(draft.fields.title.ifBlank { lycorisString(R.string.draft_unfinished, preferences.language) })
                                        Text(
                                            java.text.DateFormat.getDateTimeInstance(
                                                java.text.DateFormat.SHORT,
                                                java.text.DateFormat.SHORT,
                                                if (zh) java.util.Locale.SIMPLIFIED_CHINESE else java.util.Locale.ENGLISH,
                                            ).format(java.util.Date(draft.updatedAt)),
                                            style = MaterialTheme.typography.labelSmall,
                                        )
                                    }
                                }
                            }
                            placeItems(
                                PlaceListState(account.createdPlaces, preferences.language, account.createdLoading, account.failure, account.initialized),
                                model.container.clients, account, zh, model::detail, model::myPlaces,
                            )
                        }
                        SecondaryPage.SUBMISSIONS -> submissionItems(
                            submissions = account.submissions,
                            loading = account.submissionsLoading,
                            failure = account.failure,
                            language = preferences.language,
                            onRetry = model::mySubmissions,
                            onOpenMarker = model::detail,
                        )
                        SecondaryPage.CONTRIBUTION -> item(key = "contribution-content", contentType = "form") {
                            ContributionPanel(
                                drafts.firstOrNull { it.id == draftId },
                                preferences.language,
                                model::draftCommand,
                                model.container.contributions,
                                onRepickLocation = model::repickLocation,
                            )
                        }
                        null -> when (section) {
                            MainSection.EXPLORE -> {
                                item(key = "positions-title", contentType = "heading") {
                                    PanelTitle(lycorisString(R.string.title_positions, preferences.language), chinese = zh, startPadding = 11.dp, endPadding = 11.dp, bottomPadding = 11.dp)
                                }
                                placeItems(
                                    filteredViewport, model.container.clients, account, zh, model::detail, model::retryViewport,
                                    horizontalPadding = 11.dp, referenceLat = refLat, referenceLng = refLng,
                                )
                            }
                            MainSection.BOOKMARKS -> if (account.user == null && account.favoritePlaces.isEmpty() && account.offlineCachedOwner == null && !model.accounts.hasUnverifiedSession()) item(key = "bookmark-sign-in", contentType = "account-prompt") {
                                Column(Modifier.padding(horizontal = 11.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                    Text(lycorisString(R.string.bookmarks_sign_in_prompt, preferences.language))
                                    Button(model::account, Modifier.fillMaxWidth()) { Text(lycorisString(R.string.action_log_in_short, preferences.language)) }
                                }
                            } else placeItems(
                                PlaceListState(account.favoritePlaces, preferences.language, account.favoritesLoading, account.failure, account.favoritesInitialized),
                                model.container.clients, account, zh, model::detail,
                                { model.retryUnverifiedSession(); model.selectSection(MainSection.BOOKMARKS) },
                                horizontalPadding = 11.dp, referenceLat = refLat, referenceLng = refLng,
                            )
                            MainSection.SETTINGS -> Unit
                        }
                    }
                },
            )
        }
        setting?.let {
            SettingsDialog(
                it, preferences, { setting = null },
                { value -> map.camera = map.snapshotCamera(); model.language(value) },
                model::radius,
                onSearchType = model::searchType,
                onMapSource = { source -> map.camera = map.snapshotCamera(); model.mapSource(source) },
                googleAvailability = model.container.googleMapsAvailability,
            )
        }
        if (needsTencentPrivacy && setting == null) TencentPrivacyDialog(
            preferences.language,
            onAccept = model::acceptTencentPrivacy,
            onUseOsm = { model.mapSource(MapSource.OSM) },
            onOpenPrivacy = {
                runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://lbs.qq.com/userAgreements/agreements/privacy"))) }
                    .onFailure { model.message(context.localizedFor(preferences.language).getString(R.string.error_no_browser)) }
            },
        )
        webFallback?.let { destination ->
            AlertDialog(
                onDismissRequest = { webFallback = null },
                title = { Text(lycorisString(R.string.nav_no_app_title, preferences.language)) },
                text = { Text(lycorisString(R.string.nav_no_app_body, preferences.language)) },
                confirmButton = {
                    TextButton({
                        webFallback = null
                        val openTitle = context.localizedFor(preferences.language).getString(R.string.nav_open_website)
                        if (navigation.openWebFallback(context, destination, openTitle) == ExternalActionResult.Unavailable) {
                            model.message(context.localizedFor(preferences.language).getString(R.string.error_no_browser))
                        }
                    }) { Text(lycorisString(R.string.nav_open_website, preferences.language)) }
                },
                dismissButton = { TextButton({ webFallback = null }) { Text(lycorisString(R.string.action_cancel, preferences.language)) } },
            )
        }
        if (devices.voice.isActive) AlertDialog(
            onDismissRequest = devices.cancelVoice,
            title = { Text(lycorisString(R.string.voice_search, preferences.language)) },
            text = { Text(devices.voice.transcript.ifBlank { lycorisString(R.string.voice_prompt, preferences.language) }) },
            confirmButton = { TextButton(devices.cancelVoice) { Text(lycorisString(R.string.action_cancel, preferences.language)) } },
        )
        val reportPlace = detail.place?.takeIf {
            page == SecondaryPage.DETAIL && reportMarkerId == it.id && it.publiclyVisible && account.user != null
        }
        if (reportPlace != null) {
            val ownerKey = "${account.epoch}:${account.user?.publicId}"
            val openingIdentity = remember(reportPlace.id, account.epoch, account.user?.publicId) {
                model.accounts.identity()
            }
            val activeLockUntil = reportLock?.takeIf { it.first == ownerKey }?.second ?: 0L
            ReportPlaceDialog(
                place = reportPlace,
                accounts = model.accounts,
                expectedIdentity = openingIdentity,
                language = preferences.language,
                lockUntilMs = activeLockUntil,
                onRateLimited = { until -> model.setReportRateLimit(ownerKey, until) },
                onDismiss = model::dismissReport,
                onSubmitted = { noticeText ->
                    model.dismissReport()
                    model.message(noticeText)
                },
                onSessionExpired = { noticeText ->
                    model.dismissReport()
                    model.message(noticeText)
                },
            )
        }
    }
}

private fun LazyListScope.submissionItems(
    submissions: List<Submission>,
    loading: Boolean,
    failure: com.lycoris.maps.core.network.ApiFailure?,
    language: Language,
    onRetry: () -> Unit,
    onOpenMarker: (Long) -> Unit,
) {
    val chinese = language == Language.ZH
    if (loading && submissions.isEmpty()) {
        item(key = "submissions-loading") {
            LinearProgressIndicator(Modifier.fillMaxWidth().padding(horizontal = 30.dp))
        }
    }
    if (failure != null) {
        item(key = "submissions-failure") {
            Column(Modifier.fillMaxWidth().padding(horizontal = 30.dp)) {
                Text(failure.displayMessage(language), style = MaterialTheme.typography.bodyMedium)
                TextButton(onRetry) { Text(lycorisString(R.string.action_retry, chinese)) }
            }
        }
    } else if (!loading && submissions.isEmpty()) {
        item(key = "submissions-empty") {
            Text(
                lycorisString(R.string.submissions_empty, chinese),
                Modifier.padding(horizontal = 30.dp),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
    items(submissions, key = { "submission:${it.stableKey}" }, contentType = { "submission" }) { item ->
        Surface(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 30.dp, vertical = 6.dp).let { base ->
                val markerId = item.markerId?.takeIf { it > 0L }
                if (markerId != null) base.clickable(role = Role.Button) { onOpenMarker(markerId) } else base
            },
            shape = RoundedCornerShape(20.dp),
            color = MaterialTheme.colorScheme.secondaryContainer,
            contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
        ) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                val kindLabel = when (item.kind) {
                    "marker" -> lycorisString(R.string.submission_kind_marker, chinese)
                    "edit" -> lycorisString(R.string.submission_kind_edit, chinese)
                    "image" -> lycorisString(R.string.submission_kind_image, chinese)
                    else -> item.kind
                }
                Text(kindLabel, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(item.markerTitle, style = MaterialTheme.typography.titleMedium)
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                    val (statusLabel, containerColor, contentColor) = when (item.status) {
                        "APPROVED" -> Triple(
                            lycorisString(R.string.status_approved, chinese),
                            MaterialTheme.colorScheme.primaryContainer,
                            MaterialTheme.colorScheme.onPrimaryContainer,
                        )
                        "REJECTED" -> Triple(
                            lycorisString(R.string.status_rejected, chinese),
                            MaterialTheme.colorScheme.errorContainer,
                            MaterialTheme.colorScheme.onErrorContainer,
                        )
                        else -> Triple(
                            lycorisString(R.string.status_pending_review, chinese),
                            MaterialTheme.colorScheme.surfaceContainerHigh,
                            MaterialTheme.colorScheme.onSurface,
                        )
                    }
                    Surface(shape = RoundedCornerShape(12.dp), color = containerColor, contentColor = contentColor) {
                        Text(statusLabel, Modifier.padding(horizontal = 8.dp, vertical = 3.dp), style = MaterialTheme.typography.labelMedium)
                    }
                    formatIsoDate(item.createdAt, chinese)?.let { created ->
                        Text(created, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                if (item.status == "REJECTED" && !item.reviewNote.isNullOrBlank()) {
                    Text(
                        SubmissionReason.localized(item.reviewNote, chinese),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }
        }
    }
}

internal fun filterPlaces(
    places: List<Marker>,
    selectedCategories: Set<PlaceCategory>,
    openNowOnly: Boolean,
    now: Instant,
): List<Marker> {
    if (selectedCategories.isEmpty() && !openNowOnly) return places
    val allowedWire = selectedCategories.map { it.wireValue }.toSet()
    return places.filter { place ->
        if (allowedWire.isNotEmpty() && place.facilityCategories.none { it in allowedWire }) return@filter false
        if (openNowOnly) {
            val status = place.openingStatus(now)
            if (status != OpeningStatus.OPEN && status != OpeningStatus.CLOSING_SOON) return@filter false
        }
        true
    }
}

private fun readTencentApiKey(context: Context): String? = runCatching {
    val info = if (Build.VERSION.SDK_INT >= 33) {
        context.packageManager.getApplicationInfo(
            context.packageName,
            PackageManager.ApplicationInfoFlags.of(PackageManager.GET_META_DATA.toLong()),
        )
    } else {
        @Suppress("DEPRECATION")
        context.packageManager.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
    }
    info.metaData?.getString("TencentMapSDK")?.trim()?.takeIf { it.isNotEmpty() }
}.getOrNull()
