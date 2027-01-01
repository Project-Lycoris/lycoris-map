package com.lycoris.maps.feature.account

import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.network.ApiFailure
import org.junit.Assert.*
import org.junit.Test

class AccountPresentationTest {
    @Test fun onlyCommittedRegistrationGoesToLoginWithDefiniteNotice() {
        val confirmed = listOf(ApiFailure.Http(503, 50323), ApiFailure.RegistrationCreated(null))
        for (failure in confirmed) {
            assertTrue(failure.registrationCreated)
            assertTrue(accountFailureMessage(failure, Language.ZH, AccountPage.LOGIN).contains("账号已创建"))
            assertTrue(accountFailureMessage(failure, Language.EN, AccountPage.LOGIN).contains("Sign in with"))
        }
        val uncertain = listOf(ApiFailure.Http(503, 503), ApiFailure.InvalidResponse(), ApiFailure.Network(true))
        for (failure in uncertain) {
            assertFalse(failure.registrationCreated)
            assertFalse(accountFailureMessage(failure, Language.ZH, AccountPage.REGISTER).contains("账号已创建"))
        }
        assertFalse(ApiFailure.Http(400, 4002).registrationCreated)
        assertFalse(ApiFailure.Http(503, 50321).registrationCreated)
    }

    @Test fun registrationShowsOnlyCanonicalRequestIds() {
        val id = "01893a62-94ae-44f9-9202-29a810f572e2"
        assertEquals(id, ApiFailure.Http(400, 4007, requestId = id).supportRequestId)
        assertEquals(id, ApiFailure.RegistrationCreated(id).supportRequestId)
        for (invalid in listOf("bad", "0-0-0-0-0", "$id extra", "r$id", "test@example.com", id.drop(1))) {
            assertNull(ApiFailure.Http(500, requestId = invalid).supportRequestId)
        }
    }

    @Test fun ambiguousRegistrationExplainsPossibleCreationWithoutBlindRetry() {
        val network = accountFailureMessage(ApiFailure.Network(false), Language.EN, AccountPage.REGISTER)
        val service = accountFailureMessage(ApiFailure.Http(503), Language.ZH, AccountPage.REGISTER)
        assertTrue(network.contains("try signing in before registering again"))
        assertTrue(service.contains("账号可能已创建"))
    }

    @Test fun unsafeServiceTextIsNeverDisplayed() {
        val text = accountFailureMessage(ApiFailure.Http(500, serviceMessage = "private/raw/body"), Language.EN, AccountPage.LOGIN)
        assertFalse(text.contains("private/raw/body"))
    }

    @Test fun usernameRuleIsExplainedRatherThanCalledADuplicate() {
        val server = accountFailureMessage(ApiFailure.Http(400, serviceCode = 4005), Language.ZH, AccountPage.REGISTER)
        val local = accountFailureMessage(ApiFailure.InvalidInput("usernameAt"), Language.EN, AccountPage.REGISTER)
        assertEquals("用户名不能包含 @。", server)
        assertEquals("Usernames can't contain @.", local)
    }

    @Test fun rateLimitedPasswordChangeIsNotReportedAsUncertain() {
        val text = accountFailureMessage(ApiFailure.Http(429, serviceCode = 42934, retryAfterSeconds = 900), Language.EN, AccountPage.PASSWORD)
        assertEquals("Too many attempts. Please try again later.", text)
    }

    @Test fun avatarInitialsKeepUnicodeCodePointsWhole() {
        assertEquals("温", initials("温晓"))
        assertEquals("NS", initials("Nora Smith"))
        assertEquals("🌷", initials("🌷Nora"))
        assertEquals("L", initials("  "))
    }

    @Test fun accountDeletionErrorCodesAreLocalizedClearly() {
        assertEquals(
            "当前密码错误，请重试。",
            accountFailureMessage(ApiFailure.Http(400, serviceCode = 4006), Language.ZH, AccountPage.DELETE_ACCOUNT),
        )
        assertEquals(
            "Admin accounts cannot be self-deleted.",
            accountFailureMessage(ApiFailure.Http(403, serviceCode = 4031), Language.EN, AccountPage.DELETE_ACCOUNT),
        )
        assertEquals(
            "Too many account deletion attempts. Try again later.",
            accountFailureMessage(ApiFailure.Http(429, serviceCode = 42935, retryAfterSeconds = 120), Language.EN, AccountPage.DELETE_ACCOUNT),
        )
        assertEquals(
            "Your session has expired. Please sign in again.",
            accountFailureMessage(ApiFailure.Http(401), Language.EN, AccountPage.DELETE_ACCOUNT),
        )
        assertEquals(
            "Your account state has changed. Refresh and try again.",
            accountFailureMessage(ApiFailure.Http(409), Language.EN, AccountPage.DELETE_ACCOUNT),
        )
        assertTrue(
            accountFailureMessage(ApiFailure.Network(true), Language.EN, AccountPage.DELETE_ACCOUNT)
                .contains("Account deletion could not be confirmed"),
        )
    }

    @Test fun emailCooldownSharedAcrossPurposesAndScopedToNormalizedAddress() {
        val timers = VerificationTimers()
        timers.afterFailure(" Me@Example.test ", ApiFailure.Http(503, 50321, retryAfterSeconds = 40), 1000L)
        assertEquals(41000L, timers["me@example.test"]?.resendAt)
        assertEquals(0L, timers["me@example.test"]?.lockedUntil)
        assertNull(timers["other@example.test"])
        timers.afterFailure("me@example.test", ApiFailure.Http(429, 42931, retryAfterSeconds = 90), 2000L)
        assertEquals(92000L, timers["me@example.test"]?.lockedUntil)
        timers.remember("other@example.test", 10, false, 93000L)
        assertNull(timers["me@example.test"])
    }
    @Test fun deliveryFailuresDelayResendingWithoutLockingVerification() {
        val timers = VerificationTimers()
        val unavailable = ApiFailure.Http(503, 50321)
        val rejected = ApiFailure.Http(400, 40023, retryAfterSeconds = 24)
        val unconfirmed = ApiFailure.Http(503, 50322, retryAfterSeconds = 43)
        timers.afterFailure("one@example.test", unavailable, 0L)
        timers.afterFailure("two@example.test", rejected, 0L)
        timers.afterFailure("three@example.test", unconfirmed, 0L)
        assertEquals(VerificationTimers.Deadline(60_000L, 0L), timers["one@example.test"])
        assertEquals(VerificationTimers.Deadline(24_000L, 0L), timers["two@example.test"])
        assertEquals(VerificationTimers.Deadline(43_000L, 0L), timers["three@example.test"])
        assertTrue(accountFailureMessage(rejected, Language.ZH, AccountPage.REGISTER).contains("核对邮箱地址"))
        assertTrue(accountFailureMessage(unconfirmed, Language.ZH, AccountPage.RESET).contains("本次新验证码无效"))
    }

    @Test fun usernameCollisionAndSignupPasswordHaveSeparateMessages() {
        assertTrue(accountFailureMessage(ApiFailure.Http(400, 4002), Language.ZH, AccountPage.REGISTER).contains("邮箱已注册"))
        assertTrue(accountFailureMessage(ApiFailure.Http(400, 4008), Language.EN, AccountPage.REGISTER).contains("reuse your current code"))
        assertTrue(accountFailureMessage(ApiFailure.Http(400, 4007), Language.ZH, AccountPage.REGISTER).contains("至少 8"))
    }
}
