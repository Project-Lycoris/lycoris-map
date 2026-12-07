package com.lycoris.maps.core.designsystem

import android.content.Context
import android.content.res.Configuration
import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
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

/**
 * Provides an in-app localized Context & Configuration without recreating MainActivity,
 * so Compose `stringResource(R.string.*)` follows the user's selected language immediately.
 */
@Composable
fun ProvideLycorisLocale(language: Language, content: @Composable () -> Unit) {
    val baseContext = LocalContext.current
    val baseConfig = LocalConfiguration.current
    val targetLocale = remember(language) { language.toLocale() }
    val localizedContext = remember(baseContext, targetLocale) {
        baseContext.localizedFor(language)
    }
    val localizedConfig = remember(baseConfig, targetLocale) {
        Configuration(baseConfig).apply { setLocale(targetLocale) }
    }
    CompositionLocalProvider(
        LocalContext provides localizedContext,
        LocalConfiguration provides localizedConfig,
        content = content,
    )
}

/**
 * Resolves a string resource for an explicit [language], working both inside [ProvideLycorisLocale]
 * and in standalone Compose tests that render a leaf composable directly.
 */
@Composable
fun lycorisString(@StringRes id: Int, language: Language, vararg args: Any): String {
    val context = LocalContext.current
    val localized = remember(context, language) { context.localizedFor(language) }
    return if (args.isEmpty()) localized.getString(id) else localized.getString(id, *args)
}

@Composable
fun lycorisString(@StringRes id: Int, chinese: Boolean, vararg args: Any): String =
    lycorisString(id, if (chinese) Language.ZH else Language.EN, *args)
