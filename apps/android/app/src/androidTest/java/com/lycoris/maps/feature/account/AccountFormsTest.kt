package com.lycoris.maps.feature.account

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Surface
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.unit.dp
import com.lycoris.maps.core.designsystem.LycorisTheme
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.network.ApiFailure
import com.lycoris.maps.core.network.EmailCodeReceipt
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class AccountFormsTest {
    @get:Rule val compose = createComposeRule()

    @Test fun loginWaitsForCredentialsAndDisablesDuplicateSubmission() {
        val busy = mutableStateOf(false)
        var submitted = 0
        compose.setContent {
            LycorisTheme { Surface { Column(Modifier.padding(30.dp)) {
                LoginForm(Language.EN, busy.value, { _, _ -> submitted++; busy.value = true }, {})
            } } }
        }
        compose.onNodeWithText("Log In").assertIsNotEnabled()
        compose.onNode(hasSetTextAction() and hasText("Username or Email")).performTextInput("synthetic")
        compose.onNode(hasSetTextAction() and hasText("Password")).performTextInput("synthetic-password")
        compose.onNodeWithText("Log In").assertIsEnabled().performClick()
        compose.onNodeWithText("Log In").assertIsNotEnabled()
        compose.runOnIdle { assertEquals(1, submitted) }
    }

    @Test fun passwordIsMaskedAndNotRestoredAfterRecreation() {
        val restoration = StateRestorationTester(compose)
        restoration.setContent {
            LycorisTheme { Surface { Column(Modifier.padding(30.dp)) { LoginForm(Language.EN, false, { _, _ -> }, {}) } } }
        }
        val field = hasSetTextAction() and hasText("Password")
        compose.onNode(field).performTextInput("synthetic-secret")
        compose.onNode(field and SemanticsMatcher.keyIsDefined(SemanticsProperties.Password)).assertExists()
        restoration.emulateSavedInstanceStateRestore()
        assertEquals("", compose.onNode(field).fetchSemanticsNode().config[SemanticsProperties.EditableText].text)
    }

    @Test fun changingPasswordRequiresMatchingConfirmation() {
        var submitted = 0
        compose.setContent {
            LycorisTheme { Surface { Column(Modifier.padding(30.dp)) { PasswordForm(Language.EN, false) { _, _ -> submitted++ } } } }
        }
        compose.onNode(hasSetTextAction() and hasText("Current Password")).performTextInput("old-synthetic")
        compose.onNode(hasSetTextAction() and hasText("New Password")).performTextInput("new-synthetic")
        compose.onNode(hasSetTextAction() and hasText("Confirm New Password")).performTextInput("different")
        compose.onNodeWithText("Change Password").assertIsNotEnabled()
        compose.onNodeWithText("The new passwords do not match.").assertExists()
        compose.runOnIdle { assertEquals(0, submitted) }
    }

    @Test fun registrationCanReturnToLoginWithChineseLabels() {
        var returned = false
        compose.setContent {
            LycorisTheme { Surface { Column(Modifier.padding(30.dp)) {
                RegisterForm(Language.ZH, false, { _, _, _, _, _ -> }, { returned = true }, onSendCode = { EmailCodeReceipt(60, 600) })
            } } }
        }
        compose.onNode(hasSetTextAction() and hasText("邮箱")).assertExists()
        compose.onNodeWithText("注册").assertIsNotEnabled()
        compose.onNodeWithText("已有账号？登录").performClick()
        compose.runOnIdle { assertEquals(true, returned) }
    }

    @Test fun registrationExplainsTheUsernameRuleBeforeSubmitting() {
        var submitted = 0
        compose.setContent {
            LycorisTheme { Surface { Column(Modifier.padding(30.dp)) {
                RegisterForm(Language.EN, false, { _, _, _, _, _ -> submitted++ }, {}, onSendCode = { EmailCodeReceipt(60, 600) })
            } } }
        }
        val username = hasSetTextAction() and hasText("Username")
        compose.onNode(username).assertDoesNotExist()
        compose.onNode(hasSetTextAction() and hasText("Email")).performTextInput("new@example.test")
        compose.onNode(hasSetTextAction() and hasText("Verification Code")).performTextInput("123456")
        compose.onNode(username).performTextReplacement("victim@example.test")
        compose.onNode(hasSetTextAction() and hasText("Password")).performTextInput("new-password")
        compose.onNodeWithText("Usernames can't contain @.").assertExists()
        compose.onNodeWithText("Register").assertIsNotEnabled()
        compose.onNode(username).performTextReplacement("victim")
        compose.onNodeWithText("Usernames can't contain @.").assertDoesNotExist()
        compose.onNodeWithText("Register").assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(1, submitted) }
    }

    @Test fun sendUsesReceiptAndFocusesCodeBeforeShowingRegistrationFields() {
        compose.setContent {
            LycorisTheme { Surface { Column {
                RegisterForm(Language.EN, false, { _, _, _, _, _ -> }, {}, onSendCode = { EmailCodeReceipt(41, 180) })
            } } }
        }
        val email = hasSetTextAction() and hasText("Email")
        compose.onNode(email).performTextInput("bad@")
        compose.onNodeWithText("Send code").assertIsNotEnabled()
        compose.onNode(email).performTextReplacement("new@example.test")
        compose.onNodeWithText("Send code").performClick()
        val code = hasSetTextAction() and hasText("Verification Code")
        compose.onNode(code).assertIsFocused()
        compose.onNodeWithText("Resend in", substring = true).assertIsNotEnabled()
        compose.onNodeWithText("Code sent.", substring = true).assertExists()
        compose.onNode(code).performTextInput("123456")
        val username = compose.onNode(hasSetTextAction() and hasText("Username"))
        assertEquals(true, username.fetchSemanticsNode().config[SemanticsProperties.EditableText].text.startsWith("Lycoris_"))
        val password = compose.onNode(hasSetTextAction() and hasText("Password"))
        password.performTextInput("1234567")
        compose.onNodeWithText("Register").assertIsNotEnabled()
        password.performTextReplacement("12345678")
        compose.onNodeWithText("Register").assertIsEnabled()
    }

    @Test fun emailConflictClearsTheConsumedCodeAndReturnsFocusToEmail() {
        val failure = mutableStateOf<ApiFailure?>(null)
        compose.setContent {
            LycorisTheme { Surface { Column {
                RegisterForm(
                    Language.EN, false, { _, _, _, _, _ -> failure.value = ApiFailure.Http(400, 4002) }, {},
                    failure = failure.value, onSendCode = { EmailCodeReceipt(41, 180) },
                )
            } } }
        }
        val email = compose.onNode(hasSetTextAction() and hasText("Email"))
        val code = compose.onNode(hasSetTextAction() and hasText("Verification Code"))
        val password = compose.onNode(hasSetTextAction() and hasText("Password"))
        email.performTextInput("used@example.test")
        compose.onNodeWithText("Send code").performClick()
        code.performTextInput("123456")
        password.performTextInput("new-password")
        compose.onNodeWithText("Register").performClick()
        email.assertIsFocused()
        password.assertDoesNotExist()
        assertEquals("", code.fetchSemanticsNode().config[SemanticsProperties.EditableText].text)
        compose.onNodeWithText("Code sent.", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Register").assertIsNotEnabled()
        compose.onNodeWithText("Resend in", substring = true).assertIsNotEnabled()
        email.performTextReplacement("new@example.test")
        compose.onNodeWithText("Send code").assertIsEnabled()
    }

    @Test fun unconfirmedResendKeepsThePreviousCodeUsableDuringCooldown() {
        compose.setContent {
            LycorisTheme { Surface { Column {
                RegisterForm(Language.EN, false, { _, _, _, _, _ -> }, {}, onSendCode = {
                    throw ApiFailure.Http(503, 50322, retryAfterSeconds = 58)
                })
            } } }
        }
        val code = compose.onNode(hasSetTextAction() and hasText("Verification Code"))
        compose.onNode(hasSetTextAction() and hasText("Email")).performTextInput("new@example.test")
        code.performTextInput("123456")
        compose.onNodeWithText("Send code").performClick()
        compose.onNodeWithText("previous unexpired code", substring = true).assertExists()
        compose.onNodeWithText("Resend in", substring = true).assertIsNotEnabled()
        assertEquals("123456", code.fetchSemanticsNode().config[SemanticsProperties.EditableText].text)
        compose.onNode(hasSetTextAction() and hasText("Password")).performTextInput("new-password")
        compose.onNodeWithText("Register").assertIsEnabled()
    }

    @Test fun conflictsAndInvalidCodesFocusTheCorrectFieldsWithoutReusingBadInput() {
        val failure = mutableStateOf<ApiFailure?>(null)
        var submissions = 0
        compose.setContent {
            LycorisTheme { Surface { Column {
                RegisterForm(
                    Language.EN, false, { _, _, _, _, _ ->
                        failure.value = ApiFailure.Http(400, if (++submissions == 1) 4008 else 40021)
                    }, {}, failure = failure.value, dismissFailure = { failure.value = null },
                    onSendCode = { EmailCodeReceipt(60, 600) },
                )
            } } }
        }
        compose.onNode(hasSetTextAction() and hasText("Email")).performTextInput("test@example.test")
        val code = compose.onNode(hasSetTextAction() and hasText("Verification Code"))
        code.performTextInput("123456")
        compose.onNode(hasSetTextAction() and hasText("Password")).performTextInput("new-password")
        val submit = compose.onNodeWithText("Register")
        submit.performClick()
        val username = compose.onNode(hasSetTextAction() and hasText("Username"))
        username.assertIsFocused()
        submit.assertIsNotEnabled()
        assertEquals("123456", code.fetchSemanticsNode().config[SemanticsProperties.EditableText].text)
        username.performTextReplacement("other-name")
        submit.assertIsEnabled().performClick()
        code.assertIsFocused()
        assertEquals("", code.fetchSemanticsNode().config[SemanticsProperties.EditableText].text)
        submit.assertIsNotEnabled()
        compose.runOnIdle { assertEquals(2, submissions) }
    }
}
