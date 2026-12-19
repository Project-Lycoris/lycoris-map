package com.lycoris.maps.feature.settings

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.lycoris.maps.BuildConfig
import com.lycoris.maps.R
import com.lycoris.maps.core.data.preferences.MapSource
import com.lycoris.maps.core.data.preferences.Preferences
import com.lycoris.maps.core.data.preferences.SearchType
import com.lycoris.maps.core.data.preferences.parseRadius
import com.lycoris.maps.core.designsystem.lycorisString
import com.lycoris.maps.core.map.GoogleMapsAvailability
import com.lycoris.maps.core.model.Language

@Composable
fun SettingsDialog(
    kind: String,
    preferences: Preferences,
    onDismiss: () -> Unit,
    onLanguage: (Language) -> Unit,
    onRadius: (Int) -> Unit,
    onMapSource: (MapSource) -> Unit = {},
    googleAvailability: GoogleMapsAvailability = GoogleMapsAvailability.NOT_CONFIGURED,
    onSearchType: (SearchType) -> Unit = {},
    tencentAvailable: Boolean = BuildConfig.TENCENT_MAPS_CONFIGURED,
    tiandituAvailable: Boolean = BuildConfig.TIANDITU_MAPS_CONFIGURED,
) {
    val language = preferences.language
    when (kind) {
        "language" -> AlertDialog(
            onDismissRequest = onDismiss,
            confirmButton = {},
            dismissButton = { TextButton(onDismiss) { Text(lycorisString(R.string.action_cancel, language)) } },
            text = {
                Column {
                    Language.entries.forEach { option ->
                        Row(
                            Modifier.fillMaxWidth().selectable(preferences.language == option, role = Role.RadioButton, onClick = { onLanguage(option); onDismiss() }).padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(preferences.language == option, onClick = null)
                            Text(if (option == Language.ZH) "简体中文" else "English", Modifier.padding(12.dp))
                        }
                    }
                }
            },
        )
        "searchType" -> AlertDialog(
            onDismissRequest = onDismiss,
            title = { Text(lycorisString(R.string.setting_search_type, language)) },
            confirmButton = { TextButton(onDismiss) { Text(lycorisString(R.string.action_done, language)) } },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    SearchType.entries.forEach { type ->
                        val selected = preferences.searchType == type
                        Row(
                            Modifier.fillMaxWidth().selectable(selected, role = Role.RadioButton, onClick = { onSearchType(type); onDismiss() }).padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(selected, onClick = null)
                            Text(type.title(language), Modifier.padding(12.dp))
                        }
                    }
                }
            },
        )
        "about" -> AboutDialog(language = language, onDismiss = onDismiss)
        "range" -> {
            var input by rememberSaveable { mutableStateOf(preferences.radiusMeters.toString()) }
            val parsed = parseRadius(input)
            val dismissInput = remember { mutableStateOf<(() -> Unit)?>(null) }
            val close = {
                dismissInput.value?.invoke()
                onDismiss()
            }
            AlertDialog(
                onDismissRequest = close,
                title = { Text(lycorisString(R.string.setting_range_dialog, language)) },
                text = {
                    val dialogFocus = LocalFocusManager.current
                    val dialogKeyboard = LocalSoftwareKeyboardController.current
                    DisposableEffect(dialogFocus, dialogKeyboard) {
                        dismissInput.value = {
                            dialogFocus.clearFocus(force = true)
                            dialogKeyboard?.hide()
                        }
                        onDispose { dismissInput.value = null }
                    }
                    OutlinedTextField(
                        input, { input = it }, singleLine = true, suffix = { Text("m") },
                        label = { Text(lycorisString(R.string.setting_distance, language)) }, isError = parsed == null,
                        supportingText = { Text("1–50,000 m") }, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    )
                },
                confirmButton = {
                    TextButton({ parsed?.let(onRadius); close() }, enabled = parsed != null) {
                        Text(lycorisString(R.string.action_done, language))
                    }
                },
                dismissButton = { TextButton(close) { Text(lycorisString(R.string.action_cancel, language)) } },
            )
        }
        "source" -> AlertDialog(
            onDismissRequest = onDismiss,
            confirmButton = { TextButton(onDismiss) { Text(lycorisString(R.string.action_done, language)) } },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    listOf(
                        MapSource.OSM to "OpenStreetMap",
                        MapSource.TENCENT to MapSource.TENCENT.title(language),
                        MapSource.TIANDITU to MapSource.TIANDITU.title(language),
                        MapSource.GOOGLE to "Google Maps",
                    ).forEach { (source, label) ->
                        val enabled = when (source) {
                            MapSource.OSM -> true
                            MapSource.TENCENT -> tencentAvailable
                            MapSource.TIANDITU -> tiandituAvailable
                            MapSource.GOOGLE -> googleAvailability == GoogleMapsAvailability.AVAILABLE
                        }
                        val selected = preferences.mapSource == source
                        Row(
                            Modifier.fillMaxWidth().selectable(selected, enabled = enabled, role = Role.RadioButton, onClick = { onMapSource(source); onDismiss() }).padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(selected, null, enabled = enabled)
                            Text(label, Modifier.padding(12.dp), color = MaterialTheme.colorScheme.onSurface.copy(alpha = if (enabled) 1f else 0.38f))
                        }
                    }
                    if (!tencentAvailable) Text(lycorisString(R.string.map_source_tencent_unconfigured, language), style = MaterialTheme.typography.bodySmall)
                    if (!tiandituAvailable) Text(lycorisString(R.string.map_source_tianditu_unconfigured, language), style = MaterialTheme.typography.bodySmall)
                    when (googleAvailability) {
                        GoogleMapsAvailability.NOT_CONFIGURED -> Text(lycorisString(R.string.map_source_google_unconfigured, language), style = MaterialTheme.typography.bodySmall)
                        GoogleMapsAvailability.PLAY_SERVICES_UNAVAILABLE -> Text(lycorisString(R.string.map_source_google_unavailable, language), style = MaterialTheme.typography.bodySmall)
                        GoogleMapsAvailability.AVAILABLE -> Unit
                    }
                }
            },
        )
    }
}

