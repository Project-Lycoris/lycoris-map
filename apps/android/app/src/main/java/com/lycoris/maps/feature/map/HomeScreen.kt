package com.lycoris.maps.feature.map

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.MicNone
import androidx.compose.material.icons.rounded.MyLocation
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.lycoris.maps.BuildConfig
import com.lycoris.maps.R
import com.lycoris.maps.core.data.preferences.MapSource
import com.lycoris.maps.core.data.preferences.SearchType
import com.lycoris.maps.core.designsystem.FigmaIcon
import com.lycoris.maps.core.designsystem.LycorisColors
import com.lycoris.maps.core.designsystem.LycorisTextStyles
import com.lycoris.maps.core.designsystem.lycorisString
import com.lycoris.maps.core.map.GoogleMapViewHost
import com.lycoris.maps.core.map.MapBounds
import com.lycoris.maps.core.map.MapCamera
import com.lycoris.maps.core.map.MapStyles
import com.lycoris.maps.core.map.MapViewHost
import com.lycoris.maps.core.map.NativeMapState
import com.lycoris.maps.core.map.TencentMapViewHost
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.model.PlaceCategory
import kotlinx.coroutines.delay

private enum class MapLoad { LOADING, LOADED, FAILED }

enum class MainSection { EXPLORE, BOOKMARKS, SETTINGS }

data class CategoryRow(val key: String, val en: String, val zh: String, val color: Color)
val nearbyCategories = listOf(
    CategoryRow("accessible_toilet", "Accessible Toilets", "无障碍卫生间", LycorisColors.Blue),
    CategoryRow("baby_room", "Nursing Rooms", "母婴室", LycorisColors.Orange),
    CategoryRow("friendly_clinic", "Medical Institutions", "医疗机构", LycorisColors.Green),
)

private val filterCategories = listOf(
    PlaceCategory.ACCESSIBLE_TOILET to R.string.category_toilet_plural,
    PlaceCategory.BABY_ROOM to R.string.category_nursing_plural,
    PlaceCategory.FRIENDLY_CLINIC to R.string.category_medical_plural,
)

