package com.lycoris.maps.core.designsystem

import android.content.Context
import android.content.res.Configuration
import android.content.res.Resources
import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import com.lycoris.maps.core.model.Language
import java.util.Locale

fun Language.toLocale(): Locale = if (this == Language.ZH) Locale.SIMPLIFIED_CHINESE else Locale.ENGLISH

fun Context.localizedFor(language: Language): Context {
    val target = language.toLocale()
    val current = resources.configuration.locales[0]
    if (current?.language == target.language) return this
    val config = Configuration(resources.configuration).apply { setLocale(target) }
    return createConfigurationContext(config)
}

private val LocalLycorisResources = staticCompositionLocalOf<Pair<Language, Resources>?> { null }

/**
 * Provides localized [Resources] for the app's selected language without overriding [LocalContext]
 * or [LocalConfiguration]. Keeping [LocalContext] as the real Activity preserves window tokens for
 * dialogs (`TimePickerDialog`), `startActivity`, `shouldShowRequestPermissionRationale`, and native
 * map SDK view lifecycles across in-app language switches.
 */
@Composable
fun ProvideLycorisLocale(language: Language, content: @Composable () -> Unit) {
    val baseContext = LocalContext.current
    val baseConfig = LocalConfiguration.current
    val localizedResources = remember(baseContext, baseConfig, language) {
        baseContext.localizedFor(language).resources
    }
    CompositionLocalProvider(
        LocalLycorisResources provides (language to localizedResources),
        content = content,
    )
}

/**
 * Resolves a string resource for an explicit [language], working both inside [ProvideLycorisLocale]
 * and in standalone Compose tests that render a leaf composable directly.
 */
@Composable
fun lycorisString(@StringRes id: Int, language: Language, vararg args: Any): String {
    val scoped = LocalLycorisResources.current
    val resources = if (scoped?.first == language) {
        scoped.second
    } else {
        val context = LocalContext.current
        val config = LocalConfiguration.current
        remember(context, config, language) { context.localizedFor(language).resources }
    }
    return if (args.isEmpty()) resources.getString(id) else resources.getString(id, *args)
}

@Composable
fun lycorisString(@StringRes id: Int, chinese: Boolean, vararg args: Any): String =
    lycorisString(id, if (chinese) Language.ZH else Language.EN, *args)
