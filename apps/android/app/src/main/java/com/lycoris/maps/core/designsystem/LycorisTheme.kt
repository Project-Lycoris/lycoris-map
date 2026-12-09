package com.lycoris.maps.core.designsystem

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import coil3.annotation.ExperimentalCoilApi
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import coil3.size.Precision
import coil3.svg.SvgDecoder

object LycorisColors {
    val Surface = Color(0xFFF3EDF7)
    val Card = Color(0xFFE8DEF8)
    val Text = Color(0xFF1D1B20)
    val SecondaryText = Color(0xFF49454F)
    val Primary = Color(0xFF6750A4)
    val Plum = Color(0xFF5A3850)
    /** Field and control outlines: 3:1 on the panel surfaces without reading as black. */
    val Outline = Color(0xFF8E7A93)
    val Blue = Color(0xFF0C79FE)
    val Orange = Color(0xFFFEA90C)
    val Green = Color(0xFF1FBC00)

    // Dark palette tokens calibrated for >= 4.5:1 text contrast on plum-charcoal surfaces.
    val DarkSurface = Color(0xFF17131A)
    val DarkSurfaceHigh = Color(0xFF231D29)
    val DarkCard = Color(0xFF2B2333)
    val DarkText = Color(0xFFF2ECF5)
    val DarkSecondaryText = Color(0xFFCBC1D2)
    val DarkPrimary = Color(0xFFDFB8E8)
    val DarkOnPrimary = Color(0xFF36193B)
    val DarkPrimaryContainer = Color(0xFF4A2B52)
    val DarkOnPrimaryContainer = Color(0xFFF8D8FF)
    val DarkOutline = Color(0xFF9688A0)
}

private val LightLycorisColorScheme = lightColorScheme(
    // The brand plum drives buttons, links, focus and selection, as on the Web.
    primary = LycorisColors.Plum,
    onPrimary = Color.White,
    primaryContainer = Color(0xFFEBD7F0),
    onPrimaryContainer = Color(0xFF311632),
    surface = LycorisColors.Surface,
    surfaceContainer = LycorisColors.Surface,
    surfaceContainerHigh = Color(0xFFFAFCF9),
    surfaceContainerHighest = Color(0xFFE8DEF8),
    secondaryContainer = LycorisColors.Card,
    onSecondaryContainer = LycorisColors.Text,
    onSurface = LycorisColors.Text,
    onSurfaceVariant = LycorisColors.SecondaryText,
    background = LycorisColors.Surface,
    onBackground = LycorisColors.Text,
    outline = LycorisColors.Outline,
)

private val DarkLycorisColorScheme = darkColorScheme(
    primary = LycorisColors.DarkPrimary,
    onPrimary = LycorisColors.DarkOnPrimary,
    primaryContainer = LycorisColors.DarkPrimaryContainer,
    onPrimaryContainer = LycorisColors.DarkOnPrimaryContainer,
    surface = LycorisColors.DarkSurface,
    surfaceContainer = LycorisColors.DarkSurface,
    surfaceContainerHigh = LycorisColors.DarkSurfaceHigh,
    surfaceContainerHighest = LycorisColors.DarkCard,
    secondaryContainer = LycorisColors.DarkCard,
    onSecondaryContainer = LycorisColors.DarkText,
    onSurface = LycorisColors.DarkText,
    onSurfaceVariant = LycorisColors.DarkSecondaryText,
    background = LycorisColors.DarkSurface,
    onBackground = LycorisColors.DarkText,
    outline = LycorisColors.DarkOutline,
)

@Composable
fun LycorisTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    MaterialTheme(
        colorScheme = if (darkTheme) DarkLycorisColorScheme else LightLycorisColorScheme,
        typography = LycorisTypography,
        content = content,
    )
}

/**
 * Bundled Figma SVG icon rasterized at exact 1:1 physical pixel dimensions via [AsyncImage]
 * (with [Precision.EXACT] and [SvgDecoder.PLATFORM_DENSITY] fallback) so icons stay crisp on
 * xxhdpi/xxxhdpi displays. Pass [tint] for monochrome icons so they adapt cleanly to dark mode.
 */
@OptIn(ExperimentalCoilApi::class)
@Composable
fun FigmaIcon(
    name: String,
    modifier: Modifier = Modifier,
    description: String? = null,
    tint: Color? = null,
    onDecodedSize: ((Int, Int) -> Unit)? = null,
) {
    val context = LocalContext.current
    val request = remember(context, name) {
        ImageRequest.Builder(context)
            .data("file:///android_asset/figma/$name.svg")
            .decoderFactory(SvgDecoder.Factory(density = SvgDecoder.PLATFORM_DENSITY))
            .precision(Precision.EXACT)
            .build()
    }
    AsyncImage(
        model = request,
        contentDescription = description,
        modifier = modifier,
        contentScale = ContentScale.Fit,
        colorFilter = tint?.let { ColorFilter.tint(it) },
        filterQuality = FilterQuality.High,
        onSuccess = onDecodedSize?.let { callback ->
            { state -> callback(state.result.image.width, state.result.image.height) }
        },
    )
}
