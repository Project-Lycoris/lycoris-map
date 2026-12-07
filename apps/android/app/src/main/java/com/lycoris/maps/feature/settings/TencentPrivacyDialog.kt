package com.lycoris.maps.feature.settings

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import com.lycoris.maps.R
import com.lycoris.maps.core.designsystem.lycorisString
import com.lycoris.maps.core.model.Language

/** The SDK's privacy flag must reflect a real choice, including for language defaults. */
@Composable
fun TencentPrivacyDialog(language: Language, onAccept: () -> Unit, onUseOsm: () -> Unit, onOpenPrivacy: () -> Unit) {
    AlertDialog(
        onDismissRequest = onUseOsm,
        title = { Text(lycorisString(R.string.tencent_privacy_title, language)) },
        text = {
            Column {
                Text(lycorisString(R.string.tencent_privacy_body, language))
                TextButton(onOpenPrivacy) { Text(lycorisString(R.string.tencent_privacy_link, language)) }
            }
        },
        confirmButton = { TextButton(onAccept) { Text(lycorisString(R.string.tencent_privacy_accept, language)) } },
        dismissButton = { TextButton(onUseOsm) { Text(lycorisString(R.string.tencent_privacy_use_osm, language)) } },
    )
}
