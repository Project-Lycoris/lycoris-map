package com.lycoris.maps.feature.places

import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Bookmark
import androidx.compose.material.icons.rounded.BookmarkBorder
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Directions
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.Flag
import androidx.compose.material.icons.rounded.Share
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import coil3.ImageLoader
import coil3.compose.SubcomposeAsyncImage
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import coil3.request.CachePolicy
import coil3.request.ImageRequest
import coil3.request.crossfade
import com.lycoris.maps.R
import com.lycoris.maps.core.data.AccountState
import com.lycoris.maps.core.data.PlaceListState
import com.lycoris.maps.core.designsystem.LycorisTextStyles
import com.lycoris.maps.core.designsystem.lycorisString
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.model.Marker
import com.lycoris.maps.core.network.ApiClients
import com.lycoris.maps.core.network.ImageVariant
import com.lycoris.maps.feature.map.displayMessage
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale
import kotlinx.coroutines.delay
import kotlin.math.*

fun LazyListScope.placeItems(
    state: PlaceListState,
    clients: ApiClients,
    account: AccountState,
    chinese: Boolean,
    onPlace: (Long) -> Unit,
    onRetry: () -> Unit,
    horizontalPadding: Dp = 30.dp,
    referenceLat: Double? = null,
    referenceLng: Double? = null,
) {
    if (state.loading) item(key = "places-loading", contentType = "status") {
        LinearProgressIndicator(Modifier.fillMaxWidth().padding(horizontal = horizontalPadding))
    }
    if (state.failure != null) item(key = "places-failure", contentType = "status") {
        Column(Modifier.fillMaxWidth().padding(horizontal = horizontalPadding)) {
            Text(state.failure.displayMessage(if (chinese) Language.ZH else Language.EN), style = MaterialTheme.typography.bodyMedium)
            TextButton(onRetry) { Text(lycorisString(R.string.action_retry, chinese)) }
        }
    }
    if (state.loaded && state.places.isEmpty() && !state.loading && state.failure == null) item(key = "places-empty", contentType = "status") {
        Text(
            lycorisString(R.string.places_empty, chinese),
            Modifier.padding(horizontal = horizontalPadding),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
    itemsIndexed(state.places, key = { _, place -> "place:${place.id}" }, contentType = { _, _ -> "place" }) { index, place ->
        PlaceRow(place, clients, account, chinese, onPlace, index < state.places.lastIndex, horizontalPadding, referenceLat, referenceLng)
    }
}

@Composable
private fun PlaceRow(
    place: Marker,
    clients: ApiClients,
    account: AccountState,
    chinese: Boolean,
    onPlace: (Long) -> Unit,
    hasFollowingRow: Boolean,
    horizontalPadding: Dp,
    referenceLat: Double? = null,
    referenceLng: Double? = null,
) {
    Box(Modifier.fillMaxWidth().padding(horizontal = horizontalPadding).padding(bottom = if (hasFollowingRow) 16.dp else 0.dp)) {
        Surface(
            Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = { onPlace(place.id) }),
            shape = RoundedCornerShape(24.dp),
            color = MaterialTheme.colorScheme.secondaryContainer,
            contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
        ) {
            Column {
                if (!place.markImage.isNullOrBlank()) {
                    PlacePhoto(
                        place, clients, account,
                        Modifier.fillMaxWidth().aspectRatio(16f / 9).clip(RoundedCornerShape(16.dp)),
                        detail = false, chinese = chinese,
                    )
                }
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(place.title, style = LycorisTextStyles.PlaceTitle, color = MaterialTheme.colorScheme.onSurface)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            categoryName(place.category, chinese),
                            Modifier.weight(1f),
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        if (referenceLat != null && referenceLng != null) {
                            Text(
                                distanceLabel(referenceLat, referenceLng, place.lat, place.lng),
                                style = LycorisTextStyles.PlaceDistance,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    PlaceVenueTag(place, chinese)
                    PlaceHours(place, chinese)
                    place.description?.takeIf { it.isNotBlank() }?.let {
                        Text(
                            it,
                            style = LycorisTextStyles.PlaceSummary,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

@Composable
fun PlaceDetailContent(
    place: Marker,
    clients: ApiClients,
    account: AccountState,
    chinese: Boolean,
    referenceLat: Double?,
    referenceLng: Double?,
    onFavorite: () -> Unit,
    onNavigate: () -> Unit,
    onShare: () -> Unit,
    onEdit: () -> Unit,
    onReport: (() -> Unit)? = null,
    canDelete: Boolean = false,
    deleteBusy: Boolean = false,
    onDelete: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    var copiedCoordinates by remember(place.id) { mutableStateOf(false) }
    var confirmDelete by remember(place.id) { mutableStateOf(false) }
    var lightboxPlace by remember(place.id) { mutableStateOf<Marker?>(null) }

    LaunchedEffect(copiedCoordinates) {
        if (copiedCoordinates) {
            delay(2000)
            copiedCoordinates = false
        }
    }

    Column(Modifier.fillMaxWidth().padding(horizontal = 30.dp), verticalArrangement = Arrangement.spacedBy(11.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(11.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(categoryName(place.category, chinese), Modifier.weight(1f), color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (referenceLat != null && referenceLng != null) {
                Text(
                    distanceLabel(referenceLat, referenceLng, place.lat, place.lng),
                    style = LycorisTextStyles.PlaceDistance,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        PlaceMetadataRow(place, chinese)
        if (!place.openingHoursNote.isNullOrBlank()) Text(place.openingHoursNote, style = MaterialTheme.typography.bodyMedium)
        var selectedPhoto by remember(place.id) { mutableIntStateOf(0) }
        val album = place.photos.map { it.url }.ifEmpty { listOfNotNull(place.markImage) }
        val shown = if (album.isEmpty()) place else place.copy(markImage = album[selectedPhoto.coerceIn(album.indices)])
        if (!shown.markImage.isNullOrBlank()) {
            PlacePhoto(
                shown, clients, account,
                Modifier.fillMaxWidth().aspectRatio(16f / 9).clip(RoundedCornerShape(16.dp))
                    .clickable(role = Role.Button, onClickLabel = lycorisString(R.string.photo_tap_hint, chinese)) {
                        lightboxPlace = shown
                    },
                detail = true, chinese = chinese,
            )
        }
        if (album.size > 1) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            TextButton({ selectedPhoto-- }, enabled = selectedPhoto > 0) { Text(lycorisString(R.string.photo_previous, chinese)) }
            Text("${selectedPhoto + 1} / ${album.size}")
            TextButton({ selectedPhoto++ }, enabled = selectedPhoto < album.lastIndex) { Text(lycorisString(R.string.photo_next, chinese)) }
        }
        place.description?.takeIf(String::isNotBlank)?.let { Text(it, style = LycorisTextStyles.PlaceDescription) }
        formatIsoDate(place.updatedAt, chinese)?.let { updated ->
            Text(
                lycorisString(R.string.updated_at_label, chinese, updated),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Row(
            Modifier.heightIn(min = 48.dp).clip(RoundedCornerShape(12.dp)).clickable(role = Role.Button) {
                val coords = String.format(Locale.ROOT, "%.6f, %.6f", place.lat, place.lng)
                context.getSystemService(ClipboardManager::class.java)
                    ?.setPrimaryClip(ClipData.newPlainText("coordinates", coords))
                copiedCoordinates = true
            }.padding(vertical = 8.dp, horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                if (copiedCoordinates) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                contentDescription = lycorisString(R.string.copy_coordinates, chinese),
                modifier = Modifier.size(16.dp),
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                if (copiedCoordinates) lycorisString(R.string.coordinates_copied, chinese)
                else String.format(Locale.ROOT, "%.5f, %.5f", place.lat, place.lng),
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        if (place.reviewStatus != "APPROVED") {
            val (statusLabel, statusColor) = when (place.reviewStatus) {
                "REJECTED" -> lycorisString(R.string.status_rejected, chinese) to MaterialTheme.colorScheme.error
                "PENDING" -> lycorisString(R.string.status_pending_review, chinese) to MaterialTheme.colorScheme.primary
                else -> lycorisString(R.string.status_unknown_review, chinese) to MaterialTheme.colorScheme.onSurfaceVariant
            }
            Text(statusLabel, color = statusColor, style = MaterialTheme.typography.labelLarge)
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
            IconButton(onShare) { Icon(Icons.Rounded.Share, lycorisString(R.string.action_share_place, chinese), tint = MaterialTheme.colorScheme.onSurface) }
            IconButton(onEdit) { Icon(Icons.Rounded.Edit, lycorisString(R.string.action_edit_place, chinese), tint = MaterialTheme.colorScheme.primary) }
            Spacer(Modifier.weight(1f))
            FilledTonalButton(onNavigate) {
                Text(lycorisString(R.string.action_navigate, chinese))
                Spacer(Modifier.width(8.dp))
                Icon(Icons.Rounded.Directions, null, Modifier.size(20.dp))
            }
            IconButton(onFavorite, enabled = place.id !in account.pendingFavoriteIds && (account.user == null || account.favoritesInitialized)) {
                Icon(
                    if (place.id in account.favoriteIds) Icons.Rounded.Bookmark else Icons.Rounded.BookmarkBorder,
                    if (place.id in account.favoriteIds) lycorisString(R.string.action_remove_bookmark, chinese)
                    else lycorisString(R.string.action_bookmark_place, chinese),
                    tint = MaterialTheme.colorScheme.primary,
                )
            }
        }
        if (place.publiclyVisible && onReport != null) {
            TextButton(
                onClick = onReport,
                modifier = Modifier.heightIn(min = 48.dp),
            ) {
                Icon(
                    Icons.Rounded.Flag,
                    contentDescription = null,
                    modifier = Modifier.size(18.dp),
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    lycorisString(R.string.action_report_place, chinese),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        if (canDelete && onDelete != null) {
            OutlinedButton(
                onClick = { confirmDelete = true },
                enabled = !deleteBusy,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                shape = RoundedCornerShape(22.dp),
                colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
            ) {
                Icon(Icons.Rounded.DeleteOutline, null, Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text(lycorisString(R.string.action_delete_place, chinese))
            }
        }
    }

    if (confirmDelete && onDelete != null) {
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text(lycorisString(R.string.confirm_delete_place_title, chinese)) },
            text = { Text(lycorisString(R.string.confirm_delete_place_body, chinese)) },
            confirmButton = {
                TextButton(
                    onClick = { confirmDelete = false; onDelete() },
                    enabled = !deleteBusy,
                ) {
                    Text(lycorisString(R.string.action_delete_place, chinese), color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmDelete = false }) { Text(lycorisString(R.string.action_cancel, chinese)) }
            },
        )
    }

    lightboxPlace?.let { inspected ->
        PhotoLightboxDialog(
            place = inspected,
            clients = clients,
            account = account,
            chinese = chinese,
            onDismiss = { lightboxPlace = null },
        )
    }
}

@Composable
private fun PhotoLightboxDialog(
    place: Marker,
    clients: ApiClients,
    account: AccountState,
    chinese: Boolean,
    onDismiss: () -> Unit,
) {
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    var containerSize by remember { mutableStateOf(IntSize.Zero) }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        Box(
            Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.94f))
                .onSizeChanged { containerSize = it }
                .pointerInput(Unit) {
                    detectTransformGestures { _, pan, zoom, _ ->
                        val next = (scale * zoom).coerceIn(1f, 4f)
                        scale = next
                        if (next > 1f && containerSize.width > 0 && containerSize.height > 0) {
                            val maxX = containerSize.width * (next - 1f) / 2f
                            val maxY = containerSize.height * (next - 1f) / 2f
                            offset = Offset(
                                (offset.x + pan.x).coerceIn(-maxX, maxX),
                                (offset.y + pan.y).coerceIn(-maxY, maxY),
                            )
                        } else {
                            offset = Offset.Zero
                        }
                    }
                }
                .pointerInput(Unit) {
                    detectTapGestures(onDoubleTap = {
                        if (scale > 1.2f) {
                            scale = 1f
                            offset = Offset.Zero
                        } else {
                            scale = 2.5f
                        }
                    })
                },
        ) {
            PlacePhoto(
                place = place,
                clients = clients,
                account = account,
                modifier = Modifier.fillMaxSize().align(Alignment.Center).graphicsLayer(
                    scaleX = scale,
                    scaleY = scale,
                    translationX = offset.x,
                    translationY = offset.y,
                ),
                detail = true,
                chinese = chinese,
                contentScale = ContentScale.Fit,
                backgroundColor = Color.Transparent,
                errorTextColor = Color.White,
            )
            Surface(
                modifier = Modifier.align(Alignment.TopEnd).statusBarsPadding().padding(12.dp),
                shape = androidx.compose.foundation.shape.CircleShape,
                color = Color.Black.copy(alpha = 0.55f),
            ) {
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Rounded.Close, lycorisString(R.string.action_close, chinese), tint = Color.White)
                }
            }
        }
    }
}

private data class PlaceImages(val public: ImageLoader, val private: ImageLoader)
private val LocalPlaceImages = staticCompositionLocalOf<PlaceImages> { error("Place images require PlaceImageScope") }

@Composable
fun PlaceImageScope(clients: ApiClients, account: AccountState, content: @Composable () -> Unit) {
    val context = LocalContext.current.applicationContext
    val publicLoader = remember(clients) {
        ImageLoader.Builder(context).components { add(OkHttpNetworkFetcherFactory(callFactory = { clients.publicMediaClient })) }.build()
    }
    val privateLoader = remember(clients, account.epoch) {
        ImageLoader.Builder(context).diskCache(null).components {
            add(OkHttpNetworkFetcherFactory(callFactory = { clients.authenticatedClient(account.epoch) }))
        }.build()
    }
    DisposableEffect(publicLoader) { onDispose { publicLoader.shutdown() } }
    DisposableEffect(privateLoader) { onDispose { privateLoader.memoryCache?.clear(); privateLoader.shutdown() } }
    PlaceTimeScope { CompositionLocalProvider(LocalPlaceImages provides PlaceImages(publicLoader, privateLoader), content = content) }
}

@Composable
fun PlacePhoto(
    place: Marker,
    clients: ApiClients,
    account: AccountState,
    modifier: Modifier,
    detail: Boolean,
    chinese: Boolean,
    contentScale: ContentScale = ContentScale.Crop,
    backgroundColor: Color = MaterialTheme.colorScheme.secondaryContainer,
    errorTextColor: Color = MaterialTheme.colorScheme.onSurfaceVariant,
) {
    val context = LocalContext.current
    val resource = clients.resolveImage(place.markImage, if (detail) ImageVariant.DETAIL else ImageVariant.THUMB, place.publiclyVisible) ?: return
    val private = !place.publiclyVisible && account.user != null
    val images = LocalPlaceImages.current
    val loader = if (private) images.private else images.public
    val cacheKey = "${clients.origin}|${if (private) "${account.user.publicId}|${account.epoch}" else "public"}|${resource.url}"
    val description = lycorisString(R.string.photo_of, chinese, place.title)
    val unavailableText = lycorisString(R.string.photo_unavailable, chinese)
    SubcomposeAsyncImage(
        model = ImageRequest.Builder(context).data(resource.url.toString()).crossfade(true)
            .memoryCacheKey(cacheKey).diskCacheKey(cacheKey)
            .diskCachePolicy(if (private) CachePolicy.DISABLED else CachePolicy.ENABLED).build(),
        imageLoader = loader,
        contentDescription = description,
        modifier = modifier.background(backgroundColor),
        contentScale = contentScale,
        loading = { Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp) } },
        error = { Box(Modifier.fillMaxSize().padding(16.dp), contentAlignment = Alignment.Center) { Text(unavailableText, color = errorTextColor, style = MaterialTheme.typography.bodySmall) } },
    )
}

fun formatIsoDate(raw: String?, chinese: Boolean): String? {
    if (raw.isNullOrBlank()) return null
    val instant = runCatching { Instant.parse(raw) }.getOrNull() ?: return null
    val locale = if (chinese) Locale.SIMPLIFIED_CHINESE else Locale.ENGLISH
    val formatter = DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withLocale(locale).withZone(ZoneId.systemDefault())
    return formatter.format(instant)
}

fun categoryName(key: String, chinese: Boolean): String = when (key) {
    "accessible_toilet" -> if (chinese) "无障碍卫生间" else "Accessible toilet"
    "baby_room" -> if (chinese) "母婴室" else "Nursing room"
    "friendly_clinic" -> if (chinese) "医疗机构" else "Medical institution"
    else -> if (chinese) "其他" else "Other"
}

fun distanceLabel(lat: Double, lng: Double, otherLat: Double, otherLng: Double): String {
    val radians = Math.PI / 180
    val a = sin((otherLat - lat) * radians / 2).pow(2) + cos(lat * radians) * cos(otherLat * radians) * sin((otherLng - lng) * radians / 2).pow(2)
    val meters = 6371008.8 * 2 * asin(sqrt(a.coerceIn(0.0, 1.0)))
    return if (meters < 1000) "${meters.roundToInt()}m" else String.format(Locale.ROOT, "%.1fkm", meters / 1000)
}
