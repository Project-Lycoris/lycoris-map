package com.lycoris.maps.app

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.display.DisplayManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.Build
import android.provider.Settings
import android.view.Surface
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lycoris.maps.core.device.HeadingController
import com.lycoris.maps.core.device.HeadingState
import com.lycoris.maps.core.device.collectLocatedHeading
import com.lycoris.maps.core.device.LocationController
import com.lycoris.maps.core.device.LocationPermission
import com.lycoris.maps.core.device.LocationState
import com.lycoris.maps.core.device.LocationStatus
import com.lycoris.maps.core.device.VoiceController
import com.lycoris.maps.core.device.VoiceError
import com.lycoris.maps.core.device.VoiceState
import com.lycoris.maps.core.device.VoiceStatus
import com.lycoris.maps.core.device.QA_LOCAL_NETWORK_PERMISSION
import com.lycoris.maps.core.device.QA_LOCAL_NETWORK_REQUESTED
import com.lycoris.maps.core.device.StartupPermission
import com.lycoris.maps.core.device.StartupPermissionPolicy
import com.lycoris.maps.core.map.NativeMapState
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.BuildConfig
import com.lycoris.maps.R
import com.lycoris.maps.core.designsystem.localizedFor
import com.lycoris.maps.core.designsystem.lycorisString
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withContext

data class DeviceActions(
    val location: LocationState,
    val headingState: StateFlow<HeadingState>,
    val voice: VoiceState,
    val onLocate: () -> Unit,
    val onVoice: () -> Unit,
    val cancelVoice: () -> Unit,
)

private enum class DeviceSettings { LOCATION_PERMISSION, LOCATION_SERVICE, MICROPHONE_PERMISSION }

