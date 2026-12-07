package com.lycoris.maps.feature.contributions

import android.app.TimePickerDialog
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.EditLocationAlt
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import coil3.compose.AsyncImage
import com.lycoris.maps.R
import com.lycoris.maps.core.designsystem.lycorisString
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.model.PlaceCategory
import com.lycoris.maps.core.model.VenueType
import com.lycoris.maps.feature.places.categoryName
import java.io.File
import java.util.Locale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Unified Lycoris contribution form with thumbnails, location re-picking, and clear opening-hours feedback. */
@Composable
fun ContributionPanel(
    draft: ContributionDraft?,
    language: Language,
    command: (suspend () -> Unit) -> Unit,
    coordinator: ContributionCoordinator,
    onRepickLocation: ((String) -> Unit)? = null,
) {
    val zh = language == Language.ZH
    val storageProblem by coordinator.storageProblem.collectAsStateWithLifecycle()
    if (draft == null) {
        Text(lycorisString(R.string.draft_unavailable, language), Modifier.padding(horizontal = 30.dp))
        return
    }
    key(draft.id) {
        var fields by remember { mutableStateOf(draft.fields) }
        var venuesOpen by remember { mutableStateOf(false) }
        var confirmDiscard by remember { mutableStateOf(false) }
        val context = LocalContext.current
        val currentDraft by rememberUpdatedState(draft)
        var activeTimeDialog by remember { mutableStateOf<TimePickerDialog?>(null) }
        LaunchedEffect(draft.id, draft.latitude, draft.longitude) {
            fields = draft.fields
        }
        DisposableEffect(draft.id, draft.editable) {
            onDispose {
                activeTimeDialog?.dismiss()
                activeTimeDialog = null
            }
        }
        // Coordinator owns the ordered queue so leaving the form does not cancel the final keystroke.
        fun change(next: ContributionFields) { fields = next; coordinator.enqueueFields(draft.id, next) }
        val picker = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) { uris ->
            if (uris.isNotEmpty()) command { uris.forEach { coordinator.importPhoto(draft.id, it, append = true) } }
        }
        // Replacing one rejected upload must leave the remaining queue intact.
        val replacementPicker = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
            if (uri != null) command { coordinator.importPhoto(draft.id, uri, append = false) }
        }
        fun time(start: Boolean) {
            if (!currentDraft.editable) return
            activeTimeDialog?.dismiss()
            val value = if (start) fields.openTimeStart else fields.openTimeEnd
            val parts = value.split(':')
            val dialog = TimePickerDialog(context, { _, hour, minute ->
                if (!currentDraft.editable) return@TimePickerDialog
                val result = String.format(Locale.ROOT, "%02d:%02d", hour, minute)
                change(if (start) fields.copy(openTimeStart = result) else fields.copy(openTimeEnd = result))
            }, parts.getOrNull(0)?.toIntOrNull() ?: 9, parts.getOrNull(1)?.toIntOrNull() ?: 0, true)
            dialog.setOnDismissListener { if (activeTimeDialog === dialog) activeTimeDialog = null }
            activeTimeDialog = dialog
            dialog.show()
        }
        val incompleteHours = fields.openTimeStart.isNotEmpty() xor fields.openTimeEnd.isNotEmpty()
        val bothHours = fields.openTimeStart.isNotEmpty() && fields.openTimeEnd.isNotEmpty()
        val is24h = bothHours && fields.openTimeStart == fields.openTimeEnd
        val isOvernight = bothHours && fields.openTimeEnd < fields.openTimeStart

        Column(Modifier.fillMaxWidth().padding(horizontal = 30.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            storageProblem?.let { Text(draftProblemMessage(it, zh), color = MaterialTheme.colorScheme.error) }

            Surface(shape = RoundedCornerShape(20.dp), color = MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.55f)) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        String.format(Locale.ROOT, "%.6f, %.6f", draft.latitude, draft.longitude),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    if (draft.editable && draft.original == null && onRepickLocation != null) {
                        TextButton({ onRepickLocation(draft.id) }) {
                            Icon(Icons.Rounded.EditLocationAlt, null, Modifier.size(18.dp))
                            Spacer(Modifier.width(6.dp))
                            Text(lycorisString(R.string.contribution_change_location, language))
                        }
                    }
                }
            }

            OutlinedTextField(
                fields.title, { change(fields.copy(title = it)) }, Modifier.fillMaxWidth(),
                enabled = draft.editable, shape = RoundedCornerShape(16.dp),
                label = { Text(lycorisString(R.string.contribution_place_name, language)) },
                singleLine = true, keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
            )

            Surface(shape = RoundedCornerShape(20.dp), color = MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.4f)) {
                Column(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 8.dp)) {
                    PlaceCategory.entries.forEach { category ->
                        ContributionCategoryRow(category, fields, zh, draft.editable, ::change)
                    }
                }
            }

            if (PlaceCategory.ACCESSIBLE_TOILET.wireValue in fields.selectedCategories) {
                Text(lycorisString(R.string.contribution_venue_type, language), style = MaterialTheme.typography.labelLarge)
                Box {
                    OutlinedButton({ venuesOpen = true }, Modifier.fillMaxWidth().heightIn(min = 48.dp), enabled = draft.editable, shape = RoundedCornerShape(20.dp)) {
                        Text((VenueType.fromWire(fields.venueType) ?: VenueType.OTHER).label(zh))
                    }
                    DropdownMenu(venuesOpen, { venuesOpen = false }) {
                        VenueType.entries.forEach { venue ->
                            DropdownMenuItem(text = { Text(venue.label(zh)) }, onClick = {
                                change(fields.copy(venueType = venue.wireValue)); venuesOpen = false
                            })
                        }
                    }
                }
            }

            OutlinedTextField(
                fields.description, { change(fields.copy(description = it)) }, Modifier.fillMaxWidth(),
                enabled = draft.editable, shape = RoundedCornerShape(16.dp),
                label = { Text(lycorisString(R.string.contribution_description, language)) }, minLines = 3, maxLines = 8,
            )

            Text(lycorisString(R.string.contribution_opening_hours, language), style = MaterialTheme.typography.labelLarge)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                OutlinedButton({ time(true) }, Modifier.weight(1f).heightIn(min = 48.dp), enabled = draft.editable, shape = RoundedCornerShape(20.dp)) {
                    Text(fields.openTimeStart.ifEmpty { lycorisString(R.string.contribution_from, language) })
                }
                OutlinedButton({ time(false) }, Modifier.weight(1f).heightIn(min = 48.dp), enabled = draft.editable, shape = RoundedCornerShape(20.dp)) {
                    Text(fields.openTimeEnd.ifEmpty { lycorisString(R.string.contribution_to, language) })
                }
                if (fields.openTimeStart.isNotEmpty() || fields.openTimeEnd.isNotEmpty()) {
                    IconButton({ change(fields.copy(openTimeStart = "", openTimeEnd = "")) }, enabled = draft.editable) {
                        Icon(Icons.Rounded.Close, lycorisString(R.string.contribution_clear_hours, language))
                    }
                }
            }
            if (incompleteHours) {
                Text(
                    lycorisString(R.string.contribution_hours_incomplete, language),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            } else if (isOvernight) {
                Text(
                    lycorisString(R.string.contribution_hours_overnight, language),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.primary,
                )
            } else if (is24h) {
                Text(
                    lycorisString(R.string.contribution_hours_24h, language),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.primary,
                )
            }

            OutlinedTextField(
                fields.openingHoursNote.orEmpty(), { change(fields.copy(openingHoursNote = it)) }, Modifier.fillMaxWidth(),
                enabled = draft.editable, shape = RoundedCornerShape(16.dp),
                label = { Text(lycorisString(R.string.contribution_hours_note, language)) }, minLines = 2, maxLines = 5,
            )

            draft.remainingPhotos.forEachIndexed { index, photo ->
                key(photo.id) {
                    val thumbFile by produceState<File?>(null, photo.id, photo.sha256) {
                        value = withContext(Dispatchers.IO) { coordinator.photoFile(photo) }
                    }
                    Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.5f)) {
                        Row(
                            Modifier.fillMaxWidth().padding(10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            if (thumbFile != null) {
                                AsyncImage(
                                    model = thumbFile,
                                    contentDescription = null,
                                    modifier = Modifier.size(64.dp).clip(RoundedCornerShape(12.dp)),
                                    contentScale = ContentScale.Crop,
                                )
                            }
                            Text("${draft.uploadedPhotoCount + index + 1}. ${photo.width} × ${photo.height}", Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                            if (draft.editable) {
                                TextButton({ command { coordinator.removePhoto(draft.id, photo.id) } }) {
                                    Text(lycorisString(R.string.contribution_remove_photo, language))
                                }
                            }
                        }
                    }
                }
            }

            if (draft.canReplacePhoto) OutlinedButton(
                onClick = {
                    val request = PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)
                    if (draft.editable) picker.launch(request) else replacementPicker.launch(request)
                },
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                shape = RoundedCornerShape(24.dp),
            ) {
                Text(
                    if (draft.editable) lycorisString(R.string.contribution_add_photos, language)
                    else lycorisString(R.string.contribution_replace_photo, language),
                )
            }

            when (draft.phase) {
                DraftPhase.DRAFT -> {
                    Text(lycorisString(R.string.contribution_autosave_hint, language), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Button(
                        onClick = { command { coordinator.submit(draft.id) } },
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                        shape = RoundedCornerShape(24.dp),
                        enabled = fields.isValid() && (draft.original == null || fields != ContributionFields.fromMarker(draft.original) || draft.photo != null),
                    ) { Text(lycorisString(R.string.contribution_submit, language)) }
                }
                DraftPhase.COMPLETE -> Text(lycorisString(R.string.contribution_submitted, language))
                DraftPhase.UNCERTAIN_EDIT -> Text(lycorisString(R.string.contribution_uncertain_edit, language))
                else -> {
                    Text(lycorisString(R.string.contribution_submitting, language))
                    draft.upload?.let { receipt ->
                        LinearProgressIndicator(progress = { receipt.receivedBytes.toFloat() / receipt.totalBytes.coerceAtLeast(1) }, modifier = Modifier.fillMaxWidth())
                    }
                }
            }
            draft.problem?.let { Text(draftProblemMessage(it, zh), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
            if (draft.safelyResumable && draft.problem != null && draft.problem !in setOf(DraftProblem.INACCESSIBLE, DraftProblem.PHOTO_EXPIRED, DraftProblem.PHOTO_REJECTED, DraftProblem.MISSING_PHOTO)) {
                TextButton({ command { coordinator.retry(draft.id) } }) { Text(lycorisString(R.string.action_retry, language)) }
            }
            if (draft.editable || draft.paused || draft.phase in setOf(DraftPhase.COMPLETE, DraftPhase.UNCERTAIN_EDIT)) {
                TextButton({ confirmDiscard = true }) { Text(lycorisString(R.string.contribution_remove_draft, language)) }
            }
        }
        if (confirmDiscard) AlertDialog(
            onDismissRequest = { confirmDiscard = false },
            text = { Text(lycorisString(R.string.contribution_discard_body, language)) },
            confirmButton = {
                TextButton({ confirmDiscard = false; command { coordinator.discard(draft.id) } }) {
                    Text(lycorisString(R.string.action_remove, language))
                }
            },
            dismissButton = {
                TextButton({ confirmDiscard = false }) { Text(lycorisString(R.string.action_cancel, language)) }
            },
        )
    }
}

