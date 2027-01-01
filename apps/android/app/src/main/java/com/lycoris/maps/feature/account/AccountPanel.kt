package com.lycoris.maps.feature.account

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lycoris.maps.R
import com.lycoris.maps.core.data.AccountRepository
import com.lycoris.maps.core.data.DeleteAccountOutcome
import com.lycoris.maps.core.data.SessionIdentity
import com.lycoris.maps.core.data.isRegistrableUsername
import com.lycoris.maps.core.data.validEmailAddress
import com.lycoris.maps.core.data.validRegistrationPassword
import com.lycoris.maps.core.designsystem.LycorisTextStyles
import com.lycoris.maps.core.designsystem.lycorisString
import com.lycoris.maps.core.media.PhotoFailure
import com.lycoris.maps.core.media.PhotoImporter
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.model.User
import com.lycoris.maps.core.network.ApiClients
import com.lycoris.maps.core.network.ApiFailure
import com.lycoris.maps.core.network.EmailCodeReceipt
import com.lycoris.maps.feature.map.groupShape
import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** The host supplies its title, close button, scrolling and insets; this is natural-height content. */
@Composable
internal fun AccountPanel(
    accounts: AccountRepository,
    clients: ApiClients,
    language: Language,
    page: AccountPage,
    onPage: (AccountPage) -> Unit,
    onSignedIn: () -> Unit,
    onClose: () -> Unit,
    onMyPlaces: () -> Unit,
    onMySubmissions: () -> Unit = {},
    verificationTimers: VerificationTimers,
) {
    val account by accounts.state.collectAsStateWithLifecycle()
    var passwordReset by remember { mutableStateOf(false) }
    var deletedOutcome by remember { mutableStateOf<DeleteAccountOutcome?>(null) }
    // Logout and account deletion clear the identity before their suspension returns. Keep their
    // navigation callbacks outside the identity-keyed form scope, while still cancelling when this whole panel closes.
    val panelScope = rememberCoroutineScope()
    val logoutAction = remember(panelScope) { AccountAction(panelScope) }
    val deleteAction = remember(panelScope) { AccountAction(panelScope) }
    val currentOnClose by rememberUpdatedState(onClose)
    val effectivePage = when {
        page.requiresSession && account.user == null -> AccountPage.LOGIN
        page == AccountPage.REGISTER && account.failure.registrationCreated -> AccountPage.LOGIN
        else -> page
    }
    LaunchedEffect(page, effectivePage, account.initialized, account.busy) {
        if (page != effectivePage && account.initialized && !account.busy) onPage(effectivePage)
    }
    LaunchedEffect(effectivePage) {
        if (effectivePage != AccountPage.DELETE_ACCOUNT) deleteAction.dismiss()
    }
    key(effectivePage, if (effectivePage.requiresSession) account.user?.publicId else "authentication", if (effectivePage.requiresSession) account.epoch else 0L) {
        val scope = rememberCoroutineScope()
        val action = remember(scope) { AccountAction(scope) }
        val keyboard = LocalSoftwareKeyboardController.current
        val focus = LocalFocusManager.current
        val currentOnPage by rememberUpdatedState(onPage)
        val currentOnSignedIn by rememberUpdatedState(onSignedIn)
        val busy = action.busy || logoutAction.busy || deleteAction.busy || account.busy
        val formIdentity = account.user?.let { SessionIdentity(clients.origin.toString(), it.publicId, account.epoch) }
        fun submit(block: suspend () -> Unit) {
            keyboard?.hide()
            focus.clearFocus()
            action.run(block)
        }
        Column(
            Modifier.fillMaxWidth().padding(start = 30.dp, end = 30.dp, top = 8.dp, bottom = 22.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            val sessionNotice = account.failure?.takeIf {
                it is ApiFailure.SessionRequired || (effectivePage == AccountPage.LOGIN && it.registrationCreated)
            }
            (action.failure ?: logoutAction.failure ?: deleteAction.failure ?: sessionNotice)?.let { failure ->
                AccountNotice(accountFailureMessage(failure, language, effectivePage), language) { action.dismiss(); logoutAction.dismiss(); deleteAction.dismiss(); accounts.dismissFailure() }
                if (effectivePage == AccountPage.REGISTER || failure.registrationCreated) {
                    failure.supportRequestId?.let { id ->
                        SelectionContainer {
                            Text(lycorisString(R.string.account_request_id, language, id), style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
            }
            action.photoFailure?.let {
                AccountNotice(lycorisString(R.string.account_photo_read_error, language), language) { action.dismiss() }
            }
            if (passwordReset && effectivePage == AccountPage.LOGIN) {
                AccountNotice(lycorisString(R.string.account_password_reset_notice, language), language) { passwordReset = false }
            }
            if (deletedOutcome != null && effectivePage == AccountPage.LOGIN) {
                val resId = if (deletedOutcome == DeleteAccountOutcome.CONFIRMED_AFTER_DISCONNECT) {
                    R.string.account_deleted_reconciled_notice
                } else {
                    R.string.account_deleted_notice
                }
                AccountNotice(lycorisString(resId, language), language) { deletedOutcome = null }
            }
            when (effectivePage) {
                AccountPage.LOGIN -> LoginForm(
                    language = language,
                    busy = busy,
                    onSubmit = { username, password -> submit {
                        passwordReset = false
                        deletedOutcome = null
                        val user = accounts.login(username, password)
                        if (accounts.identity()?.publicId == user.publicId) currentOnSignedIn()
                    } },
                    onRegister = {
                        accounts.dismissFailure()
                        passwordReset = false
                        deletedOutcome = null
                        currentOnPage(AccountPage.REGISTER)
                    },
                    onForgot = {
                        accounts.dismissFailure()
                        passwordReset = false
                        deletedOutcome = null
                        currentOnPage(AccountPage.RESET)
                    },
                    lockedUntilMs = account.loginLockedUntilMs,
                )
                AccountPage.REGISTER -> RegisterForm(
                    language = language,
                    busy = busy,
                    onSubmit = { username, nickname, email, password, code -> submit {
                        val user = accounts.register(username, nickname, email, password, code)
                        if (accounts.identity()?.publicId == user.publicId) currentOnSignedIn()
                    } },
                    onLogin = { currentOnPage(AccountPage.LOGIN) },
                    failure = action.failure,
                    timers = verificationTimers,
                    dismissFailure = action::dismiss,
                    onSendCode = { email -> accounts.sendEmailCode(email, false, if (language == Language.ZH) "zh" else "en") },
                )
                AccountPage.RESET -> RecoveryForm(
                    language = language,
                    busy = busy,
                    failure = action.failure,
                    timers = verificationTimers,
                    dismissFailure = action::dismiss,
                    onSendCode = { email -> accounts.sendEmailCode(email, true, if (language == Language.ZH) "zh" else "en") },
                    onSubmit = { email, code, password -> submit {
                        accounts.resetPassword(email, code, password)
                        passwordReset = true
                        currentOnPage(AccountPage.LOGIN)
                    } },
                    onLogin = { currentOnPage(AccountPage.LOGIN) },
                )
                AccountPage.PROFILE -> account.user?.let { user ->
                    ProfileContent(
                        user = user,
                        epoch = account.epoch,
                        accounts = accounts,
                        clients = clients,
                        language = language,
                        busy = busy,
                        action = action,
                        submissionsSupported = account.submissionsSupported,
                        onEdit = { currentOnPage(AccountPage.EDIT_PROFILE) },
                        onPassword = { currentOnPage(AccountPage.PASSWORD) },
                        onMyPlaces = onMyPlaces,
                        onMySubmissions = onMySubmissions,
                        onDeleteAccount = {
                            deleteAction.dismiss()
                            currentOnPage(AccountPage.DELETE_ACCOUNT)
                        },
                        onLogout = {
                            keyboard?.hide()
                            focus.clearFocus()
                            logoutAction.run { accounts.logout(); currentOnClose() }
                        },
                        canClearLocalSession = logoutAction.failure != null,
                        onClearLocalSession = {
                            keyboard?.hide()
                            focus.clearFocus()
                            logoutAction.run { accounts.clearLocalSession(); currentOnClose() }
                        },
                    )
                }
                AccountPage.EDIT_PROFILE -> account.user?.let { user ->
                    EditProfileForm(user, language, busy) { nickname, pronouns, signature -> submit {
                        val updated = accounts.updateProfile(nickname, pronouns, signature, expectedIdentity = formIdentity)
                        if (accounts.identity()?.publicId == updated.publicId) currentOnPage(AccountPage.PROFILE)
                    } }
                }
                AccountPage.PASSWORD -> PasswordForm(language, busy) { old, new -> submit {
                    accounts.changePassword(old, new, expectedIdentity = formIdentity)
                    currentOnPage(if (accounts.identity() == null) AccountPage.LOGIN else AccountPage.PROFILE)
                } }
                AccountPage.DELETE_ACCOUNT -> DeleteAccountForm(
                    language = language,
                    busy = busy,
                    lockedUntilMs = account.deleteAccountLockedUntilMs,
                    onSubmit = { password ->
                        keyboard?.hide()
                        focus.clearFocus()
                        deleteAction.run {
                            val outcome = accounts.deleteAccount(password, expectedIdentity = formIdentity)
                            deletedOutcome = outcome
                            currentOnPage(AccountPage.LOGIN)
                        }
                    },
                )
            }
        }
    }
}

private class AccountAction(private val scope: CoroutineScope) {
    var busy by mutableStateOf(false)
        private set
    var failure by mutableStateOf<ApiFailure?>(null)
        private set
    var photoFailure by mutableStateOf<PhotoFailure?>(null)
        private set

    fun dismiss() { failure = null; photoFailure = null }
    fun run(block: suspend () -> Unit) {
        if (busy) return
        busy = true
        dismiss()
        scope.launch {
            try {
                block()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: ApiFailure) {
                failure = error
            } catch (error: PhotoFailure) {
                photoFailure = error
            } catch (_: IOException) {
                photoFailure = PhotoFailure.Storage()
            } catch (_: SecurityException) {
                photoFailure = PhotoFailure.Unsupported()
            } finally {
                busy = false
            }
        }
    }
}

@Composable
internal fun LoginForm(
    language: Language,
    busy: Boolean,
    onSubmit: (String, String) -> Unit,
    onRegister: () -> Unit,
    onForgot: () -> Unit = {},
    lockedUntilMs: Long = 0L,
) {
    var username by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(lockedUntilMs) {
        while (lockedUntilMs > System.currentTimeMillis()) {
            now = System.currentTimeMillis()
            delay(1000)
        }
        now = System.currentTimeMillis()
    }
    val remaining = ((lockedUntilMs - now + 999) / 1000).coerceAtLeast(0L)
    val locked = remaining > 0L
    val ready = username.isNotBlank() && password.isNotEmpty() && !busy && !locked
    val buttonLabel = if (locked) lycorisString(R.string.account_try_again_in, language, remaining)
    else lycorisString(R.string.account_log_in, language)
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        AccountField(username, { username = it }, lycorisString(R.string.account_username_or_email, language), enabled = !busy, keyboardType = KeyboardType.Email)
        AccountField(
            password, { password = it }, lycorisString(R.string.account_password, language),
            enabled = !busy, password = true, language = language,
            imeAction = ImeAction.Done, onDone = { if (ready) onSubmit(username, password) },
        )
        AccountButton(buttonLabel, busy, ready) { onSubmit(username, password) }
        TextButton(onClick = onForgot, enabled = !busy, modifier = Modifier.fillMaxWidth()) {
            Text(lycorisString(R.string.account_forgot_password, language))
        }
        TextButton(onClick = onRegister, enabled = !busy, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
            Text(lycorisString(R.string.account_create_account, language), textAlign = TextAlign.Center)
        }
    }
}

@Composable
internal fun RegisterForm(
    language: Language,
    busy: Boolean,
    onSubmit: (String, String, String, String, String) -> Unit,
    onLogin: () -> Unit,
    failure: ApiFailure? = null,
    timers: VerificationTimers = remember { VerificationTimers() },
    dismissFailure: () -> Unit = {},
    onSendCode: suspend (String) -> EmailCodeReceipt,
) {
    var username by remember { mutableStateOf("Lycoris_" + UUID.randomUUID().toString().replace("-", "").take(12)) }
    var nickname by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    val usernameRejected = !isRegistrableUsername(username)
    var showCredentials by remember { mutableStateOf(false) }
    val usernameFocus = remember { FocusRequester() }
    val passwordFocus = remember { FocusRequester() }
    val failureCode = (failure as? ApiFailure.Http)?.serviceCode
    LaunchedEffect(failure, busy) {
        if (busy) return@LaunchedEffect
        when (failureCode) {
            4002 -> {
                // Only the email conflict spends the code. A username conflict can reuse it.
                showCredentials = false
                code = ""
                password = ""
            }
            4005, 4008 -> if (showCredentials) usernameFocus.requestFocus()
            4007 -> if (showCredentials) passwordFocus.requestFocus()
        }
    }
    LaunchedEffect(code, showCredentials) {
        if (code.length == 6 && showCredentials) passwordFocus.requestFocus()
    }
    val ready = showCredentials && validEmailAddress(email) && code.length == 6 && username.isNotBlank() && !usernameRejected && failureCode != 4008 &&
        validRegistrationPassword(password) && !busy
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        val codeBlocked = EmailCodeField(
            email, {
                if (it.trim().lowercase() != email.trim().lowercase()) {
                    showCredentials = false
                    password = ""
                }
                email = it
            }, code, {
                code = it
                if (it.length == 6 && validEmailAddress(email)) showCredentials = true
            }, language, busy, failure, timers, dismissFailure, onSendCode,
        )
        if (showCredentials) {
            AccountField(
                username, { username = it; dismissFailure() }, lycorisString(R.string.account_username, language),
                enabled = !busy && !codeBlocked, isError = usernameRejected || failureCode == 4008,
                modifier = Modifier.focusRequester(usernameFocus),
                supportingText = if (usernameRejected) language.usernameRule() else lycorisString(R.string.account_suggested_name, language),
            )
            AccountField(
                nickname, { nickname = it; dismissFailure() }, lycorisString(R.string.account_display_name_optional, language),
                enabled = !busy && !codeBlocked, capitalization = KeyboardCapitalization.Words,
            )
            AccountField(
                password, { password = it; dismissFailure() }, lycorisString(R.string.account_password, language),
                enabled = !busy && !codeBlocked, password = true, language = language,
                isError = password.isNotEmpty() && !validRegistrationPassword(password),
                supportingText = language.registrationPasswordRule(),
                modifier = Modifier.focusRequester(passwordFocus),
                imeAction = ImeAction.Done,
                onDone = { if (ready && !codeBlocked) onSubmit(username, nickname, email, password, code) },
            )
        } else {
            Text(lycorisString(R.string.account_code_first, language), style = MaterialTheme.typography.bodySmall)
        }
        AccountButton(lycorisString(R.string.account_register, language), busy, ready && !codeBlocked) { onSubmit(username, nickname, email, password, code) }
        TextButton(onClick = onLogin, enabled = !busy, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
            Text(lycorisString(R.string.account_already_have_account, language), textAlign = TextAlign.Center)
        }
    }
}

@Composable
private fun EmailCodeField(
    email: String,
    onEmail: (String) -> Unit,
    code: String,
    onCode: (String) -> Unit,
    language: Language,
    busy: Boolean,
    failure: ApiFailure?,
    timers: VerificationTimers,
    dismissFailure: () -> Unit,
    send: suspend (String) -> EmailCodeReceipt,
): Boolean {
    val scope = rememberCoroutineScope()
    val recipient = email.trim().lowercase()
    val valid = validEmailAddress(recipient)
    val emailFocus = remember { FocusRequester() }
    val codeFocus = remember { FocusRequester() }
    val deadline = timers[recipient]
    var sending by remember { mutableStateOf(false) }
    var sendError by remember(recipient) { mutableStateOf<ApiFailure?>(null) }
    var expiresAt by remember(recipient) { mutableLongStateOf(0L) }
    var now by remember(recipient) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(failure, busy) {
        if (!busy && failure is ApiFailure.Http) {
            when (failure.serviceCode) {
                40021 -> {
                    onCode("")
                    codeFocus.requestFocus()
                }
                42931 -> timers.afterFailure(recipient, failure, System.currentTimeMillis())
                4002 -> {
                    sendError = null
                    expiresAt = 0L
                    emailFocus.requestFocus()
                }
            }
        }
    }
    LaunchedEffect(expiresAt) {
        if (expiresAt > 0) codeFocus.requestFocus()
    }
    val until = deadline?.resendAt ?: 0L
    LaunchedEffect(recipient, until, expiresAt) {
        now = System.currentTimeMillis()
        while (maxOf(until, expiresAt) > now) {
            delay(1000)
            now = System.currentTimeMillis()
        }
    }
    val locked = (deadline?.lockedUntil ?: 0L) > now
    val remaining = ((until - now + 999) / 1000).coerceAtLeast(0L)
    val validity = ((expiresAt - now + 999) / 1000).coerceAtLeast(0L)
    var editingEmail by remember { mutableStateOf(false) }
    val invalid = !editingEmail && recipient.isNotEmpty() && !valid
    AccountField(
        email, {
            onEmail(it)
            if (it.trim().lowercase() != recipient) onCode("")
            dismissFailure()
        }, lycorisString(R.string.account_email, language), enabled = !busy && !sending,
        keyboardType = KeyboardType.Email, isError = invalid,
        modifier = Modifier.focusRequester(emailFocus).onFocusChanged { editingEmail = it.isFocused },
        supportingText = if (invalid) accountFailureMessage(ApiFailure.InvalidInput("email"), language, AccountPage.RESET) else null,
    )
    AccountField(
        code, { onCode(it.filter { c -> c in '0'..'9' }.take(6)); dismissFailure() },
        lycorisString(R.string.account_verification_code, language), modifier = Modifier.focusRequester(codeFocus),
        enabled = !busy && !sending && !locked && valid, keyboardType = KeyboardType.Number,
    )
    OutlinedButton(
        onClick = {
            if (!sending) {
                sending = true
                sendError = null
                dismissFailure()
                scope.launch {
                    try {
                        val receipt = send(recipient)
                        now = System.currentTimeMillis()
                        timers.remember(recipient, receipt.retryAfterSeconds, false, now)
                        expiresAt = now + receipt.expiresInSeconds * 1000L
                        onCode("")
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (error: ApiFailure) {
                        sendError = error
                        now = System.currentTimeMillis()
                        timers.afterFailure(recipient, error, now)
                    } finally {
                        sending = false
                    }
                }
            }
        },
        enabled = !busy && !sending && remaining == 0L && valid,
        modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp),
        shape = RoundedCornerShape(22.dp),
    ) {
        Text(
            if (remaining > 0) lycorisString(R.string.account_resend_in, language, remaining)
            else if (sending) lycorisString(R.string.account_sending, language)
            else lycorisString(R.string.account_send_code, language),
        )
    }
    sendError?.let { error ->
        Text(
            accountFailureMessage(error, language, AccountPage.RESET),
            Modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = MaterialTheme.colorScheme.error,
        )
        error.supportRequestId?.let { id ->
            SelectionContainer {
                Text(lycorisString(R.string.account_request_id, language, id), style = MaterialTheme.typography.bodySmall)
            }
        }
    }
    if (expiresAt > 0 && !locked && sendError == null) {
        Text(
            if (validity > 0) lycorisString(R.string.account_code_sent, language, validity / 60, validity % 60)
            else lycorisString(R.string.account_code_expired, language),
            style = MaterialTheme.typography.bodySmall,
        )
    }
    return sending || locked
}

@Composable
private fun RecoveryForm(
    language: Language,
    busy: Boolean,
    failure: ApiFailure?,
    timers: VerificationTimers,
    dismissFailure: () -> Unit,
    onSendCode: suspend (String) -> EmailCodeReceipt,
    onSubmit: (String, String, String) -> Unit,
    onLogin: () -> Unit,
) {
    var email by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var confirmation by remember { mutableStateOf("") }
    val codeBlocked = EmailCodeField(
        email, {
            if (it.trim().lowercase() != email.trim().lowercase()) { password = ""; confirmation = "" }
            email = it
        }, code, { code = it },
        language, busy, failure, timers, dismissFailure, onSendCode,
    )
    AccountField(password, { password = it; dismissFailure() }, lycorisString(R.string.account_new_password, language), enabled = !busy, password = true, language = language)
    AccountField(confirmation, { confirmation = it; dismissFailure() }, lycorisString(R.string.account_confirm_password, language), enabled = !busy, password = true, language = language)
    AccountButton(
        lycorisString(R.string.account_reset_password, language), busy,
        !busy && !codeBlocked && validEmailAddress(email) && code.length == 6 && password.length >= 4 && password == confirmation,
    ) { onSubmit(email, code, password) }
    TextButton(onClick = onLogin, enabled = !busy, modifier = Modifier.fillMaxWidth()) {
        Text(lycorisString(R.string.account_back_to_login, language))
    }
}

@Composable
private fun ProfileContent(
    user: User,
    epoch: Long,
    accounts: AccountRepository,
    clients: ApiClients,
    language: Language,
    busy: Boolean,
    action: AccountAction,
    submissionsSupported: Boolean,
    onEdit: () -> Unit,
    onPassword: () -> Unit,
    onMyPlaces: () -> Unit,
    onMySubmissions: () -> Unit,
    onDeleteAccount: () -> Unit,
    onLogout: () -> Unit,
    canClearLocalSession: Boolean = false,
    onClearLocalSession: () -> Unit = {},
) {
    val context = LocalContext.current
    var pickerIdentity by remember { mutableStateOf<SessionIdentity?>(null) }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        val expected = pickerIdentity
        pickerIdentity = null
        if (uri != null && expected != null) action.run {
            if (accounts.identity() != expected) throw ApiFailure.SessionChanged()
            val importer = withContext(Dispatchers.IO) { PhotoImporter(context.applicationContext) }
            val photo = importer.importPhoto(uri)
            try {
                val file = withContext(Dispatchers.IO) { importer.files.verify(photo) }
                accounts.uploadAvatar(file, photo.mimeType, expectedIdentity = expected)
            } finally {
                withContext(NonCancellable + Dispatchers.IO) { importer.files.delete(photo) }
            }
        }
    }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
        AccountAvatar(user, epoch, clients, language, Modifier.size(72.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(user.displayName, style = MaterialTheme.typography.titleLarge)
            user.email?.takeIf { it.isNotBlank() }?.let {
                Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
    TextButton(
        onClick = {
            pickerIdentity = accounts.identity()
            launcher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
        },
        enabled = !busy,
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
    ) {
        if (busy) CircularProgressIndicator(Modifier.padding(end = 10.dp).size(18.dp), strokeWidth = 2.dp)
        Text(lycorisString(R.string.account_change_avatar, language), textAlign = TextAlign.Center)
    }
    val rows = buildList {
        add(lycorisString(R.string.account_edit_profile, language) to onEdit)
        add(lycorisString(R.string.account_change_password, language) to onPassword)
        add(lycorisString(R.string.account_my_places, language) to onMyPlaces)
        if (submissionsSupported) add(lycorisString(R.string.account_my_submissions, language) to onMySubmissions)
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        rows.forEachIndexed { index, (label, callback) ->
            Row(
                Modifier.fillMaxWidth().heightIn(min = 66.dp).clip(groupShape(index, rows.size))
                    .background(MaterialTheme.colorScheme.secondaryContainer)
                    .clickable(enabled = !busy, role = Role.Button, onClick = callback).padding(horizontal = 16.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(label, Modifier.weight(1f), style = LycorisTextStyles.SettingsRow, color = MaterialTheme.colorScheme.onSecondaryContainer)
                Icon(Icons.AutoMirrored.Rounded.KeyboardArrowRight, null, Modifier.padding(start = 4.dp).size(20.dp), tint = MaterialTheme.colorScheme.primary)
            }
        }
    }
    OutlinedButton(onClick = onLogout, enabled = !busy, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp), shape = RoundedCornerShape(24.dp)) {
        Text(lycorisString(R.string.account_log_out, language), textAlign = TextAlign.Center)
    }
    if (canClearLocalSession) {
        TextButton(onClick = onClearLocalSession, enabled = !busy, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
            Text(lycorisString(R.string.account_sign_out_local, language), textAlign = TextAlign.Center)
        }
    }
    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
    TextButton(
        onClick = onDeleteAccount,
        enabled = !busy,
        colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
    ) {
        Text(lycorisString(R.string.account_delete_account, language), textAlign = TextAlign.Center)
    }
}

@Composable
private fun EditProfileForm(user: User, language: Language, busy: Boolean, onSave: (String, String, String) -> Unit) {
    var nickname by remember(user.publicId, user.nickname) { mutableStateOf(user.nickname.orEmpty()) }
    var pronouns by remember(user.publicId, user.pronouns) { mutableStateOf(user.pronouns.orEmpty()) }
    var signature by remember(user.publicId, user.signature) { mutableStateOf(user.signature.orEmpty()) }
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        AccountField(nickname, { nickname = it }, lycorisString(R.string.account_display_name, language), enabled = !busy, capitalization = KeyboardCapitalization.Words)
        AccountField(pronouns, { pronouns = it }, lycorisString(R.string.account_pronouns, language), enabled = !busy)
        AccountField(
            signature, { signature = it }, lycorisString(R.string.account_bio, language),
            enabled = !busy, singleLine = false, capitalization = KeyboardCapitalization.Sentences,
            imeAction = ImeAction.Done, onDone = { if (!busy) onSave(nickname, pronouns, signature) },
        )
        AccountButton(lycorisString(R.string.account_save, language), busy, !busy) { onSave(nickname, pronouns, signature) }
    }
}

@Composable
internal fun PasswordForm(language: Language, busy: Boolean, onSave: (String, String) -> Unit) {
    var old by remember { mutableStateOf("") }
    var new by remember { mutableStateOf("") }
    var confirmation by remember { mutableStateOf("") }
    val mismatch = confirmation.isNotEmpty() && new != confirmation
    val ready = old.isNotEmpty() && new.isNotEmpty() && new == confirmation && !busy
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        AccountField(old, { old = it }, lycorisString(R.string.account_current_password, language), enabled = !busy, password = true, language = language)
        AccountField(new, { new = it }, lycorisString(R.string.account_new_password, language), enabled = !busy, password = true, language = language)
        AccountField(
            confirmation, { confirmation = it }, lycorisString(R.string.account_confirm_new_password, language),
            enabled = !busy, password = true, language = language, isError = mismatch,
            imeAction = ImeAction.Done, onDone = { if (ready) onSave(old, new) },
        )
        if (mismatch) Text(lycorisString(R.string.account_password_mismatch, language), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium)
        AccountButton(lycorisString(R.string.account_change_password, language), busy, ready) { onSave(old, new) }
    }
}

@Composable
internal fun DeleteAccountForm(
    language: Language,
    busy: Boolean,
    lockedUntilMs: Long = 0L,
    onSubmit: (String) -> Unit,
) {
    var password by remember { mutableStateOf("") }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(lockedUntilMs) {
        while (lockedUntilMs > System.currentTimeMillis()) {
            now = System.currentTimeMillis()
            delay(1000)
        }
        now = System.currentTimeMillis()
    }
    val remaining = ((lockedUntilMs - now + 999) / 1000).coerceAtLeast(0L)
    val locked = remaining > 0L
    val ready = password.isNotEmpty() && !busy && !locked
    val buttonLabel = when {
        locked -> lycorisString(R.string.account_try_again_in, language, remaining)
        busy -> lycorisString(R.string.account_deleting, language)
        else -> lycorisString(R.string.account_delete_permanently, language)
    }
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = MaterialTheme.colorScheme.errorContainer,
        ) {
            Column(
                Modifier.fillMaxWidth().padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    lycorisString(R.string.account_delete_warning_title, language),
                    style = MaterialTheme.typography.titleSmall,
                    color = MaterialTheme.colorScheme.onErrorContainer,
                )
                Text(
                    "• ${lycorisString(R.string.account_delete_warning_erased, language)}",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onErrorContainer,
                )
                Text(
                    "• ${lycorisString(R.string.account_delete_warning_kept, language)}",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onErrorContainer,
                )
            }
        }
        AccountField(
            password,
            { password = it },
            lycorisString(R.string.account_current_password, language),
            enabled = !busy && !locked,
            password = true,
            language = language,
            imeAction = ImeAction.Done,
            onDone = {
                if (ready) {
                    val value = password
                    password = ""
                    onSubmit(value)
                }
            },
        )
        Button(
            onClick = {
                val value = password
                password = ""
                onSubmit(value)
            },
            enabled = ready,
            colors = ButtonDefaults.buttonColors(
                containerColor = MaterialTheme.colorScheme.error,
                contentColor = MaterialTheme.colorScheme.onError,
            ),
            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
            shape = RoundedCornerShape(24.dp),
        ) {
            if (busy) CircularProgressIndicator(
                Modifier.padding(end = 10.dp).size(18.dp),
                strokeWidth = 2.dp,
                color = MaterialTheme.colorScheme.onError,
            )
            Text(buttonLabel, textAlign = TextAlign.Center)
        }
    }
}