/** Figma 53:580/53:724/53:1379; native system bars consume their own insets, with adaptive tablet rail >= 840dp. */
@Composable
fun HomeScreen(
    map: NativeMapState,
    chinese: Boolean,
    section: MainSection,
    onSection: (MainSection) -> Unit,
    query: String,
    onQuery: (String) -> Unit,
    onSearch: () -> Unit,
    onVoice: () -> Unit,
    accountAvatar: @Composable () -> Unit,
    onAccount: () -> Unit,
    onLocate: () -> Unit,
    onNearby: (String?) -> Unit,
    onContribute: () -> Unit,
    onMapSource: () -> Unit,
    onSetting: (String) -> Unit,
    radius: Int,
    mapSourceName: String,
    secondaryTitle: String? = null,
    secondaryKey: String? = null,
    onCloseSecondary: () -> Unit = {},
    onBackSecondary: (() -> Unit)? = null,
    notice: String? = null,
    onDismissNotice: () -> Unit = {},
    onCameraIdle: (MapCamera, MapBounds) -> Unit = { _, _ -> },
    onMapClick: (Double, Double) -> Unit = { _, _ -> },
    onUserGesture: () -> Unit = {},
    onAttribution: () -> Unit = {},
    panelContent: LazyListScope.() -> Unit = {},
    mapLayers: @Composable () -> Unit = {},
    mapSource: MapSource = MapSource.OSM,
    searchType: SearchType = SearchType.ALL,
    selectedCategories: Set<PlaceCategory> = emptySet(),
    openNowOnly: Boolean = false,
    onToggleCategory: (PlaceCategory) -> Unit = {},
    onToggleOpenNow: () -> Unit = {},
    onClearFilters: () -> Unit = {},
    pickingLocation: Boolean = false,
    onConfirmCenter: () -> Unit = {},
    onCancelPicking: () -> Unit = {},
) {
    var reload by remember { mutableIntStateOf(0) }
    val rasterStyle = remember(mapSource, chinese) {
        if (mapSource == MapSource.TIANDITU) MapStyles.tianditu(BuildConfig.TIANDITU_MAPS_API_KEY, chinese = chinese) else MapStyles.osm
    }
    var mapLoad by remember(mapSource, reload) { mutableStateOf(MapLoad.LOADING) }
    var dismissMapFailure by remember(mapSource, reload) { mutableStateOf(false) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(mapSource, reload, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            delay(20_000)
            if (mapLoad == MapLoad.LOADING) mapLoad = MapLoad.FAILED
        }
    }
    var stop by rememberSaveable { mutableStateOf(PanelStop.MIDDLE) }
    var visibleHeight by remember { mutableFloatStateOf(0f) }
    var middleMeasured by remember { mutableFloatStateOf(0f) }
    var measuredNavHeight by remember { mutableFloatStateOf(0f) }
    var measuredSearchHeight by remember { mutableFloatStateOf(0f) }
    val density = LocalDensity.current
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val imeVisible = WindowInsets.ime.getBottom(density) > 0
    val secondary = secondaryTitle != null
    val pageKey = secondaryKey ?: secondaryTitle ?: section.name
    var stopPageKey by rememberSaveable { mutableStateOf(pageKey) }
    LaunchedEffect(pageKey) {
        if (stopPageKey != pageKey) {
            // Account forms open at full height so their primary action is not below the fold.
            stop = if (pageKey.startsWith("account:")) PanelStop.EXPANDED else PanelStop.MIDDLE
            stopPageKey = pageKey
        }
    }
    BackHandler(enabled = imeVisible || secondary || stop == PanelStop.EXPANDED) {
        if (imeVisible) {
            keyboard?.hide()
            focus.clearFocus()
        } else {
            focus.clearFocus()
            if (secondary) (onBackSecondary ?: onCloseSecondary)() else stop = PanelStop.MIDDLE
        }
    }
    BoxWithConstraints(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
        val isExpandedWidth = maxWidth >= 840.dp
        val viewportHeight = maxHeight
        val tabletDocked = isExpandedWidth && !pickingLocation
        val topInset = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
        val navInset = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
        val keyboardInset = WindowInsets.ime.asPaddingValues().calculateBottomPadding()
        val navHeight = if (measuredNavHeight > 0f) with(density) { measuredNavHeight.toDp() } else 64.dp
        val searchHeight = if (measuredSearchHeight > 0f) with(density) { measuredSearchHeight.toDp() } else 60.dp
        val bottom = if (isExpandedWidth) maxOf(keyboardInset, navInset) else if (keyboardInset > navInset) keyboardInset else navInset + navHeight
        val maxPanel = with(density) { (maxHeight - bottom - topInset - 4.dp).coerceAtLeast(52.dp).toPx() }
        val middle = if (!secondary && section != MainSection.BOOKMARKS && middleMeasured > 0) middleMeasured else with(density) { 284.dp.toPx() }
        val activeVisibleHeight = if (isExpandedWidth || pickingLocation) 0f else visibleHeight
        val visibleDp = with(density) { activeVisibleHeight.toDp() }
        val showMapFailure = notice == null && mapLoad == MapLoad.FAILED && !dismissMapFailure

        val mapCanvas: @Composable BoxScope.(Dp) -> Unit = { availableCanvasWidth ->
            // On picking mode, keep Google/Tencent padding symmetric (0/0) so cameraPosition.target
            // matches Alignment.Center where the crosshair reticle is drawn.
            val mapTopPadPx = when {
                pickingLocation -> 0
                tabletDocked -> with(density) { (topInset + 56.dp).roundToPx() }
                else -> with(density) { (topInset + searchHeight + 52.dp).roundToPx() }
            }
            val mapBottomPadPx = when {
                pickingLocation -> 0
                tabletDocked -> with(density) { bottom.roundToPx() }
                else -> with(density) { bottom.roundToPx() } + activeVisibleHeight.toInt()
            }
            key(mapSource, reload) {
                if (mapSource == MapSource.GOOGLE) {
                    GoogleMapViewHost(
                        Modifier.fillMaxSize(), state = map,
                        onCameraIdle = onCameraIdle, onMapClick = onMapClick, onUserGesture = onUserGesture,
                        topPaddingPx = mapTopPadPx,
                        bottomPaddingPx = mapBottomPadPx,
                        onTilesLoaded = { mapLoad = MapLoad.LOADED }, onUnavailable = { mapLoad = MapLoad.FAILED },
                    )
                } else if (mapSource == MapSource.TENCENT) {
                    TencentMapViewHost(
                        Modifier.fillMaxSize(), state = map,
                        onCameraIdle = onCameraIdle, onMapClick = onMapClick, onUserGesture = onUserGesture,
                        topPaddingPx = mapTopPadPx,
                        bottomPaddingPx = mapBottomPadPx,
                        onTilesLoaded = { mapLoad = MapLoad.LOADED }, onUnavailable = { mapLoad = MapLoad.FAILED },
                    )
                } else {
                    MapViewHost(
                        Modifier.fillMaxSize(), state = map, styleJson = rasterStyle,
                        rasterSourceIds = if (mapSource == MapSource.TIANDITU) MapStyles.tiandituSources else MapStyles.osmSources,
                        onCameraIdle = onCameraIdle, onMapClick = onMapClick, onUserGesture = onUserGesture,
                        onTilesLoaded = { mapLoad = MapLoad.LOADED }, onUnavailable = { mapLoad = MapLoad.FAILED },
                    )
                }
                mapLayers()
            }

            // Keep white status-bar icons legible over light map tiles when the system is in dark mode.
            if (MaterialTheme.colorScheme.surface.luminance() < 0.5f) {
                Box(
                    Modifier.align(Alignment.TopCenter).fillMaxWidth().height(topInset + 24.dp)
                        .background(Brush.verticalGradient(listOf(Color.Black.copy(alpha = 0.55f), Color.Transparent))),
                )
            }

            // Stack top search / filters / notices in one Column so they never overlap at large font scales.
            Column(
                Modifier.align(Alignment.TopStart).fillMaxWidth().padding(
                    top = if (pickingLocation) topInset + 12.dp else topInset + 4.dp,
                    start = 8.dp,
                    end = 8.dp,
                ),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (!tabletDocked && !pickingLocation) {
                    SearchBar(
                        query, onQuery, { focus.clearFocus(); stop = PanelStop.EXPANDED; onSearch() },
                        onVoice, accountAvatar, onAccount, chinese,
                        Modifier.onSizeChanged { measuredSearchHeight = it.height.toFloat() },
                    )
                }
                if (!pickingLocation && (tabletDocked || !secondary)) {
                    MapFilterBar(
                        chinese = chinese,
                        selectedCategories = selectedCategories,
                        openNowOnly = openNowOnly,
                        onToggleCategory = onToggleCategory,
                        onToggleOpenNow = onToggleOpenNow,
                        onClearFilters = onClearFilters,
                        modifier = Modifier.fillMaxWidth().padding(end = 68.dp),
                    )
                }
                if (notice != null || showMapFailure) {
                    Surface(
                        Modifier.fillMaxWidth().padding(
                            start = 4.dp,
                            end = if (pickingLocation) 4.dp else 64.dp,
                        ),
                        shape = RoundedCornerShape(20.dp),
                        color = MaterialTheme.colorScheme.surfaceContainerHigh,
                        tonalElevation = 3.dp,
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f).padding(start = 16.dp, top = 12.dp, bottom = 12.dp)) {
                                Text(notice ?: lycorisString(R.string.map_unavailable_notice, chinese), style = MaterialTheme.typography.bodyMedium)
                                if (showMapFailure) Row {
                                    TextButton({ map.camera = map.snapshotCamera(); reload++ }) { Text(lycorisString(R.string.action_retry, chinese)) }
                                    TextButton(onMapSource) { Text(lycorisString(R.string.action_change_map, chinese)) }
                                }
                            }
                            IconButton({ if (showMapFailure) dismissMapFailure = true else onDismissNotice() }) {
                                Icon(Icons.Rounded.Close, lycorisString(R.string.action_dismiss_message, chinese))
                            }
                        }
                    }
                }
            }

            if (!pickingLocation) {
                Column(
                    Modifier.align(Alignment.TopEnd).padding(
                        top = if (tabletDocked) topInset + 12.dp else topInset + searchHeight + 16.dp,
                        end = 13.dp,
                    ),
                    verticalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    MapTool("layers", lycorisString(R.string.tool_map_source, chinese), onMapSource, tintMonochrome = true)
                    MapTool("nearby", lycorisString(R.string.tool_nearby, chinese), { onNearby(null) })
                    MapTool(
                        "contribute",
                        lycorisString(R.string.tool_contribute, chinese),
                        onContribute,
                        small = true,
                        iconTint = MaterialTheme.colorScheme.primary,
                    )
                }
            }

            if (pickingLocation || tabletDocked || stop != PanelStop.EXPANDED) {
                MapTool(
                    "locate", lycorisString(R.string.tool_locate, chinese), onLocate,
                    Modifier.align(Alignment.BottomEnd).padding(
                        end = 8.dp,
                        bottom = if (pickingLocation) bottom + 96.dp else bottom + visibleDp + 20.dp,
                    ),
                    large = true,
                    tintMonochrome = true,
                )
            }

            if (mapSource in setOf(MapSource.OSM, MapSource.TIANDITU) && viewportHeight - bottom - visibleDp > topInset + 70.dp) {
                Box(
                    Modifier.align(Alignment.BottomStart)
                        .padding(start = 8.dp, bottom = if (pickingLocation) bottom + 88.dp else bottom + visibleDp)
                        .widthIn(max = (availableCanvasWidth - 82.dp).coerceAtLeast(1.dp))
                        .heightIn(min = 48.dp)
                        .clickable(role = Role.Button, onClick = onAttribution),
                    contentAlignment = Alignment.BottomStart,
                ) {
                    Text(
                        if (mapSource == MapSource.TIANDITU) lycorisString(R.string.map_attribution_tianditu, chinese)
                        else lycorisString(R.string.map_attribution, chinese),
                        Modifier.background(MaterialTheme.colorScheme.surface.copy(alpha = 0.88f)).padding(horizontal = 4.dp, vertical = 2.dp),
                        style = LycorisTextStyles.Attribution,
                        color = MaterialTheme.colorScheme.primary,
                    )
                }
            }

            if (pickingLocation) {
                val reticleDesc = lycorisString(R.string.picking_center_reticle, chinese)
                Box(
                    Modifier.align(Alignment.Center).size(44.dp).semantics { contentDescription = reticleDesc },
                    contentAlignment = Alignment.Center,
                ) {
                    Surface(shape = CircleShape, color = MaterialTheme.colorScheme.surface.copy(alpha = 0.85f), shadowElevation = 3.dp) {
                        Icon(
                            Icons.Rounded.MyLocation,
                            contentDescription = null,
                            modifier = Modifier.padding(8.dp).size(24.dp),
                            tint = MaterialTheme.colorScheme.primary,
                        )
                    }
                }
                Surface(
                    Modifier.align(Alignment.BottomCenter)
                        .padding(horizontal = 16.dp, vertical = 16.dp)
                        .padding(bottom = bottom),
                    shape = RoundedCornerShape(24.dp),
                    color = MaterialTheme.colorScheme.surface,
                    shadowElevation = 4.dp,
                ) {
                    Row(
                        Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        OutlinedButton(onClick = onCancelPicking, shape = RoundedCornerShape(20.dp)) {
                            Text(lycorisString(R.string.action_cancel, chinese))
                        }
                        Button(onClick = onConfirmCenter, shape = RoundedCornerShape(20.dp)) {
                            Text(lycorisString(R.string.picking_use_center, chinese))
                        }
                    }
                }
            }
        }

        if (isExpandedWidth) {
            Row(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface)) {
                if (tabletDocked) {
                    NavigationRail(
                        modifier = Modifier.fillMaxHeight().padding(top = topInset + 8.dp, bottom = bottom + 8.dp),
                        containerColor = MaterialTheme.colorScheme.surface,
                    ) {
                        Spacer(Modifier.height(8.dp))
                        MainSection.entries.forEach { item ->
                            val label = sectionLabel(item, chinese)
                            val icon = sectionIcon(item)
                            NavigationRailItem(
                                selected = section == item,
                                onClick = { focus.clearFocus(); onSection(item) },
                                icon = {
                                    FigmaIcon(
                                        icon,
                                        Modifier.size(24.dp),
                                        tint = if (section == item) MaterialTheme.colorScheme.onSecondaryContainer else MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                },
                                label = { Text(label) },
                            )
                        }
                    }
                    Surface(
                        Modifier.width(368.dp).fillMaxHeight()
                            .padding(top = topInset + 8.dp, bottom = bottom + 8.dp, end = 8.dp),
                        shape = RoundedCornerShape(26.dp),
                        color = MaterialTheme.colorScheme.surface,
                        tonalElevation = 1.dp,
                        shadowElevation = 2.dp,
                    ) {
                        Column(Modifier.fillMaxSize()) {
                            SearchBar(
                                query, onQuery, { focus.clearFocus(); onSearch() },
                                onVoice, accountAvatar, onAccount, chinese,
                                Modifier.padding(12.dp),
                            )
                            LazyColumn(Modifier.fillMaxWidth().weight(1f).testTag("panel-list")) {
                                panelHeaderItem(
                                    secondary = secondary,
                                    secondaryKey = secondaryKey,
                                    secondaryTitle = secondaryTitle,
                                    onCloseSecondary = onCloseSecondary,
                                    chinese = chinese,
                                    section = section,
                                    onNearby = onNearby,
                                    radius = radius,
                                    mapSourceName = mapSourceName,
                                    searchType = searchType,
                                    onSetting = onSetting,
                                    onMeasureMiddle = null,
                                )
                                panelContent()
                                item(key = "panel-footer", contentType = "spacing") { Spacer(Modifier.height(22.dp)) }
                            }
                        }
                    }
                }
                // Keeping the map in this single Row slot on expanded screens ensures toggling
                // pickingLocation resizes the map in place without destroying or recreating it.
                BoxWithConstraints(Modifier.weight(1f).fillMaxHeight()) {
                    mapCanvas(maxWidth)
                }
            }
        } else {
            Box(Modifier.fillMaxSize()) {
                mapCanvas(this@BoxWithConstraints.maxWidth)
                if (!pickingLocation) {
                    Box(Modifier.fillMaxSize().padding(bottom = bottom).clipToBounds(), contentAlignment = Alignment.BottomCenter) {
                        MapPanel(
                            maxPanel, middle.coerceAtMost(maxPanel), stop, pageKey,
                            onStop = { value ->
                                if (secondary && value == PanelStop.COLLAPSED) { onCloseSecondary(); stop = PanelStop.MIDDLE }
                                else stop = value
                            },
                            onVisibleHeight = { visibleHeight = it },
                        ) {
                            panelHeaderItem(
                                secondary = secondary,
                                secondaryKey = secondaryKey,
                                secondaryTitle = secondaryTitle,
                                onCloseSecondary = onCloseSecondary,
                                chinese = chinese,
                                section = section,
                                onNearby = onNearby,
                                radius = radius,
                                mapSourceName = mapSourceName,
                                searchType = searchType,
                                onSetting = onSetting,
                                onMeasureMiddle = { if (section != MainSection.BOOKMARKS) middleMeasured = it + with(density) { PanelGrabberHeight.toPx() } },
                            )
                            panelContent()
                            item(key = "panel-footer", contentType = "spacing") { Spacer(Modifier.height(22.dp)) }
                        }
                    }
                    if (keyboardInset <= navInset) {
                        Column(Modifier.align(Alignment.BottomCenter).fillMaxWidth().background(MaterialTheme.colorScheme.surface).padding(bottom = navInset)) {
                            Row(Modifier.fillMaxWidth().heightIn(min = 64.dp).onSizeChanged { measuredNavHeight = it.height.toFloat() }, verticalAlignment = Alignment.CenterVertically) {
                                MainSection.entries.forEach { item ->
                                    val label = sectionLabel(item, chinese)
                                    val icon = sectionIcon(item)
                                    Column(
                                        Modifier.weight(1f).selectable(section == item, role = Role.Tab, onClick = { focus.clearFocus(); onSection(item); stop = PanelStop.MIDDLE })
                                            .padding(vertical = 6.dp),
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        Box(
                                            Modifier.size(56.dp, 32.dp).background(
                                                if (section == item) MaterialTheme.colorScheme.secondaryContainer else Color.Transparent,
                                                RoundedCornerShape(16.dp),
                                            ),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            FigmaIcon(
                                                icon,
                                                Modifier.size(28.dp),
                                                tint = if (section == item) MaterialTheme.colorScheme.onSecondaryContainer else MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                        }
                                        Text(
                                            label,
                                            style = MaterialTheme.typography.labelMedium,
                                            color = if (section == item) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private fun LazyListScope.panelHeaderItem(
    secondary: Boolean,
    secondaryKey: String?,
    secondaryTitle: String?,
    onCloseSecondary: () -> Unit,
    chinese: Boolean,
    section: MainSection,
    onNearby: (String?) -> Unit,
    radius: Int,
    mapSourceName: String,
    searchType: SearchType,
    onSetting: (String) -> Unit,
    onMeasureMiddle: ((Float) -> Unit)?,
) {
    item(key = "panel-header", contentType = "header") {
        if (secondary) {
            val detail = secondaryKey?.startsWith("detail:") == true
            PanelTitle(
                secondaryTitle.orEmpty(), onCloseSecondary, chinese, startPadding = 30.dp,
                topPadding = if (detail) 11.dp else 12.dp, bottomPadding = if (detail) 11.dp else 8.dp,
            )
        } else {
            val modifier = if (onMeasureMiddle != null) Modifier.fillMaxWidth().onSizeChangedCompat(onMeasureMiddle) else Modifier.fillMaxWidth()
            Column(modifier) {
                PanelTitle(
                    when (section) {
                        MainSection.EXPLORE -> lycorisString(R.string.title_find_nearby, chinese)
                        MainSection.BOOKMARKS -> lycorisString(R.string.section_bookmarks, chinese)
                        MainSection.SETTINGS -> lycorisString(R.string.section_settings, chinese)
                    },
                    chinese = chinese, startPadding = 11.dp, endPadding = 11.dp, bottomPadding = 11.dp,
                )
                when (section) {
                    MainSection.EXPLORE -> NearbyCategories(chinese, onNearby, horizontalPadding = 11.dp)
                    MainSection.SETTINGS -> SettingsRows(chinese, radius, mapSourceName, searchType, onSetting)
                    MainSection.BOOKMARKS -> Unit
                }
                if (section != MainSection.BOOKMARKS) Spacer(Modifier.height(18.dp))
            }
        }
    }
}

@Composable
private fun MapFilterBar(
    chinese: Boolean,
    selectedCategories: Set<PlaceCategory>,
    openNowOnly: Boolean,
    onToggleCategory: (PlaceCategory) -> Unit,
    onToggleOpenNow: () -> Unit,
    onClearFilters: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier.testTag("map-filter-bar").horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        filterCategories.forEach { (category, labelRes) ->
            val selected = category in selectedCategories
            FilterChip(
                selected = selected,
                onClick = { onToggleCategory(category) },
                label = { Text(lycorisString(labelRes, chinese), style = MaterialTheme.typography.labelLarge) },
                shape = RoundedCornerShape(20.dp),
                colors = FilterChipDefaults.filterChipColors(
                    containerColor = MaterialTheme.colorScheme.surface.copy(alpha = 0.94f),
                    labelColor = MaterialTheme.colorScheme.onSurface,
                    selectedContainerColor = MaterialTheme.colorScheme.primary,
                    selectedLabelColor = MaterialTheme.colorScheme.onPrimary,
                ),
            )
        }
        FilterChip(
            selected = openNowOnly,
            onClick = onToggleOpenNow,
            leadingIcon = { Icon(Icons.Rounded.Schedule, null, Modifier.size(16.dp)) },
            label = { Text(lycorisString(R.string.filter_open_now, chinese), style = MaterialTheme.typography.labelLarge) },
            shape = RoundedCornerShape(20.dp),
            colors = FilterChipDefaults.filterChipColors(
                containerColor = MaterialTheme.colorScheme.surface.copy(alpha = 0.94f),
                labelColor = MaterialTheme.colorScheme.onSurface,
                selectedContainerColor = MaterialTheme.colorScheme.primary,
                selectedLabelColor = MaterialTheme.colorScheme.onPrimary,
                selectedLeadingIconColor = MaterialTheme.colorScheme.onPrimary,
            ),
        )
        if (selectedCategories.isNotEmpty() || openNowOnly) {
            AssistChip(
                onClick = onClearFilters,
                leadingIcon = { Icon(Icons.Rounded.Close, null, Modifier.size(16.dp)) },
                label = { Text(lycorisString(R.string.action_clear, chinese)) },
                shape = RoundedCornerShape(20.dp),
                colors = AssistChipDefaults.assistChipColors(
                    containerColor = MaterialTheme.colorScheme.surface.copy(alpha = 0.94f),
                ),
            )
        }
    }
}

@Composable
private fun sectionLabel(item: MainSection, chinese: Boolean): String = when (item) {
    MainSection.EXPLORE -> lycorisString(R.string.section_explore, chinese)
    MainSection.BOOKMARKS -> lycorisString(R.string.section_bookmarks, chinese)
    MainSection.SETTINGS -> lycorisString(R.string.section_settings, chinese)
}

private fun sectionIcon(item: MainSection): String = when (item) {
    MainSection.EXPLORE -> "explore"
    MainSection.BOOKMARKS -> "bookmark"
    MainSection.SETTINGS -> "settings"
}

private fun Modifier.onSizeChangedCompat(onHeight: (Float) -> Unit): Modifier = this.then(
    Modifier.onSizeChanged { onHeight(it.height.toFloat()) },
)

@Composable
internal fun SearchBar(
    query: String,
    onQuery: (String) -> Unit,
    onSearch: () -> Unit,
    onVoice: () -> Unit,
    accountAvatar: @Composable () -> Unit,
    onAccount: () -> Unit,
    chinese: Boolean,
    modifier: Modifier,
) {
    val accountDesc = lycorisString(R.string.title_account, chinese)
    Surface(modifier.fillMaxWidth(), shape = RoundedCornerShape(22.dp), color = MaterialTheme.colorScheme.surfaceContainerHigh, shadowElevation = 2.dp) {
        Row(Modifier.heightIn(min = 60.dp).padding(start = 12.dp, end = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            FigmaIcon("search", Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Spacer(Modifier.width(8.dp))
            BasicTextField(
                query, onQuery, Modifier.weight(1f).padding(vertical = 12.dp),
                textStyle = LycorisTextStyles.Search.copy(color = MaterialTheme.colorScheme.onSurface),
                cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { onSearch() }),
                decorationBox = { field ->
                    Box {
                        if (query.isEmpty()) Text(
                            lycorisString(R.string.search_placeholder, chinese),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            style = LycorisTextStyles.Search,
                        )
                        field()
                    }
                },
            )
            IconButton(onVoice, Modifier.size(48.dp)) {
                Icon(Icons.Rounded.MicNone, lycorisString(R.string.voice_search, chinese), Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Box(
                Modifier.size(48.dp).clip(CircleShape).clickable(role = Role.Button, onClick = onAccount)
                    .semantics { contentDescription = accountDesc },
                contentAlignment = Alignment.Center,
            ) {
                accountAvatar()
            }
        }
    }
}

@Composable
private fun MapTool(
    icon: String,
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    small: Boolean = false,
    large: Boolean = false,
    tintMonochrome: Boolean = false,
    iconTint: Color? = null,
) {
    val visual = if (large) 58.dp else if (small) 36.dp else 40.dp
    Box(
        modifier.size(if (large) 58.dp else 48.dp).clip(CircleShape).clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Surface(Modifier.size(visual), shape = CircleShape, color = MaterialTheme.colorScheme.surfaceContainerHigh, shadowElevation = 2.dp) {
            Box(contentAlignment = Alignment.Center) {
                FigmaIcon(
                    icon,
                    Modifier.size(if (large) 26.dp else if (small) 20.dp else 24.dp),
                    tint = iconTint ?: if (tintMonochrome) MaterialTheme.colorScheme.onSurface else null,
                )
            }
        }
    }
}

@Composable
fun PanelTitle(
    title: String,
    onClose: (() -> Unit)? = null,
    chinese: Boolean = false,
    startPadding: Dp = 41.dp,
    topPadding: Dp = 0.dp,
    bottomPadding: Dp = 0.dp,
    endPadding: Dp = 24.dp,
) {
    Row(
        Modifier.fillMaxWidth().padding(start = startPadding, top = topPadding, end = endPadding, bottom = bottomPadding)
            .heightIn(min = if (onClose != null) 40.dp else 0.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(title, Modifier.weight(1f).semantics { heading() }, style = LycorisTextStyles.PanelTitle, color = MaterialTheme.colorScheme.onSurface)
        if (onClose != null) IconButton(onClose) {
            Icon(Icons.Rounded.Close, lycorisString(R.string.action_close, chinese), tint = MaterialTheme.colorScheme.onSurface)
        }
    }
}

@Composable
fun NearbyCategories(chinese: Boolean, onClick: (String) -> Unit, horizontalPadding: Dp = 30.dp) {
    Column(Modifier.padding(horizontal = horizontalPadding), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        nearbyCategories.forEachIndexed { index, category ->
            val labelRes = when (category.key) {
                "accessible_toilet" -> R.string.category_toilet_plural
                "baby_room" -> R.string.category_nursing_plural
                else -> R.string.category_medical_plural
            }
            Row(
                Modifier.fillMaxWidth().heightIn(min = 66.dp).clip(groupShape(index, 3))
                    .background(MaterialTheme.colorScheme.secondaryContainer)
                    .clickable(role = Role.Button, onClick = { onClick(category.key) })
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(
                    Modifier.size(30.dp).background(
                        if (index == 0) Brush.verticalGradient(listOf(Color(0xFF38AEFF), category.color))
                        else Brush.verticalGradient(listOf(category.color, category.color)),
                        CircleShape,
                    ),
                    contentAlignment = Alignment.Center,
                ) {
                    FigmaIcon(category.key, Modifier.size(24.dp))
                }
                Text(lycorisString(labelRes, chinese), style = LycorisTextStyles.PlaceTitle, color = MaterialTheme.colorScheme.onSecondaryContainer)
            }
        }
    }
}

@Composable
private fun SettingsRows(chinese: Boolean, radius: Int, mapSourceName: String, searchType: SearchType, onSetting: (String) -> Unit) {
    val rows = listOf(
        Triple("language", lycorisString(R.string.setting_language, chinese), if (chinese) "简体中文" else "English"),
        Triple("searchType", lycorisString(R.string.setting_search_type, chinese), searchType.title(if (chinese) Language.ZH else Language.EN)),
        Triple("range", lycorisString(R.string.setting_range, chinese), if (radius % 1000 == 0) "${radius / 1000}km" else "${radius}m"),
        Triple("source", lycorisString(R.string.setting_map_source, chinese), mapSourceName),
        Triple("about", lycorisString(R.string.setting_about, chinese), ""),
    )
    Column(Modifier.padding(horizontal = 11.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        rows.forEachIndexed { index, (key, label, value) ->
            Row(
                Modifier.fillMaxWidth().heightIn(min = 66.dp).clip(groupShape(index, rows.size))
                    .background(MaterialTheme.colorScheme.secondaryContainer)
                    .clickable(role = Role.Button, onClick = { onSetting(key) })
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(label, Modifier.weight(1f), style = LycorisTextStyles.SettingsRow, color = MaterialTheme.colorScheme.onSecondaryContainer)
                if (value.isNotEmpty()) Text(
                    value, Modifier.weight(1f).padding(start = 8.dp),
                    style = LycorisTextStyles.SettingsRow, textAlign = TextAlign.End,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Icon(Icons.AutoMirrored.Rounded.KeyboardArrowRight, null, Modifier.padding(start = 4.dp).size(20.dp), tint = MaterialTheme.colorScheme.primary)
            }
        }
    }
}

fun groupShape(index: Int, count: Int) = RoundedCornerShape(
    topStart = if (index == 0) 24.dp else 4.dp,
    topEnd = if (index == 0) 24.dp else 4.dp,
    bottomStart = if (index == count - 1) 24.dp else 4.dp,
    bottomEnd = if (index == count - 1) 24.dp else 4.dp,
)