private const val REPOSITORY_URL = "https://github.com/Project-Lycoris/lycoris-map"

@Composable
private fun AboutDialog(language: Language, onDismiss: () -> Unit) {
    val uriHandler = LocalUriHandler.current
    val site = if (language == Language.ZH) "https://lycoris-map.cn" else "https://lycoris-map.com"
    var failedUrl by remember { mutableStateOf<String?>(null) }
    fun openLink(url: String) {
        failedUrl = null
        try {
            uriHandler.openUri(url)
        } catch (_: IllegalArgumentException) {
            failedUrl = url
        } catch (_: SecurityException) {
            failedUrl = url
        }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        confirmButton = { TextButton(onDismiss) { Text(lycorisString(R.string.action_done, language)) } },
        text = {
            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(11.dp),
            ) {
                Image(
                    painterResource(R.drawable.lycoris_mark), contentDescription = null,
                    modifier = Modifier.size(72.dp).clip(RoundedCornerShape(18.dp)),
                )
                Text(lycorisString(R.string.about_name, language), style = MaterialTheme.typography.headlineSmall, textAlign = TextAlign.Center)
                Text(
                    lycorisString(R.string.about_version, language, BuildConfig.VERSION_NAME),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    lycorisString(R.string.about_tagline, language),
                    Modifier.padding(top = 11.dp),
                    style = MaterialTheme.typography.titleMedium,
                    color = MaterialTheme.colorScheme.primary,
                    textAlign = TextAlign.Center,
                )
                Text(lycorisString(R.string.about_description, language), textAlign = TextAlign.Center)
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    TextButton(onClick = { openLink("$site/privacy/") }) {
                        Text(lycorisString(R.string.about_privacy, language))
                    }
                    TextButton(onClick = { openLink("$site/support/") }) {
                        Text(lycorisString(R.string.about_support, language))
                    }
                    TextButton(onClick = { openLink("$site/community/") }) {
                        Text(lycorisString(R.string.about_community, language))
                    }
                    TextButton(onClick = { openLink("https://beian.miit.gov.cn/") }) {
                        Text(lycorisString(R.string.about_filing, language))
                    }
                }
                Button(onClick = { openLink(REPOSITORY_URL) }, modifier = Modifier.fillMaxWidth().padding(top = 11.dp)) {
                    Text(lycorisString(R.string.about_github, language), textAlign = TextAlign.Center)
                }
                Text(
                    lycorisString(R.string.about_thanks, language),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                )
            }
        },
        title = failedUrl?.let { url ->
            {
                Text(
                    lycorisString(R.string.about_link_failed, language, url),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            }
        },
    )
}