@Composable
private fun AccountField(
    value: String,
    onValue: (String) -> Unit,
    label: String,
    enabled: Boolean,
    password: Boolean = false,
    language: Language = Language.EN,
    keyboardType: KeyboardType = KeyboardType.Text,
    capitalization: KeyboardCapitalization = KeyboardCapitalization.None,
    imeAction: ImeAction = ImeAction.Next,
    singleLine: Boolean = true,
    isError: Boolean = false,
    modifier: Modifier = Modifier,
    /** Shown below the field and announced as it appears, so a disabled action has a stated reason. */
    supportingText: String? = null,
    onDone: () -> Unit = {},
) {
    var revealed by remember { mutableStateOf(false) }
    val focus = LocalFocusManager.current
    val hideDesc = lycorisString(R.string.account_hide_password, language)
    val showDesc = lycorisString(R.string.account_show_password, language)
    OutlinedTextField(
        value = value,
        onValueChange = onValue,
        modifier = modifier.fillMaxWidth().heightIn(min = 60.dp),
        enabled = enabled,
        label = { Text(label) },
        supportingText = supportingText?.let { text ->
            { Text(text, Modifier.semantics { liveRegion = LiveRegionMode.Polite }) }
        },
        shape = RoundedCornerShape(16.dp),
        singleLine = singleLine,
        minLines = if (singleLine) 1 else 3,
        maxLines = if (singleLine) 1 else 5,
        isError = isError,
        visualTransformation = if (password && !revealed) PasswordVisualTransformation() else VisualTransformation.None,
        keyboardOptions = KeyboardOptions(
            capitalization = capitalization,
            autoCorrectEnabled = !password && keyboardType == KeyboardType.Text && capitalization != KeyboardCapitalization.None,
            keyboardType = if (password) KeyboardType.Password else keyboardType,
            imeAction = imeAction,
        ),
        keyboardActions = KeyboardActions(onNext = { focus.moveFocus(androidx.compose.ui.focus.FocusDirection.Next) }, onDone = { onDone() }),
        trailingIcon = if (password) ({
            IconButton(onClick = { revealed = !revealed }, enabled = enabled, modifier = Modifier.size(48.dp)) {
                Icon(if (revealed) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility, if (revealed) hideDesc else showDesc)
            }
        }) else null,
    )
}

@Composable
private fun AccountButton(label: String, busy: Boolean, enabled: Boolean, onClick: () -> Unit) {
    Button(onClick = onClick, enabled = enabled, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp), shape = RoundedCornerShape(24.dp)) {
        if (busy) CircularProgressIndicator(Modifier.padding(end = 10.dp).size(18.dp), strokeWidth = 2.dp)
        Text(label, textAlign = TextAlign.Center)
    }
}

@Composable
private fun AccountNotice(message: String, language: Language, onDismiss: () -> Unit) {
    Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.errorContainer) {
        Row(Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite }, verticalAlignment = Alignment.CenterVertically) {
            Text(message, Modifier.weight(1f).padding(start = 16.dp, top = 12.dp, bottom = 12.dp), color = MaterialTheme.colorScheme.onErrorContainer, style = MaterialTheme.typography.bodyMedium)
            IconButton(onDismiss, Modifier.size(48.dp)) { Icon(Icons.Rounded.Close, lycorisString(R.string.action_dismiss_message, language)) }
        }
    }
}
