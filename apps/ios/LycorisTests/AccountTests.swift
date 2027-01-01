import Foundation
import ImageIO
import Testing

@testable import Lycoris

@MainActor
struct AccountTests {
  @Test func networkDenialExplainsRecoveryAndDoesNotInventALogin() async {
    let store = AccountStore(api: DisconnectedAccountAPI())
    #expect(
      !(await store.authenticate(
        username: "fixture", email: "", password: "fixture", register: false)))
    #expect(store.user == nil && !store.isBusy)
    #expect(
      store.message
        == String(
          appLocalized:
            "No internet connection. Check your connection and allow Lycoris to use Wi-Fi or cellular data in Settings.",
          table: "Network"))
  }

  @Test func emailVerificationNormalizesAddressAndUsesPurposeBoundCode() async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    try await store.sendEmailCode(email: " User@Example.test ", reset: false)
    #expect(await api.emailFields?["email"] == "user@example.test")
    #expect(await api.emailFields?["purpose"] == "register")
    #expect(
      await store.authenticate(
        username: "fixture", email: " User@Example.test ", password: "new-password", register: true,
        verificationCode: "123456"))
    #expect(await api.loginFields?["verificationCode"] == "123456")
    #expect(await api.loginFields?["email"] == "user@example.test")
  }

  @Test func verificationUsesServerTimingAndSharesCooldownOnlyWithTheSameEmail() async throws {
    let api = AccountFixture()
    await api.setCodeResponse(#"{"code":0,"data":{"retryAfterSeconds":23,"expiresInSeconds":180}}"#)
    let store = AccountStore(api: api)
    let started = Date()
    let expiry = try await store.sendEmailCode(email: "Test@example.test", reset: false)
    let completed = Date()
    let limits = store.verificationTiming(for: " TEST@example.test ")
    #expect(expiry >= started.addingTimeInterval(180))
    #expect(expiry <= completed.addingTimeInterval(180))
    #expect(limits.resendAt >= started.addingTimeInterval(23))
    #expect(limits.resendAt <= completed.addingTimeInterval(23))
    #expect(limits.lockedUntil == .distantPast)
    do {
      try await store.sendEmailCode(email: "test@EXAMPLE.TEST", reset: true)
      Issue.record("Registration and password recovery must share the cooldown")
    } catch let failure as AccountFailure {
      #expect(failure.code == 42932)
    }
    #expect(await api.emailFields?["purpose"] == "register")
    try await store.sendEmailCode(email: "another@example.test", reset: true)
    #expect(await api.emailFields?["purpose"] == "reset_password")
    #expect(store.verificationTiming(for: "test@example.test").resendAt == limits.resendAt)
  }

  @Test(arguments: [
    AccountFailure(status: 503, code: 50321, retryAfterSeconds: 12),
    AccountFailure(status: 400, code: 40023, retryAfterSeconds: 12),
    AccountFailure(status: 503, code: 50322, retryAfterSeconds: 12),
  ])
  func failedResendPreservesRegistrationAndDoesNotWriteIntoLoginFeedback(
    failure: AccountFailure
  ) async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await api.setCodeResponse(#"{"code":0,"data":{"retryAfterSeconds":0,"expiresInSeconds":180}}"#)
    try await store.sendEmailCode(email: "user@example.test", reset: false)
    await api.reject("api/auth/email-code", with: failure)
    let before = Date()
    await #expect(throws: failure) {
      try await store.sendEmailCode(email: "user@example.test", reset: false)
    }
    let timing = store.verificationTiming(for: "USER@example.test")
    #expect(timing.lockedUntil == .distantPast)
    #expect(timing.resendAt >= before.addingTimeInterval(12))
    #expect(timing.resendAt <= Date().addingTimeInterval(12))
    #expect(store.verificationTiming(for: "other@example.test").nextSendAt == .distantPast)
    #expect(store.message == nil && !store.isBusy)
    #expect(failure.message != AccountFailure(status: failure.status).message)
    if failure.code != 50321 {
      #expect(failure.message != AccountFailure(status: 503, code: 50321).message)
    }
    #expect(
      await store.authenticate(
        username: "fixture", email: "user@example.test", password: "new-password",
        register: true, verificationCode: "123456"))
    #expect(await api.loginFields?["verificationCode"] == "123456")
    #expect(await api.loginFields?["password"] == "new-password")
  }

  @Test func malformedAndErrorResponsesNeverProduceASuccessNotice() async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await api.setCodeResponse("<!DOCTYPE html>")
    await #expect(throws: AccountFailure(status: 502)) {
      try await store.sendEmailCode(email: "user@example.test", reset: false)
    }
    #expect(store.verificationTiming(for: "user@example.test").nextSendAt == .distantPast)
    await api.setCodeResponse(#"{"code":50321,"data":{"retryAfterSeconds":15}}"#)
    await #expect(throws: AccountFailure(status: 503, code: 50321, retryAfterSeconds: 15)) {
      try await store.sendEmailCode(email: "user@example.test", reset: false)
    }
    await api.setCodeResponse(#"{"code":50322,"data":{"retryAfterSeconds":8}}"#)
    await #expect(throws: AccountFailure(status: 503, code: 50322, retryAfterSeconds: 8)) {
      try await store.sendEmailCode(email: "another@example.test", reset: false)
    }
    #expect(store.verificationTiming(for: "user@example.test").resendAt > Date())
  }

  @Test func registrationRulesDoNotChangeThePasswordRulesForExistingAccounts() async throws {
    #expect(AccountValidation.password("old1"))
    #expect(!AccountValidation.registrationPassword("1234567"))
    #expect(AccountValidation.registrationPassword("12345678"))
    #expect(AccountValidation.registrationPassword("😀😀😀😀"))
    #expect(AccountValidation.registrationPassword(String(repeating: "中", count: 24)))
    #expect(!AccountValidation.registrationPassword(String(repeating: "中", count: 25)))
    #expect(AccountValidation.email(" User+tag@Example.test "))
    for value in ["@", "no-domain@", "missing@tld", "a..b@x.y", "a@.host", "a b@x.y", "a@@x.y"] {
      #expect(!AccountValidation.email(value))
    }
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await #expect(throws: AccountFailure(status: 400, code: 40022)) {
      try await store.sendEmailCode(email: "wrong@", reset: false)
    }
    #expect(await api.emailFields == nil)
    #expect(
      !(await store.authenticate(
        username: "fixture", email: "user@example.test", password: "old1", register: true,
        verificationCode: "123456")))
    #expect(store.message == AccountFailure(status: 400, code: 4007).message)
    #expect(await api.loginFields == nil)
    #expect(await store.authenticate(username: "fixture", email: "", password: "old1", register: false))
  }

  @Test func changingAConflictingUsernameKeepsRegistrationCodeAndSignsIn() async {
    let api = AccountFixture()
    await api.reject("api/register", with: AccountFailure(status: 400, code: 4008))
    await api.setFailure(401)
    let store = AccountStore(api: api)
    #expect(
      !(await store.authenticate(
        username: "taken", email: "user@example.test", password: "new-password",
        register: true, verificationCode: "123456")))
    #expect(store.verificationFailure?.code == 4008 && store.user == nil)
    #expect(store.message == AccountFailure(status: 400, code: 4008).message)
    await api.clearRejection("api/register")
    await api.clearIdentityFailure()
    let username = AccountValidation.suggestedUsername()
    #expect(username.hasPrefix("Lycoris_") && AccountValidation.newUsername(username))
    #expect(
      await store.authenticate(
        username: username, email: "user@example.test", password: "new-password",
        register: true, verificationCode: "123456"))
    #expect(store.verificationFailure == nil)
    #expect(await api.loginFields?["verificationCode"] == "123456")
    #expect(store.user?.publicId == username)
  }

  @Test(arguments: [4002, 4007, 4008, 40021, 40022, 4004])
  func registrationRejectionsHaveSpecificMessagesAndNeverAcceptAPreviousSession(code: Int) async {
    let api = AccountFixture()
    let rejection = AccountFailure(status: 400, code: code, requestID: "fixture-trace")
    await api.reject("api/register", with: rejection)
    let store = AccountStore(api: api)
    #expect(
      !(await store.authenticate(
        username: "new-user", email: "new@example.test", password: "new-password",
        register: true, verificationCode: "123456")))
    #expect(store.user == nil && !store.registrationRequiresLogin)
    #expect(store.verificationFailure == rejection)
    #expect(store.message == rejection.message)
    #expect(store.verificationFailure?.rejectsEnteredCode == (code == 40021))
    if code != 4002 {
      #expect(store.message != AccountFailure(status: 400, code: 4002).message)
    }
    if code == 4004 { #expect(store.message == AccountFailure(status: 400).message) }
  }

  @Test(arguments: [40021, 50321, 50322])
  func passwordResetOnlyRejectsTheEnteredCodeAfterAnExplicitInvalidCodeResponse(code: Int) async {
    let api = AccountFixture()
    let failure = AccountFailure(
      status: code == 40021 ? 400 : 503, code: code, requestID: "reset-trace")
    await api.reject("api/auth/reset-password", with: failure)
    let store = AccountStore(api: api)
    #expect(
      !(await store.resetPassword(
        email: "user@example.test", code: "000000", password: "new-password")))
    #expect(store.verificationFailure == failure)
    #expect(store.verificationFailure?.rejectsEnteredCode == (code == 40021))
    await api.clearRejection("api/auth/reset-password")
    #expect(
      await store.resetPassword(
        email: "user@example.test", code: "123456", password: "new-password"))
    #expect(store.verificationFailure == nil)
  }

  @Test func registrationFailureEnvelopesAreNotMistakenForAnUnavailableServer() async {
    let api = AccountFixture()
    await api.configureRegistration(#"{"code":4007,"data":null}"#)
    let store = AccountStore(api: api)
    #expect(
      !(await store.authenticate(
        username: "new-user", email: "new@example.test", password: "new-password",
        register: true, verificationCode: "123456")))
    #expect(store.message == AccountFailure(status: 400, code: 4007).message)
    #expect(store.user == nil && !store.registrationRequiresLogin)
  }

  @Test func confirmedRegistrationRechecksTheSessionWithoutRepeatingThePost() async throws {
    let api = AccountFixture()
    await api.configureRegistration(
      #"{"code":0,"data":{"publicId":"account-a"}}"#, sessionFailures: [503])
    await api.hold("POST api/register")
    let store = AccountStore(api: api)
    let first = Task {
      await store.authenticate(
        username: "account-a", email: "new@example.test", password: "new-password",
        register: true, verificationCode: "123456")
    }
    try await waitFor { await api.hasPending }
    #expect(
      !(await store.authenticate(
        username: "account-a", email: "new@example.test", password: "new-password",
        register: true, verificationCode: "123456")))
    await api.release()
    #expect(await first.value)
    #expect(await api.registrationWrites == 1)
    #expect(store.user?.publicId == "account-a")
    #expect(store.message == nil && !store.registrationRequiresLogin && !store.isBusy)
  }

  @Test(arguments: [[401], [503, 503], [503, 401], [503], []])
  func confirmedRegistrationRequiresLoginWhenSessionIsMissingOrBelongsToSomeoneElse(
    sessionFailures: [Int]
  ) async {
    let api = AccountFixture()
    // Any successful /me here returns the previous account-a, never the accepted account-b.
    await api.configureRegistration(
      #"{"code":0,"data":{"publicId":"account-b"}}"#, sessionFailures: sessionFailures)
    let store = AccountStore(api: api)
    #expect(
      !(await store.authenticate(
        username: "account-b", email: "new@example.test", password: "new-password",
        register: true, verificationCode: "123456")))
    #expect(await api.registrationWrites == 1)
    #expect(store.registrationRequiresLogin && store.user == nil)
    #expect(store.message == AccountFailure.registrationLoginRequired)
    #expect(store.bookmarks.isEmpty && !store.isBusy)
  }

  @Test(arguments: [503, 50321, 50323])
  func onlyExplicitPostCommitFailureConfirmsCreation(code: Int) async {
    let api = AccountFixture()
    await api.reject("api/register", with: AccountFailure(status: 503, code: code))
    let store = AccountStore(api: api)
    #expect(
      !(await store.authenticate(
        username: "new-user", email: "new@example.test", password: "new-password",
        register: true, verificationCode: "123456")))
    #expect(store.user == nil)
    #expect(store.registrationRequiresLogin == (code == 50323))
    #expect((store.message == AccountFailure.registrationLoginRequired) == (code == 50323))
    #expect(await store.authenticate(username: "new-user", email: "", password: "new-password", register: false))
    #expect(!store.registrationRequiresLogin && store.message == nil)
  }

  @Test func recoveryInvalidatesPrivateDataAndReturnsToAnonymous() async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    await store.loadLibrary()
    #expect(!store.bookmarks.isEmpty)
    await api.setFailure(503)  // Recovery must not depend on a subsequent session read.
    #expect(
      await store.resetPassword(
        email: " User@Example.test ", code: "123456", password: "new-password"))
    #expect(await api.emailFields?["email"] == "user@example.test")
    #expect(await api.emailFields?["verificationCode"] == "123456")
    #expect(await api.emailFields?["newPassword"] == "new-password")
    #expect(store.user == nil && store.bookmarks.isEmpty && store.created.isEmpty)
    #expect(
      store.message == String(appLocalized: "Password reset. Please log in with your new password.")
    )
  }

  @Test func wrongCodeLockUsesServerDeadlineWithoutPretendingRecoverySucceeded() async {
    let api = AccountFixture()
    await api.lockVerification()
    let store = AccountStore(api: api)
    let before = Date()
    #expect(
      !(await store.resetPassword(
        email: "user@example.test", code: "000000", password: "new-password")))
    #expect(store.verificationTiming(for: "user@example.test").lockedUntil.timeIntervalSince(before) >= 3590)
    #expect(
      store.message == String(appLocalized: "Too many incorrect codes. Try again in one hour."))
  }

  private func waitFor(_ condition: () async -> Bool) async throws {
    for _ in 0..<200 {
      if await condition() { return }
      try await Task.sleep(for: .milliseconds(5))
    }
    Issue.record("Account state did not settle")
  }

  @Test func lateProfileSuccessCannotRestoreExpiredIdentity() async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    await store.loadLibrary()
    await api.hold("PATCH api/me")
    let saving = Task { await store.updateProfile(nickname: "New", pronouns: "", signature: "") }
    try await waitFor { await api.hasPending }
    await api.expireLibrary()
    await store.loadLibrary()
    #expect(store.user == nil)
    await api.release()
    #expect(await saving.value == false)
    #expect(store.user == nil && store.bookmarks.isEmpty)
  }

  @Test func oldRestoreCannotOverwriteSavedProfile() async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    await api.hold("GET api/me")
    let restoring = Task { await store.restore() }
    try await waitFor { await api.hasPending }
    #expect(await store.updateProfile(nickname: "New", pronouns: "", signature: ""))
    #expect(store.user?.nickname == "New")
    await api.release()
    await restoring.value
    #expect(store.user?.nickname == "New")
  }

  @Test func latePrivatePhotoCannotReturnAfterLogout() async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    await store.loadLibrary()
    let marker = try #require(store.bookmarks.first)
    await api.hold("GET uploads/markers/fixture.jpg")
    store.select(marker)
    try await waitFor { await api.hasPending }
    #expect(store.selectedMarker != nil)
    await store.logout()
    await api.release()
    await Task.yield()
    #expect(store.selectedMarker == nil && store.selectedPhoto == nil && store.avatar == nil)
  }

  @Test func authTransitionsCannotOverlap() async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await api.hold("POST api/login")
    let login = Task {
      await store.authenticate(username: "account-b", email: "", password: "test", register: false)
    }
    try await waitFor { await api.hasPending }
    await store.logout()
    #expect(await api.logoutWrites == 0)
    await api.release()
    #expect(await login.value)
    #expect(store.user?.publicId == "account-b")
  }

  @Test func outageKeepsIdentityButUnauthorizedClearsEveryPrivateValue() async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    await store.loadLibrary()
    #expect(store.user?.publicId == "account-a")
    #expect(store.bookmarks.count == 1)
    await api.setFailure(503)
    await store.restore()
    #expect(store.user?.publicId == "account-a")
    #expect(store.message != nil)
    await api.setFailure(401)
    await store.restore()
    #expect(store.user == nil && store.bookmarks.isEmpty && store.created.isEmpty)
    #expect(store.avatar == nil && store.selectedMarker == nil)
  }

  @Test func delayedOldBookmarksCannotReturnAfterLogoutAndLogin() async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    await store.loadLibrary()
    await api.holdFavorites()
    let read = Task { await store.loadLibrary() }
    await api.waitUntilHeld()
    await store.logout()
    #expect(store.user == nil && store.bookmarks.isEmpty)
    let success = await store.authenticate(
      username: "account-b", email: "", password: "test", register: false)
    #expect(success && store.user?.publicId == "account-b")
    await store.loadLibrary()
    await api.releaseFavorites()
    await read.value
    #expect(store.bookmarks.isEmpty)
  }

  @Test func failedLogoutDoesNotClaimAnonymous() async {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    await api.failLogout()
    await store.logout()
    #expect(store.user?.publicId == "account-a")
    #expect(
      store.message == String(appLocalized: "Logout could not be confirmed. Please try again."))
  }

  @Test func identityRecheckPreventsWriteAsAnotherAccount() async {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    await api.switchUser("account-b")
    let saved = await store.updateProfile(nickname: "Do not write", pronouns: "", signature: "")
    #expect(!saved && store.user?.publicId == "account-b")
    #expect(await api.profileWrites == 0)
  }

  @Test func emptyFavoriteResponseRefreshesListAndPasswordClearCookieExpiresSession() async {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    await store.loadLibrary()
    #expect(store.isBookmarked(1))
    await store.toggleBookmark(1)
    #expect(!store.isBookmarked(1))
    #expect(await store.changePassword(old: "old", new: "new1"))
    #expect(store.user == nil && store.bookmarks.isEmpty)
    #expect(store.message == String(appLocalized: "Password changed. Please log in again."))
  }

  @Test func loginTrimsIdentityWithoutChangingUsernameOrPasswordCase() async {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    #expect(
      await store.authenticate(
        username: "  User@Handle  ", email: "", password: "  Case Sensitive  ", register: false))
    #expect(await api.loginFields == ["username": "User@Handle", "password": "  Case Sensitive  "])
  }

  @Test func registrationRefusesEmailShapedUsernamesWithoutLeavingTheCurrentSession() async {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    #expect(
      !(await store.authenticate(
        username: "victim@example.test", email: "new@example.test", password: "new-password",
        register: true, verificationCode: "123456")))
    #expect(await api.loginFields == nil)
    #expect(store.user?.publicId == "account-a")
    #expect(store.message == String(appLocalized: "Usernames can't contain @."))
    #expect(AccountValidation.newUsername("plain-name"))
    #expect(!AccountValidation.newUsername("name@"))
  }

  @Test func serverUsernameRuleIsNotReportedAsADuplicate() async {
    let api = AccountFixture()
    await api.reject("api/register", with: AccountFailure(status: 400, code: 4005))
    let store = AccountStore(api: api)
    #expect(
      !(await store.authenticate(
        username: "fixture", email: "new@example.test", password: "new-password", register: true,
        verificationCode: "123456")))
    #expect(store.message == String(appLocalized: "Usernames can't contain @."))
  }

  @Test func rateLimitedPasswordChangeSaysNothingChangedAndKeepsTheSession() async {
    let api = AccountFixture()
    await api.reject(
      "api/me/password", with: AccountFailure(status: 429, code: 42934, retryAfterSeconds: 900))
    let store = AccountStore(api: api)
    await store.restore()
    #expect(!(await store.changePassword(old: "guess", new: "new-password")))
    #expect(store.user?.publicId == "account-a")
    #expect(store.message == String(appLocalized: "Too many attempts. Please try again later."))
  }

  @Test func bookmarkRespondsBeforePreflightAndDoesNotWaitForLibraryRefresh() async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    await store.loadLibrary()
    let marker = try #require(store.bookmarks.first)
    await api.hold("GET api/me")
    let saving = Task { await store.toggleBookmark(1) }
    try await waitFor { await api.hasPending }
    #expect(!store.isBookmarked(1) && store.bookmarks.isEmpty)
    await api.holdFavorites()
    let createdReads = await api.createdReads
    await api.release()
    await saving.value
    await api.waitUntilHeld()
    #expect(!store.isBusy && !store.isBookmarked(1))
    #expect(await api.createdReads == createdReads)
    await api.releaseFavorites(empty: true)
    await store.toggleBookmark(1, marker: marker)
    #expect(store.isBookmarked(1) && store.bookmarks.first?.id == 1)
  }

  @Test func failedBookmarkWriteRollsBackAndAccountChangeNeverWritesAsSomeoneElse() async {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    await store.loadLibrary()
    await api.rejectFavorite(503)
    await store.toggleBookmark(1)
    #expect(store.isBookmarked(1) && store.bookmarks.first?.id == 1 && store.message != nil)
    await api.switchUser("account-b")
    await store.toggleBookmark(1)
    #expect(store.user?.publicId == "account-b" && !store.isBookmarked(1))
    #expect(await api.favoriteWrites == 1)
  }

  @Test func bookmarkStatusIsReadyBeforeCreatedPlacesFinishLoading() async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await api.hold("GET api/markers/me/created")
    await store.restore()
    try await waitFor { await api.hasPending }
    #expect(store.isBookmarked(1))
    #expect(!store.bookmarkStatusLoading && store.libraryLoading)
    await api.release()
  }

  @Test func staleLibraryCannotUndoAnAcknowledgedBookmarkChange() async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    await store.loadLibrary()
    await api.holdFavorites()
    let oldRead = Task { await store.loadLibrary() }
    await api.waitUntilHeld()
    await store.toggleBookmark(1)
    await api.releaseFavorites()
    await oldRead.value
    #expect(!store.isBookmarked(1) && store.bookmarks.isEmpty)
  }

  @Test func failedRefreshKeepsSuccessfulBookmarkAndExpiryClearsIt() async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    await store.loadLibrary()
    await api.rejectFavoritesRead(503)
    await store.toggleBookmark(1)
    try await waitFor { store.libraryMessage != nil }
    #expect(!store.isBookmarked(1) && store.bookmarks.isEmpty && !store.isBusy)
    await api.setFailure(401)
    await store.restore()
    #expect(store.user == nil && !store.isBookmarked(1))
  }

  @Test func passwordAndProfileLimitsMatchRustUnits() {
    #expect(AccountValidation.password("😀😀"))
    #expect(!AccountValidation.password("😀"))
    #expect(AccountValidation.password(String(repeating: "a", count: 72)))
    #expect(!AccountValidation.password(String(repeating: "é", count: 37)))
    #expect(
      AccountValidation.profile(
        nickname: "", pronouns: "", signature: String(repeating: "a", count: 200)))
    #expect(
      !AccountValidation.profile(
        nickname: "", pronouns: "", signature: String(repeating: "a", count: 201)))
  }

  @Test func avatarConvertsToSmallJPEGAndRejectsInvalidInput() throws {
    let png = Data(
      base64Encoded:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY9sAAAAASUVORK5CYII="
    )!
    let jpeg = try AvatarEncoder.jpeg(from: png)
    #expect(jpeg.starts(with: [0xff, 0xd8]))
    let source = try #require(CGImageSourceCreateWithData(jpeg as CFData, nil))
    let image = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
    #expect(image.width == 1 && image.height == 1)
    #expect(throws: AccountFailure(status: 400)) {
      try AvatarEncoder.jpeg(from: Data("invalid".utf8))
    }
  }

  @Test func deleteAccountClearsSessionInvokesDraftCleanupAndHandlesErrors() async throws {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    #expect(store.user?.publicId == "account-a")

    // Wrong password (4006) retains session and surfaces exact message.
    await api.reject("api/me/delete", with: AccountFailure(status: 400, code: 4006))
    let wrongResult = await store.deleteAccount(password: "wrong")
    #expect(!wrongResult)
    #expect(store.user?.publicId == "account-a")
    #expect(store.message == AccountFailure(status: 400, code: 4006).message)

    // Admin forbidden (4031) retains session.
    await api.reject("api/me/delete", with: AccountFailure(status: 403, code: 4031))
    let adminResult = await store.deleteAccount(password: "admin")
    #expect(!adminResult)
    #expect(store.user?.publicId == "account-a")
    #expect(store.message == AccountFailure(status: 403, code: 4031).message)

    // Rate limit (42935) sets lockout timer and retains session.
    await api.reject(
      "api/me/delete", with: AccountFailure(status: 429, code: 42935, retryAfterSeconds: 120))
    let limitedResult = await store.deleteAccount(password: "wrong")
    #expect(!limitedResult)
    #expect(store.user?.publicId == "account-a")
    #expect(store.deleteAccountLockedUntil > Date())

    // Successful deletion clears session, runs onAccountDeleted, and sets confirmation message.
    await api.clearRejection("api/me/delete")
    var cleanedOwner: String?
    store.onAccountDeleted = { owner, _ in cleanedOwner = owner }
    let ok = await store.deleteAccount(password: "correct-pass")
    #expect(ok)
    #expect(store.user == nil)
    #expect(cleanedOwner == "account-a")
    #expect(await api.deletePassword == "correct-pass")
    #expect(store.message == String(appLocalized: "Your account has been permanently deleted."))
  }

  @Test func deleteAccountRejectsInvalidOrErrorEnvelopeWithoutDestroyingLocalData() async throws {
    let api = AccountFixture()
    let store = AccountStore(
      api: api, pendingDeletionDefaultsKey: "test.pending.\(UUID().uuidString)")
    await store.restore()
    var cleanupCalled = false
    store.onAccountDeleted = { _, _ in cleanupCalled = true }

    // HTTP 200 with a non-zero envelope code must NOT sign out or wipe local drafts.
    await api.setRawDeleteResponse(Data(#"{"code":4006,"message":"wrong"}"#.utf8))
    let envelopeErr = await store.deleteAccount(password: "bad")
    #expect(!envelopeErr)
    #expect(store.user?.publicId == "account-a")
    #expect(!cleanupCalled)
    #expect(store.message == AccountFailure(status: 400, code: 4006).message)

    // HTTP 200 with proxy HTML must NOT sign out or wipe local drafts.
    await api.setRawDeleteResponse(Data("<html>proxy</html>".utf8))
    let htmlErr = await store.deleteAccount(password: "bad")
    #expect(!htmlErr)
    #expect(store.user?.publicId == "account-a")
    #expect(!cleanupCalled)
  }

  @Test func deleteAccountConfirmsViaMeAfterDroppedResponseAndClearsCaches() async throws {
    let api = AccountFixture()
    let cacheDir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "lycoris-ios-cache-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: cacheDir) }
    let cache = OfflinePlaceCache(directory: cacheDir)
    let origin = try #require(api.baseURL)
    let publicMarker = try JSONDecoder().decode(
      Marker.self,
      from: Data(
        #"{"id":77,"version":1,"lat":31.2,"lng":121.4,"category":"accessible_toilet","title":"Public place","contentLanguage":"en","isPublic":true,"reviewStatus":"APPROVED","username":"account-a"}"#
          .utf8))
    await cache.savePublicMarkers([publicMarker], origin: origin, language: "en")
    #expect(await cache.loadPublicMarkers(in: [], origin: origin, language: "en").count == 1)

    let pendingKey = "test.pending.\(UUID().uuidString)"
    let store = AccountStore(api: api, offlineCache: cache, pendingDeletionDefaultsKey: pendingKey)
    await store.restore()
    var cleanedOwner: String?
    store.onAccountDeleted = { owner, _ in cleanedOwner = owner }

    // Server commits deletion then drops the response with 503; reconcile() sees 401 from /api/me.
    await api.setCommitThenDropDelete(true)
    let ok = await store.deleteAccount(password: "secret")
    #expect(ok)
    #expect(store.user == nil)
    #expect(cleanedOwner == "account-a")
    #expect(await cache.loadPublicMarkers(in: [], origin: origin, language: "en").isEmpty)
    #expect(UserDefaults.standard.data(forKey: pendingKey) == nil)
    #expect(
      store.message
        == String(
          appLocalized:
            "Your account deletion was confirmed after reconnecting, and local data has been cleared."
        ))
  }

  @Test func deleteAccountCooldownIsScopedPerAccount() async throws {
    let api = AccountFixture()
    let store = AccountStore(
      api: api, pendingDeletionDefaultsKey: "test.pending.\(UUID().uuidString)")
    await store.restore()
    await api.reject(
      "api/me/delete", with: AccountFailure(status: 429, code: 42935, retryAfterSeconds: 180))
    _ = await store.deleteAccount(password: "wrong")
    #expect(store.deleteAccountLockDeadline(for: "account-a") > Date())
    #expect(store.deleteAccountLockDeadline(for: "account-b") == .distantPast)

    await api.clearRejection("api/me/delete")
    await api.switchUser("account-b")
    await store.restore()
    #expect(store.user?.publicId == "account-b")
    #expect(store.deleteAccountLockDeadline(for: "account-b") == .distantPast)
  }

  @Test func journalPurgeOwnerRemovesHealthyUnreadableBackupsAndOrphanPhotosOnlyForDeletedOwner()
    throws
  {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "lycoris-journal-purge-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let journal = ContributionJournal(directory: dir)
    let origin = "https://accounts.example.test"

    // Healthy draft + photo for owner A
    var draftA = ContributionDraft(
      owner: "account-a", origin: origin, point: GeoPoint(latitude: 31.2, longitude: 121.4)!,
      language: "en")
    let photoAID = UUID()
    let savedA = try journal.savePhoto(Data([0xff, 0xd8, 0xff]), id: photoAID)
    draftA.photoID = photoAID
    draftA.photoHash = savedA.hash
    draftA.photoSize = savedA.size
    try journal.save(draftA)

    // Unreadable recovery backup for owner A referencing another photo + an orphan photo
    let backupPhotoID = UUID()
    _ = try journal.savePhoto(Data([0xff, 0xd8, 0x01]), id: backupPhotoID)
    let backupFile = dir.appendingPathComponent("unreadable-\(UUID().uuidString)-deadbeef.json")
    try Data(#"{"owner":"account-a","origin":"\#(origin)","photoID":"\#(backupPhotoID.uuidString)","corrupt":true"#.utf8)
      .write(to: backupFile)
    let orphanPhotoID = UUID()
    _ = try journal.savePhoto(Data([0xff, 0xd8, 0x02]), id: orphanPhotoID)

    // Healthy draft + photo for owner B (must survive!)
    var draftB = ContributionDraft(
      owner: "account-b", origin: origin, point: GeoPoint(latitude: 31.3, longitude: 121.5)!,
      language: "en")
    let photoBID = UUID()
    let savedB = try journal.savePhoto(Data([0xff, 0xd8, 0x03]), id: photoBID)
    draftB.photoID = photoBID
    draftB.photoHash = savedB.hash
    draftB.photoSize = savedB.size
    try journal.save(draftB)

    journal.purgeOwner(owner: "account-a", origin: origin)

    #expect(try journal.list(owner: "account-a", origin: origin).isEmpty)
    #expect(!FileManager.default.fileExists(atPath: journal.photoURL(photoAID).path))
    #expect(!FileManager.default.fileExists(atPath: backupFile.path))
    #expect(!FileManager.default.fileExists(atPath: journal.photoURL(backupPhotoID).path))
    #expect(!FileManager.default.fileExists(atPath: journal.photoURL(orphanPhotoID).path))

    #expect(try journal.list(owner: "account-b", origin: origin).count == 1)
    #expect(FileManager.default.fileExists(atPath: journal.photoURL(photoBID).path))
  }

  @Test func reportPlaceValidatesLocallyAndSubmitsTrimmedPayload() async {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()

    let missingDetail = await store.reportPlace(markerID: 42, reason: .other, detail: "   ")
    #expect(
      missingDetail
        == .failed(String(appLocalized: "Please describe the issue when selecting Other.")))
    let tooLong = await store.reportPlace(
      markerID: 42, reason: .inaccurateInfo, detail: String(repeating: "a", count: 501))
    #expect(
      tooLong == .failed(String(appLocalized: "Details must be 500 characters or fewer.")))
    #expect(await api.reportFields == nil)

    let ok = await store.reportPlace(
      markerID: 42, reason: .wrongLocation, detail: "  Moved east  ")
    #expect(ok == .submitted)
    #expect(await api.reportFields?["reason"] == "wrong_location")
    #expect(await api.reportFields?["detail"] == "Moved east")
  }

  @Test func reportPlaceHandlesDuplicateRateLimitNonZeroEnvelopeAnd401() async {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()

    await api.setReportFailure(AccountFailure(status: 409, code: 4091))
    let dup = await store.reportPlace(markerID: 42, reason: .duplicate, detail: nil)
    #expect(
      dup
        == .failed(
          String(
            appLocalized:
              "You have already reported this place. An administrator is reviewing it.")))
    #expect(store.user?.publicId == "account-a")
    #expect(store.message == nil)

    await api.setReportFailure(AccountFailure(status: 429, code: 42936, retryAfterSeconds: 90))
    let limited = await store.reportPlace(markerID: 42, reason: .permanentlyClosed, detail: nil)
    #expect(
      limited
        == .rateLimited(
          message: String(appLocalized: "Too many reports submitted. Try again later."),
          retryAfterSeconds: 90))
    #expect(store.activeReportLockUntil() > Date())

    await api.setRawReportResponse(Data(#"{"code":42936,"message":"too many","data":{"retryAfterSeconds":75}}"#.utf8))
    let rateEnvelope = await store.reportPlace(markerID: 42, reason: .duplicate, detail: nil)
    #expect(
      rateEnvelope
        == .rateLimited(
          message: String(appLocalized: "Too many reports submitted. Try again later."),
          retryAfterSeconds: 75))

    await api.setRawReportResponse(Data(#"{"code":0,"message":"ok","data":null}"#.utf8))
    let missingReceipt = await store.reportPlace(markerID: 42, reason: .duplicate, detail: nil)
    #expect(missingReceipt == .failed(AccountFailure(status: 502).message))

    await api.setReportFailure(AccountFailure(status: 401))
    let expired = await store.reportPlace(markerID: 42, reason: .duplicate, detail: nil)
    #expect(expired == .sessionExpired(String(appLocalized: "Please log in again.")))
    #expect(store.user == nil)
    #expect(store.activeReportLockUntil() == .distantPast)
  }

  @Test func reportPlaceRefusesSubmissionWhenLiveSessionBelongsToAnotherAccount() async {
    let api = AccountFixture()
    let store = AccountStore(api: api)
    await store.restore()
    #expect(store.user?.publicId == "account-a")

    // Service session switches to account-b behind the UI's back; verifyOwner must catch it
    // before POSTing the report.
    await api.switchUser("account-b")
    let result = await store.reportPlace(markerID: 42, reason: .duplicate, detail: nil)
    #expect(result == .sessionExpired(AccountFailure(status: 409).message))
    #expect(await api.reportFields == nil)
    #expect(store.user?.publicId == "account-b")
  }
}

private struct DisconnectedAccountAPI: AccountServing {
  let baseURL = URL(string: "https://offline.example.test")
  func send(_ request: AccountRequest) async throws -> Data {
    throw URLError(.notConnectedToInternet)
  }
}

private actor AccountFixture: AccountServing {
  nonisolated let baseURL = URL(string: "https://accounts.example.test")
  var identity: String? = "account-a"
  var failure: Int?
  var logoutFails = false
  var favorite = true
  var favoriteFailure: Int?
  var favoritesReadFailure: Int?
  var favoriteWrites = 0
  var createdReads = 0
  var loginFields: [String: String]?
  var emailFields: [String: String]?
  var codeResponse = #"{"code":0,"data":null}"#
  private var registrationResponse: String?
  private var sessionFailures: [Int] = []
  private(set) var registrationWrites = 0
  func configureRegistration(_ body: String, sessionFailures: [Int] = []) {
    registrationResponse = body
    self.sessionFailures = sessionFailures
  }
  func setCodeResponse(_ value: String) { codeResponse = value }
  func clearIdentityFailure() { failure = nil }
  var verificationLocked = false
  var pathFailures: [String: AccountFailure] = [:]
  var deletePassword: String?
  var rawDeleteResponse: Data?
  var rawReportResponse: Data?
  var reportFields: [String: String]?
  var reportFailure: AccountFailure?
  var commitThenDropDelete = false
  func lockVerification() { verificationLocked = true }
  func reject(_ path: String, with failure: AccountFailure) { pathFailures[path] = failure }
  func clearRejection(_ path: String) { pathFailures.removeValue(forKey: path) }
  func setRawDeleteResponse(_ data: Data?) { rawDeleteResponse = data }
  func setRawReportResponse(_ data: Data?) { rawReportResponse = data }
  func setReportFailure(_ failure: AccountFailure?) { reportFailure = failure }
  func setCommitThenDropDelete(_ enabled: Bool) { commitThenDropDelete = enabled }
  func rejectFavorite(_ status: Int) { favoriteFailure = status }
  func rejectFavoritesRead(_ status: Int) { favoritesReadFailure = status }
  var shouldHold = false
  var held: CheckedContinuation<Data, Never>?
  var ready: CheckedContinuation<Void, Never>?
  var holdRequest: String?
  var pending: CheckedContinuation<Data, Never>?
  var pendingData = Data()
  var libraryExpired = false
  var nickname: String?
  private(set) var logoutWrites = 0
  var hasPending: Bool { pending != nil }
  func hold(_ request: String) { holdRequest = request }
  func release() {
    pending?.resume(returning: pendingData)
    pending = nil
  }
  func expireLibrary() { libraryExpired = true }
  private(set) var profileWrites = 0
  func setFailure(_ value: Int) { failure = value }
  func failLogout() { logoutFails = true }
  func switchUser(_ id: String) { identity = id }
  func holdFavorites() { shouldHold = true }
  func waitUntilHeld() async {
    if held != nil { return }
    await withCheckedContinuation { ready = $0 }
  }
  func releaseFavorites(empty: Bool = false) {
    held?.resume(returning: Data((empty ? "[]" : Self.markers).utf8))
    held = nil
  }
  static let markers =
    #"[{"id":1,"version":1,"lat":31,"lng":121,"category":"accessible_toilet","title":"Owned place","contentLanguage":"en","isPublic":false,"reviewStatus":"PENDING"}]"#

  func send(_ request: AccountRequest) async throws -> Data {
    let data = try await response(request)
    if holdRequest == "\(request.method) \(request.path)" {
      holdRequest = nil
      pendingData = data
      return await withCheckedContinuation { pending = $0 }
    }
    return data
  }

  private func response(_ request: AccountRequest) async throws -> Data {
    if let failure = pathFailures[request.path] { throw failure }
    switch request.path {
    case "api/me":
      if !sessionFailures.isEmpty { throw AccountFailure(status: sessionFailures.removeFirst()) }
      if let failure { throw AccountFailure(status: failure) }
      guard let identity else { throw AccountFailure(status: 401) }
      if request.method == "PATCH" {
        profileWrites += 1
        nickname = try JSONDecoder().decode([String: String].self, from: request.body!)["nickname"]
      }
      return Data(
        "{\"code\":0,\"data\":{\"publicId\":\"\(identity)\",\"username\":\"\(identity)\",\"nickname\":\"\(nickname ?? identity)\"}}"
          .utf8)
    case "api/auth/email-code", "api/auth/reset-password":
      if verificationLocked {
        throw AccountFailure(status: 429, code: 42931, retryAfterSeconds: 3598)
      }
      emailFields = try JSONDecoder().decode([String: String].self, from: request.body!)
      if request.path == "api/auth/email-code" { return Data(codeResponse.utf8) }
      if request.path == "api/auth/reset-password" { identity = nil }
      return Data(#"{"code":0,"data":null}"#.utf8)
    case "api/login", "api/register":
      if request.path == "api/register" {
        registrationWrites += 1
        if let registrationResponse { return Data(registrationResponse.utf8) }
      }
      let fields = try JSONDecoder().decode([String: String].self, from: request.body!)
      loginFields = fields
      identity = fields["username"]
      return try await send(AccountRequest(path: "api/me"))
    case "api/logout":
      logoutWrites += 1
      if logoutFails { throw AccountFailure(status: 503) }
      identity = nil
      return Data(#"{"code":0,"data":null}"#.utf8)
    case "api/me/password":
      identity = nil
      return Data(#"{"code":0,"data":null}"#.utf8)
    case "api/me/delete":
      let fields = try JSONDecoder().decode([String: String].self, from: request.body!)
      deletePassword = fields["password"]
      if let raw = rawDeleteResponse {
        rawDeleteResponse = nil
        return raw
      }
      identity = nil
      if commitThenDropDelete {
        commitThenDropDelete = false
        throw AccountFailure(status: 503)
      }
      return Data(#"{"code":0,"data":null}"#.utf8)
    case "api/markers/me/favorites/details":
      if let favoritesReadFailure { throw AccountFailure(status: favoritesReadFailure) }
      if libraryExpired { throw AccountFailure(status: 401) }
      if shouldHold {
        shouldHold = false
        return await withCheckedContinuation {
          held = $0
          ready?.resume()
          ready = nil
        }
      }
      return Data((identity == "account-a" && favorite ? Self.markers : "[]").utf8)
    case "api/markers/me/created":
      createdReads += 1
      return Data("[]".utf8)
    case "api/markers/1":
      return Data(
        #"{"id":1,"version":1,"lat":31,"lng":121,"category":"accessible_toilet","title":"Owned place","contentLanguage":"en","isPublic":false,"reviewStatus":"PENDING","markImage":"/uploads/markers/fixture.jpg"}"#
          .utf8)
    case "uploads/markers/fixture.jpg": return Data([1, 2, 3])
    case "api/markers/1/favorite":
      favoriteWrites += 1
      if let favoriteFailure { throw AccountFailure(status: favoriteFailure) }
      favorite = request.method == "POST"
      return Data()
    case "api/markers/42/reports":
      if let body = request.body {
        reportFields = try JSONDecoder().decode([String: String].self, from: body)
      }
      if let reportFailure {
        let error = reportFailure
        self.reportFailure = nil
        throw error
      }
      if let raw = rawReportResponse {
        rawReportResponse = nil
        return raw
      }
      return Data(
        #"{"code":0,"message":"ok","data":{"id":99,"markerId":42,"reason":"wrong_location","detail":"Moved east","status":"PENDING","createdAt":"2026-12-11T08:00:00Z"}}"#
          .utf8)
    default: throw AccountFailure(status: 404)
    }
  }
}