/** Foreground platform services and explicit permission continuations for the root map. */
@Composable
fun rememberDeviceActions(
    map: NativeMapState,
    language: Language,
    onTranscript: (String) -> Unit,
    onMessage: (String) -> Unit,
    allowInitialCenter: Boolean = true,
    onBackgroundMessage: (String) -> Unit = onMessage,
    onLocalNetworkGranted: () -> Unit = {},
): DeviceActions {
    val context = LocalContext.current
    val activity = remember(context) { context.deviceActivity() }
    val view = LocalView.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val preferences = remember(context) { context.applicationContext.getSharedPreferences("device-permissions", Context.MODE_PRIVATE) }
    val locationController = remember(context) { LocationController(context.applicationContext) }
    val headingController = remember(context) { HeadingController(context.applicationContext) }
    val voiceController = remember(context) { VoiceController(context.applicationContext) }
    val location by locationController.state.collectAsStateWithLifecycle()
    val voice by voiceController.state.collectAsStateWithLifecycle()
    val currentLanguage by rememberUpdatedState(language)
    val message by rememberUpdatedState(onMessage)
    val backgroundMessage by rememberUpdatedState(onBackgroundMessage)
    val transcript by rememberUpdatedState(onTranscript)
    val localNetworkGranted by rememberUpdatedState(onLocalNetworkGranted)
    var foreground by remember { mutableStateOf(lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) }
    var initialLocationCentered by rememberSaveable { mutableStateOf(false) }
    var locateRequested by rememberSaveable { mutableStateOf(false) }
    var voiceRequested by remember { mutableStateOf(false) }
    // ActivityResultRegistry restores pending dialogs across configuration changes. Preserve
    // the queue's matching state so a second permission cannot launch over the first one.
    var microphoneRequestInFlight by rememberSaveable { mutableStateOf(false) }
    var locationRequestInFlight by rememberSaveable { mutableStateOf(false) }
    var localNetworkRequestInFlight by rememberSaveable { mutableStateOf(false) }
    var settings by remember { mutableStateOf<DeviceSettings?>(null) }
    val requiresLocalNetwork = StartupPermissionPolicy.requiresQaLocalNetwork(BuildConfig.TEST_ENVIRONMENT, Build.VERSION.SDK_INT)

    val locationLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        locationRequestInFlight = false
        locationController.refreshPermission()
        if (locationController.currentPermission() != LocationPermission.NONE) {
            if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) locationController.start()
        } else {
            val report = if (locateRequested) message else backgroundMessage
            locateRequested = false
            report(context.localizedFor(currentLanguage).getString(R.string.perm_location_denied))
        }
    }
    val microphoneLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        microphoneRequestInFlight = false
        // The system may deliver this before ON_RESUME; the pending user intent is consumed there.
        voiceRequested = granted && voiceRequested
        if (!granted) {
            voiceRequested = false
            message(context.localizedFor(currentLanguage).getString(R.string.perm_mic_denied))
        }
    }
    val localNetworkLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        localNetworkRequestInFlight = false
        if (requiresLocalNetwork) {
            if (granted) localNetworkGranted()
            else backgroundMessage(context.localizedFor(currentLanguage).getString(R.string.perm_local_net_denied))
        }
    }

    DisposableEffect(lifecycle, locationController, headingController, voiceController, view) {
        var pausedWhileStarted = false
        fun updateRotation() { headingController.setDisplayRotation(view.display?.rotation ?: Surface.ROTATION_0) }
        fun sync() {
            val started = lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
            val resumed = lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
            foreground = resumed
            if (started) {
                updateRotation()
                locationController.start()
                if (resumed && pausedWhileStarted) {
                    pausedWhileStarted = false
                    headingController.retryIfInactive()
                }
            } else {
                pausedWhileStarted = false
                locationController.stop()
                headingController.stop()
            }
            voiceController.setForeground(resumed)
        }
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE) pausedWhileStarted = true
            if (event == Lifecycle.Event.ON_STOP && !microphoneRequestInFlight) voiceRequested = false
            sync()
        }
        val displayManager = context.getSystemService(DisplayManager::class.java)
        val displayObserver = object : DisplayManager.DisplayListener {
            override fun onDisplayAdded(displayId: Int) = Unit
            override fun onDisplayRemoved(displayId: Int) = Unit
            override fun onDisplayChanged(displayId: Int) {
                if (view.display?.displayId == displayId) updateRotation()
            }
        }
        lifecycle.addObserver(observer)
        displayManager?.registerDisplayListener(displayObserver, Handler(Looper.getMainLooper()))
        sync()
        onDispose {
            lifecycle.removeObserver(observer)
            displayManager?.unregisterDisplayListener(displayObserver)
            locationController.stop()
            headingController.stop()
            voiceController.destroy()
        }
    }

    LaunchedEffect(foreground, locationRequestInFlight, microphoneRequestInFlight, localNetworkRequestInFlight, settings) {
        val hasLocation = locationController.currentPermission() != LocationPermission.NONE
        val hasLocalNetwork = requiresLocalNetwork && ContextCompat.checkSelfPermission(context, QA_LOCAL_NETWORK_PERMISSION) == PackageManager.PERMISSION_GRANTED
        if (foreground) {
            // Pre-granted installs also count as handled: a later system revocation must not
            // cause automatic permission loops on every resume.
            if (hasLocation) preferences.edit().putBoolean("location-requested", true).apply()
            if (hasLocalNetwork) preferences.edit().putBoolean(QA_LOCAL_NETWORK_REQUESTED, true).apply()
        }
        when (StartupPermissionPolicy.next(
            foreground = foreground,
            permissionInFlight = locationRequestInFlight || microphoneRequestInFlight || localNetworkRequestInFlight,
            otherDialogOpen = settings != null,
            hasLocation = hasLocation,
            locationRequested = preferences.getBoolean("location-requested", false),
            requiresQaLocalNetwork = requiresLocalNetwork,
            hasQaLocalNetwork = hasLocalNetwork,
            qaLocalNetworkRequested = preferences.getBoolean(QA_LOCAL_NETWORK_REQUESTED, false),
        )) {
            StartupPermission.LOCATION -> {
                preferences.edit().putBoolean("location-requested", true).apply()
                locationRequestInFlight = true
                locationLauncher.launch(arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION))
            }
            StartupPermission.QA_LOCAL_NETWORK -> {
                preferences.edit().putBoolean(QA_LOCAL_NETWORK_REQUESTED, true).apply()
                localNetworkRequestInFlight = true
                localNetworkLauncher.launch(QA_LOCAL_NETWORK_PERMISSION)
            }
            null -> Unit
        }
    }
    LaunchedEffect(foreground, voiceRequested, microphoneRequestInFlight) {
        if (foreground && voiceRequested && !microphoneRequestInFlight) {
            voiceRequested = false
            if (voiceController.hasRecordingPermission()) voiceController.start(currentLanguage.speechTag())
            else message(context.localizedFor(currentLanguage).getString(R.string.perm_mic_unavailable))
        }
    }
    LaunchedEffect(lifecycle, locationController, headingController) {
        withContext(Dispatchers.Main.immediate) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                // Start heading sensing immediately on entering the foreground and keep feeding
                // permitted location fixes into true-north declination correction.
                collectLocatedHeading(
                    locations = locationController.state,
                    nowNanos = android.os.SystemClock::elapsedRealtimeNanos,
                    updateLocation = headingController::updateLocation,
                    startHeading = headingController::start,
                    stopHeading = headingController::stop,
                    retryHeadingIfInactive = headingController::retryIfInactive,
                )
            }
        }
    }
    LaunchedEffect(location.fix, map.ready, locateRequested, foreground, allowInitialCenter) {
        val fix = location.fix
        if (foreground && map.ready && fix != null && (locateRequested || (allowInitialCenter && !initialLocationCentered))) {
            map.moveTo(fix.latitude, fix.longitude, maxOf(map.camera.zoom, 15.0))
            initialLocationCentered = true
            locateRequested = false
        }
    }
    LaunchedEffect(location.status) {
        when (location.status) {
            LocationStatus.TIMED_OUT -> {
                val report = if (locateRequested) message else backgroundMessage
                locateRequested = false
                report(context.localizedFor(currentLanguage).getString(R.string.location_timed_out))
            }
            LocationStatus.DISABLED -> (if (locateRequested) message else backgroundMessage)(context.localizedFor(currentLanguage).getString(R.string.location_disabled))
            LocationStatus.UNAVAILABLE -> {
                val report = if (locateRequested) message else backgroundMessage
                locateRequested = false
                report(context.localizedFor(currentLanguage).getString(R.string.location_unavailable))
            }
            else -> Unit
        }
    }
    LaunchedEffect(voice.status, voice.transcript, voice.error) {
        when (voice.status) {
            VoiceStatus.RESULT -> {
                val result = voice.transcript
                voiceController.consumeResult()
                if (result.isNotBlank()) transcript(result)
            }
            VoiceStatus.UNAVAILABLE -> {
                message(context.localizedFor(currentLanguage).getString(R.string.voice_unavailable))
                voiceController.consumeResult()
            }
            VoiceStatus.PERMISSION_REQUIRED -> {
                message(context.localizedFor(currentLanguage).getString(R.string.voice_perm_required))
                voiceController.consumeResult()
            }
            VoiceStatus.ERROR -> {
                message(voiceFailureMessage(voice.error, currentLanguage))
                voiceController.consumeResult()
            }
            else -> Unit
        }
    }

    settings?.let { target ->
        fun dismissSettings() {
            settings = null
            if (target != DeviceSettings.MICROPHONE_PERMISSION) locateRequested = false
        }
        AlertDialog(
            onDismissRequest = ::dismissSettings,
            title = { Text(lycorisString(R.string.perm_settings_title, language)) },
            text = { Text(when (target) {
                DeviceSettings.LOCATION_PERMISSION -> lycorisString(R.string.perm_location_body, language)
                DeviceSettings.LOCATION_SERVICE -> lycorisString(R.string.perm_location_service_body, language)
                DeviceSettings.MICROPHONE_PERMISSION -> lycorisString(R.string.perm_microphone_body, language)
            }) },
            confirmButton = { TextButton(onClick = {
                settings = null
                val intent = if (target == DeviceSettings.LOCATION_SERVICE) Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS)
                else Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
                if (activity == null) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                runCatching { context.startActivity(intent) }.onFailure {
                    message(context.localizedFor(currentLanguage).getString(R.string.perm_settings_failed))
                }
            }) { Text(lycorisString(R.string.perm_open_settings, language)) } },
            dismissButton = { TextButton(onClick = ::dismissSettings) { Text(lycorisString(R.string.action_cancel, language)) } },
        )
    }

    return DeviceActions(location, headingController.state, voice,
        onLocate = locate@{
            if (locationRequestInFlight || microphoneRequestInFlight || localNetworkRequestInFlight || settings != null) return@locate
            locateRequested = true
            when {
                locationController.currentPermission() == LocationPermission.NONE -> {
                    val canRequest = !preferences.getBoolean("location-requested", false) || activity?.let {
                        ActivityCompat.shouldShowRequestPermissionRationale(it, Manifest.permission.ACCESS_COARSE_LOCATION) ||
                            ActivityCompat.shouldShowRequestPermissionRationale(it, Manifest.permission.ACCESS_FINE_LOCATION)
                    } == true
                    if (canRequest && !locationRequestInFlight) {
                        preferences.edit().putBoolean("location-requested", true).apply()
                        locationRequestInFlight = true
                        locationLauncher.launch(arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION))
                    } else if (!locationRequestInFlight) settings = DeviceSettings.LOCATION_PERMISSION
                }
                locationController.state.value.status == LocationStatus.DISABLED -> settings = DeviceSettings.LOCATION_SERVICE
                else -> locationController.start()
            }
        },
        onVoice = voice@{
            if (locationRequestInFlight || microphoneRequestInFlight || localNetworkRequestInFlight || settings != null) return@voice
            if (voiceController.state.value.isActive) {
                voiceRequested = false
                voiceController.cancel()
            } else if (!voiceController.isOnDeviceAvailable()) {
                voiceController.start(currentLanguage.speechTag())
            } else if (voiceController.hasRecordingPermission()) {
                voiceController.start(currentLanguage.speechTag())
            } else if (!microphoneRequestInFlight) {
                val canRequest = !preferences.getBoolean("microphone-requested", false) || activity?.let {
                    ActivityCompat.shouldShowRequestPermissionRationale(it, Manifest.permission.RECORD_AUDIO)
                } == true
                if (canRequest) {
                    preferences.edit().putBoolean("microphone-requested", true).apply()
                    voiceRequested = true
                    microphoneRequestInFlight = true
                    microphoneLauncher.launch(Manifest.permission.RECORD_AUDIO)
                } else settings = DeviceSettings.MICROPHONE_PERMISSION
            }
        },
        cancelVoice = { voiceRequested = false; voiceController.cancel() },
    )
}

private fun Context.deviceActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.takeIf { it !== this }?.deviceActivity()
    else -> null
}
private fun Language.deviceText(chinese: String, english: String): String = if (this == Language.ZH) chinese else english
private fun Language.speechTag(): String = if (this == Language.ZH) "zh-CN" else "en-US"

internal fun voiceFailureMessage(error: VoiceError?, language: Language): String = when (error) {
    VoiceError.NO_SPEECH, VoiceError.NO_MATCH -> language.deviceText("没有识别到语音，请再试一次或输入文字。", "No speech was recognized. Try again or type your search.")
    VoiceError.LANGUAGE_UNAVAILABLE -> language.deviceText("设备尚未提供此语言的离线语音识别，请使用文字搜索。", "On-device recognition for this language is unavailable. Use text search.")
    VoiceError.TIMED_OUT -> language.deviceText("语音输入超时，请重试。", "Speech input timed out. Please try again.")
    VoiceError.PERMISSION -> language.deviceText("麦克风权限不可用，请检查系统设置。", "Microphone access is unavailable. Check system settings.")
    else -> language.deviceText("暂时无法使用语音输入，请重试或输入文字。", "Speech input is unavailable right now. Retry or type your search.")
}