@Composable
internal fun ContributionCategoryRow(
    category: PlaceCategory,
    fields: ContributionFields,
    chinese: Boolean,
    enabled: Boolean,
    onChange: (ContributionFields) -> Unit,
) {
    val selected = category.wireValue in fields.selectedCategories
    val label = categoryName(category.wireValue, chinese)
    val makePrimaryDesc = lycorisString(R.string.contribution_make_primary_cd, chinese, label)
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        // The label and checkbox are one named control; the trailing reorder action stays separate.
        Row(
            Modifier.weight(1f).heightIn(min = 48.dp).toggleable(
                value = selected,
                enabled = enabled,
                role = Role.Checkbox,
                onValueChange = { checked ->
                    onChange(fields.withCategories(if (checked) fields.selectedCategories + category.wireValue
                    else fields.selectedCategories.filter { it != category.wireValue }))
                },
            ),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Checkbox(selected, onCheckedChange = null, modifier = Modifier.size(48.dp), enabled = enabled)
            Text(label, Modifier.weight(1f))
        }
        if (selected && category.wireValue != fields.selectedCategories.first()) {
            TextButton(
                onClick = { onChange(fields.withCategories(listOf(category.wireValue) + fields.selectedCategories.filter { it != category.wireValue })) },
                modifier = Modifier.semantics { contentDescription = makePrimaryDesc },
                enabled = enabled,
            ) {
                Text(lycorisString(R.string.contribution_make_primary, chinese))
            }
        }
    }
}

