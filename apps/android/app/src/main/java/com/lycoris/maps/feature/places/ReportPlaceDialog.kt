package com.lycoris.maps.feature.places

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import com.lycoris.maps.R
import com.lycoris.maps.core.data.AccountRepository
import com.lycoris.maps.core.data.SessionIdentity
import com.lycoris.maps.core.designsystem.localizedFor
import com.lycoris.maps.core.designsystem.lycorisString
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.model.Marker
import com.lycoris.maps.core.model.ReportReason
import com.lycoris.maps.core.network.ApiFailure
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
fun ReportPlaceDialog(
    place: Marker,
    accounts: AccountRepository,
    expectedIdentity: SessionIdentity?,
    language: Language,
    lockUntilMs: Long,
    onRateLimited: (Long) -> Unit,
    onDismiss: () -> Unit,
    onSubmitted: (String) -> Unit,
    onSessionExpired: (String) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var selectedReason by remember(place.id) { mutableStateOf<ReportReason?>(null) }
    var detail by remember(place.id) { mutableStateOf("") }
    var submitting by remember(place.id) { mutableStateOf(false) }
    var errorMessage by remember(place.id) { mutableStateOf<String?>(null) }
    var nowMs by remember(place.id) { mutableLongStateOf(System.currentTimeMillis()) }

    LaunchedEffect(lockUntilMs) {
        while (lockUntilMs > System.currentTimeMillis()) {
            nowMs = System.currentTimeMillis()
            delay(1000)
        }
        nowMs = System.currentTimeMillis()
    }

    val remainingSeconds = ((lockUntilMs - nowMs + 999L) / 1000L).coerceAtLeast(0L).toInt()
    val locked = remainingSeconds > 0
    val detailChars = detail.codePointCount(0, detail.length)
    val needsDetail = selectedReason == ReportReason.OTHER
    val canSubmit = !submitting && !locked && selectedReason != null &&
        (!needsDetail || detail.isNotBlank()) &&
        detailChars <= ReportReason.DETAIL_MAX_CHARS

    AlertDialog(
        onDismissRequest = { if (!submitting) onDismiss() },
        properties = DialogProperties(
            dismissOnBackPress = !submitting,
            dismissOnClickOutside = !submitting,
        ),
        title = { Text(lycorisString(R.string.report_place_title, language)) },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    lycorisString(R.string.report_place_subtitle, language, place.title),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    lycorisString(R.string.report_place_prompt, language),
                    style = MaterialTheme.typography.labelLarge,
                )
                Column(Modifier.selectableGroup()) {
                    ReportReason.entries.forEach { reason ->
                        val selected = selectedReason == reason
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .selectable(
                                    selected = selected,
                                    enabled = !submitting,
                                    role = Role.RadioButton,
                                    onClick = {
                                        selectedReason = reason
                                        errorMessage = null
                                    },
                                )
                                .padding(horizontal = 4.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(selected = selected, onClick = null, enabled = !submitting)
                            Spacer(Modifier.width(8.dp))
                            Text(
                                lycorisString(reason.labelRes(), language),
                                style = MaterialTheme.typography.bodyMedium,
                            )
                        }
                    }
                }
                OutlinedTextField(
                    value = detail,
                    onValueChange = { next ->
                        if (next.codePointCount(0, next.length) <= ReportReason.DETAIL_MAX_CHARS) {
                            detail = next
                            if (errorMessage != null) errorMessage = null
                        }
                    },
                    enabled = !submitting,
                    modifier = Modifier.fillMaxWidth(),
                    minLines = 3,
                    maxLines = 5,
                    label = {
                        Text(
                            lycorisString(
                                if (needsDetail) R.string.report_detail_required else R.string.report_detail_optional,
                                language,
                            ),
                        )
                    },
                    placeholder = { Text(lycorisString(R.string.report_detail_placeholder, language)) },
                    supportingText = { Text("$detailChars / ${ReportReason.DETAIL_MAX_CHARS}") },
                    isError = errorMessage != null && (needsDetail && detail.isBlank()),
                )
                errorMessage?.let { text ->
                    Text(
                        text = if (locked) {
                            "$text (${lycorisString(R.string.report_retry_in, language, remainingSeconds)})"
                        } else {
                            text
                        },
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    )
                }
            }
        },
        confirmButton = {
            Button(
                enabled = canSubmit,
                onClick = {
                    val localized = context.localizedFor(language)
                    val chosen = selectedReason
                    if (chosen == null) {
                        errorMessage = localized.getString(R.string.report_error_select_reason)
                        return@Button
                    }
                    if (chosen == ReportReason.OTHER && detail.isBlank()) {
                        errorMessage = localized.getString(R.string.report_error_detail_required)
                        return@Button
                    }
                    if (detail.codePointCount(0, detail.length) > ReportReason.DETAIL_MAX_CHARS) {
                        errorMessage = localized.getString(R.string.report_error_detail_too_long)
                        return@Button
                    }
                    submitting = true
                    errorMessage = null
                    scope.launch {
                        try {
                            accounts.reportPlace(place.id, chosen, detail, expectedIdentity = expectedIdentity)
                            onSubmitted(localized.getString(R.string.report_submitted_notice))
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (failure: ApiFailure) {
                            when {
                                failure is ApiFailure.Http && (failure.serviceCode == 4091 || failure.status == 409) -> {
                                    errorMessage = localized.getString(R.string.report_error_duplicate)
                                }
                                failure is ApiFailure.Http && (failure.serviceCode == 42936 || failure.status == 429) -> {
                                    val delaySec = (failure.retryAfterSeconds ?: 60).coerceIn(1, 86400)
                                    val until = System.currentTimeMillis() + delaySec * 1000L
                                    nowMs = System.currentTimeMillis()
                                    onRateLimited(until)
                                    errorMessage = localized.getString(R.string.report_error_rate_limited)
                                }
                                failure is ApiFailure.Http && failure.status == 404 -> {
                                    errorMessage = localized.getString(R.string.report_error_unavailable)
                                }
                                failure is ApiFailure.SessionRequired ||
                                    failure is ApiFailure.SessionChanged ||
                                    (failure is ApiFailure.Http && failure.status == 401) -> {
                                    onSessionExpired(localized.getString(R.string.report_error_session_expired))
                                }
                                failure is ApiFailure.InvalidInput && failure.field == "detailRequired" -> {
                                    errorMessage = localized.getString(R.string.report_error_detail_required)
                                }
                                failure is ApiFailure.InvalidInput && failure.field == "detailLength" -> {
                                    errorMessage = localized.getString(R.string.report_error_detail_too_long)
                                }
                                else -> {
                                    errorMessage = localized.getString(R.string.report_error_generic)
                                }
                            }
                        } finally {
                            submitting = false
                        }
                    }
                },
            ) {
                if (submitting) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = MaterialTheme.colorScheme.onPrimary,
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(lycorisString(R.string.report_submitting, language))
                } else if (locked) {
                    Text(lycorisString(R.string.report_retry_in, language, remainingSeconds))
                } else {
                    Text(lycorisString(R.string.report_submit, language))
                }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !submitting) {
                Text(lycorisString(R.string.action_cancel, language))
            }
        },
    )
}

private fun ReportReason.labelRes(): Int = when (this) {
    ReportReason.PERMANENTLY_CLOSED -> R.string.report_reason_permanently_closed
    ReportReason.WRONG_LOCATION -> R.string.report_reason_wrong_location
    ReportReason.INACCURATE_INFO -> R.string.report_reason_inaccurate_info
    ReportReason.DUPLICATE -> R.string.report_reason_duplicate
    ReportReason.INAPPROPRIATE -> R.string.report_reason_inappropriate
    ReportReason.OTHER -> R.string.report_reason_other
}
