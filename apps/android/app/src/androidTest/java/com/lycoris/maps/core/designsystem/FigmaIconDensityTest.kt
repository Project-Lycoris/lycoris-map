package com.lycoris.maps.core.designsystem

import androidx.compose.foundation.layout.size
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import java.util.concurrent.atomic.AtomicReference

/** Verifies the real FigmaIcon composable decodes SVGs at exact 1:1 physical pixel size. */
class FigmaIconDensityTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun bottomTabFigmaIconDecodesAtExactPhysicalPixelSizeOn4xDisplay() {
        val decoded = AtomicReference<Pair<Int, Int>?>(null)
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(4f)) {
                LycorisTheme {
                    FigmaIcon(
                        name = "explore",
                        modifier = Modifier.size(28.dp),
                        onDecodedSize = { width, height -> decoded.set(width to height) },
                    )
                }
            }
        }
        compose.waitUntil(timeoutMillis = 5_000) { decoded.get() != null }
        val (width, height) = requireNotNull(decoded.get())
        assertEquals("28.dp at 4x density must decode to 112px wide, not 24px", 112, width)
        assertEquals("28.dp at 4x density must decode to 112px tall, not 24px", 112, height)
    }
}