internal fun draftProblemMessage(problem: DraftProblem, zh: Boolean): String = when (problem) {
    DraftProblem.SESSION_REQUIRED -> if (zh) "请用创建草稿的账号重新登录。" else "Sign in with the account that created this draft."
    DraftProblem.NETWORK -> if (zh) "网络暂时不可用，已保存进度。" else "Connection unavailable. Progress has been saved."
    DraftProblem.RETRY_LIMIT -> if (zh) "自动重试已暂停，可以稍后手动重试。" else "Automatic retries are paused. You can retry later."
    DraftProblem.PHOTO_EXPIRED, DraftProblem.PHOTO_REJECTED, DraftProblem.MISSING_PHOTO -> if (zh) "需要重新选择图片，文字内容已保留。" else "Select the photo again. Your text has been retained."
    DraftProblem.INVALID_FIELDS -> if (zh) "请检查名称、分类和开放时间。" else "Check the name, category, and opening hours."
    DraftProblem.INACCESSIBLE -> if (zh) "这个点位暂时不可访问。" else "This place is currently inaccessible."
    DraftProblem.UNCERTAIN_EDIT -> if (zh) "需要确认上次编辑结果。" else "The previous edit needs confirmation."
    else -> if (zh) "无法继续提交。草稿已保留，请稍后重试。" else "Could not continue. The draft has been retained; please retry later."
}
