import Foundation
import Observation

enum ReportPlaceResult: Equatable, Sendable {
  case submitted
  case failed(String)
  case rateLimited(message: String, retryAfterSeconds: Int)
  case sessionExpired(String)
}

struct VerificationDeadlines {
  var resendAt = Date.distantPast
  var lockedUntil = Date.distantPast

  var nextSendAt: Date { max(resendAt, lockedUntil) }
}

/// Owns identity and private UI data together. Async reads must validate their
/// captured epoch before publishing, even when transport cancellation was requested.
@MainActor @Observable
final class AccountStore {
  private let api: any AccountServing
  private let offlineCache: OfflinePlaceCache?
  private(set) var user: AccountUser?
  private(set) var isChecking = false { didSet { resumeAccountWaiters() } }
  private(set) var isBusy = false { didSet { resumeAccountWaiters() } }
  private(set) var isDeletingAccount = false
  private(set) var isReportingPlace = false
  private(set) var reportLockedUntil: Date = .distantPast
  private(set) var reportLockedOwner: String?
  private(set) var hasChecked = false
  private(set) var hasVerifiedIdentity = false
  private(set) var epoch = UUID()
  var message: String?
  private(set) var bookmarks: [Marker] = []
  private(set) var created: [Marker] = []
  private(set) var submissions: [Submission] = []
  private(set) var submissionsSupported = true
  private(set) var libraryLoading = false
  private(set) var bookmarkStatusLoading = false
  private(set) var libraryMessage: String?
  private(set) var submissionsMessage: String?
  /// Non-nil when `bookmarks` currently displays read-only offline cache for a persisted
  /// session cookie whose live `/api/me` verification failed due to a network outage.
  private(set) var offlineCachedOwner: String?
  /// Non-nil when `selectedMarker` was opened from read-only offline favorites before `/api/me` succeeded.
  private(set) var selectedOfflineOwner: String?
  /// Preserves the last non-401 identity-check failure so callers (e.g. private deep links)
  /// can distinguish transient network/server outages from confirmed unauthenticated guests.
  private(set) var lastRestoreFailure: PlaceFailure?
  private(set) var avatar: Data?
  private(set) var selectedMarker: Marker?
  private(set) var selectedPhoto: Data?
  private(set) var photoFailed = false
  private(set) var detailState: PlaceStore.LoadState = .idle
  /// Remembers an offline cache owner whose in-memory rows were temporarily withheld during a
  /// transient Keychain outage so a subsequent confirmed `.expired` (or owner switch) still
  /// triggers `expire()` and wipes that owner's private disk snapshot.
  @ObservationIgnored private var suspendedOfflineOwner: String?
  @ObservationIgnored private var hasSuspendedOfflineSession = false
  /// Observable generation bumped on every suspension or private-data invalidation so SwiftUI
  /// views (e.g. open Share / Navigate sheets on `MapScreen`) dismiss immediately on suspension.
  private(set) var privateViewGeneration: UInt64 = 0
  var currentPrivateViewGeneration: UInt64 { privateViewGeneration }
  private var libraryGeneration = UUID()
  private var detailGeneration = UUID()
  private var identityGeneration = UUID()
  private var networkGeneration = 0
  private var bookmarkOverrides: [Int64: Bool] = [:]
  private var evictionClock: UInt64 = 0
  private var evictedMarkers: [Int64: UInt64] = [:]

  func markerEvictionVersion(for id: Int64) -> UInt64 {
    evictedMarkers[id] ?? 0
  }

  private func recordMarkerEviction(_ id: Int64) {
    evictionClock += 1
    evictedMarkers[id] = evictionClock
  }
  private var bookmarkRevision = UUID()
  private var bookmarkWritePending = false
  private var hasLoadedBookmarks = false
  private var bookmarkTask: Task<Void, Never>?
  @ObservationIgnored private var accountWaiters: [UUID: CheckedContinuation<Void, any Error>] = [:]
  @ObservationIgnored private var cacheOpsTask: Task<Void, Never>?
  @ObservationIgnored private var cacheOpsVersion: UInt64 = 0

  /// Waits for all pending private-cache writes and evictions enqueued before this call to finish.
  func flushPendingCacheOperations() async {
    while let task = cacheOpsTask {
      let version = cacheOpsVersion
      await task.value
      if cacheOpsVersion == version { break }
    }
  }
  private var libraryTask: Task<Void, Never>?
  private var detailTask: Task<Void, Never>?
  @ObservationIgnored var onPrivateDataInvalidated: (() -> Void)?
  @ObservationIgnored var onOfflineFavoritesInvalidated: (() -> Void)?
  @ObservationIgnored var onAccountDeleted: ((_ owner: String, _ origin: String) -> Void)?
  @ObservationIgnored var onMarkerDeleted: ((Int64) -> Void)?

  var baseURL: URL? { api.baseURL }
  private(set) var language: String

  func updateLanguage(_ value: String) {
    guard language != value else { return }
    language = value
    if user != nil {
      guard revalidateActiveSession() else { return }
      message = nil
      bookmarkTask?.cancel()
      bookmarkRevision = UUID()
      reloadLibrary()
      if let selectedMarker { select(selectedMarker) }
    } else if offlineCachedOwner != nil, let owner = revalidateOfflineOwner() {
      // Keep current bookmarks displayed until the async cache read finishes to avoid an empty-state flash,
      // and cancel/version the task so rapid language switches never publish out of order.
      libraryTask?.cancel()
      let token = epoch
      let generation = identityGeneration
      let libGen = UUID()
      libraryGeneration = libGen
      libraryTask = Task {
        await loadOfflineFavorites(
          owner: owner, token: token, generation: generation,
          targetLanguage: value, expectedLibraryGeneration: libGen)
      }
    } else if !isChecking {
      message = nil
    }
  }

  @ObservationIgnored private let pendingDeletionDefaultsKey: String
  @ObservationIgnored private let userDefaults: UserDefaults

  private struct PendingDeletionRecord: Codable {
    let owner: String
    let origin: String
    let createdAt: Date
  }

  static let defaultPendingDeletionKey = "com.lycoris.maps.pending-account-deletion"

  init(
    api: any AccountServing = AccountAPI(),
    offlineCache: OfflinePlaceCache? = nil,
    initialLanguage: String = AppLanguage.current().rawValue,
    userDefaults: UserDefaults = .standard,
    pendingDeletionDefaultsKey: String = AccountStore.defaultPendingDeletionKey
  ) {
    self.api = api
    self.offlineCache = offlineCache
    self.language = initialLanguage
    self.userDefaults = userDefaults
    self.pendingDeletionDefaultsKey = pendingDeletionDefaultsKey
  }

  /// Suspends until any in-flight session restore or account write settles, without polling.
  func waitForIdle() async {
    while isBusy || isChecking {
      do {
        try await waitForAccountAccess()
      } catch {
        return
      }
    }
  }

  func networkDidRecover() async {
    networkGeneration += 1
    await restore()
  }

  func restore() async {
    guard !isBusy, !isChecking else { return }
    isChecking = true
    lastRestoreFailure = nil
    let token = epoch
    let generation = identityGeneration
    let network = networkGeneration
    defer {
      isChecking = false
      hasChecked = true
    }
    do {
      let value = try await api.user()
      guard token == epoch, generation == identityGeneration else { return }
      lastRestoreFailure = nil
      accept(value)
      await reconcilePendingAccountDeletion(activeOwner: value.publicId)
      message = nil
      reloadLibrary()
    } catch {
      guard token == epoch, generation == identityGeneration else { return }
      if error is CancellationError || (error as? URLError)?.code == .cancelled { return }
      if error is URLError, network != networkGeneration {
        // Recovery may arrive just before this in-flight read reports failure.
        Task { [weak self] in await self?.restore() }
        return
      }
      if (error as? AccountFailure)?.status == 401 {
        lastRestoreFailure = nil
        expire()
        await reconcilePendingAccountDeletion(activeOwner: nil)
      } else {
        let failureText = failureMessage(error)
        message = failureText
        lastRestoreFailure = Self.mapRestoreFailure(error)
        if user == nil {
          let knownOfflineOwner = offlineCachedOwner ?? selectedOfflineOwner ?? suspendedOfflineOwner
          let hadOfflineState = knownOfflineOwner != nil || hasSuspendedOfflineSession
          switch api.persistedSessionOwnerState() {
          case .valid(let owner) where !owner.isEmpty:
            if let existingOwner = knownOfflineOwner, existingOwner != owner {
              expire()
              hasVerifiedIdentity = false
            }
            libraryTask?.cancel()
            let libGen = UUID()
            libraryGeneration = libGen
            await loadOfflineFavorites(
              owner: owner, token: epoch, generation: identityGeneration,
              targetLanguage: language, expectedLibraryGeneration: libGen,
              errorMessage: failureText)
          case .valid, .expired:
            if hadOfflineState {
              // The persisted cookie expired locally while offline (including after a transient
              // Keychain outage); immediately revoke read-only cache and wipe private disk data.
              expire()
              hasVerifiedIdentity = false
            } else if let cache = offlineCache {
              // Cold-start offline launch after cookie expired while terminated: wipe any leftover
              // private disk snapshots and persist a clear watermark without touching `.liveOnly`
              // online session cookies in Keychain.
              enqueueCacheOp {
                await cache.clearPrivateData()
              }
            }
          case .temporarilyUnavailable:
            // Transient Keychain read failure: withhold in-memory private rows, close open detail,
            // and cancel pending loads/mutations without wiping credentials or disk cache.
            suspendPrivateView()
          }
        } else {
          if revalidateActiveSession(), !libraryLoading, !hasLoadedBookmarks, bookmarks.isEmpty {
            reloadLibrary()
          }
        }
      }
    }
  }

  /// Thread-safe synchronous check for private disk-cache operations on the cache actor.
  nonisolated func offlinePrivateAuthorizer(for owner: String) -> @Sendable () -> Bool {
    let service = api
    return { service.canServeOfflinePrivateData(for: owner) }
  }

  /// Thread-safe synchronous check that the persisted cookie still proves `owner`.
  nonisolated func persistedOwnerAuthorizer(for owner: String) -> @Sendable () -> Bool {
    let service = api
    return { service.persistedSessionOwner() == owner }
  }

  /// Returns `true` only when offline private data (favorites/private links) may be served:
  /// requires an unambiguous, locally unexpired session cookie (never an ambiguous cookie jar).
  func canServeOfflinePrivateSession() -> Bool {
    if let owner = user?.publicId {
      return authorizeLibraryOfflineFallback(for: owner)
    }
    return revalidateOfflineOwner() != nil
  }

  /// Temporarily withholds in-memory private rows, invalidates in-flight row/library/bookmark
  /// updates, and closes any open private detail during a transient Keychain read outage WITHOUT
  /// wiping credentials, live cookies, or on-device private disk caches. Remembers any offline
  /// owner so a subsequent confirmed `.expired` or owner switch still wipes private disk data.
  private func suspendPrivateView(offlineOwner: String? = nil) {
    let activeOfflineOwner = offlineCachedOwner ?? selectedOfflineOwner ?? offlineOwner
    if let activeOfflineOwner {
      suspendedOfflineOwner = activeOfflineOwner
    }
    if user == nil {
      hasSuspendedOfflineSession = true
    }
    let hadOfflineView = activeOfflineOwner != nil
    privateViewGeneration += 1
    libraryTask?.cancel()
    libraryGeneration = UUID()
    libraryLoading = false
    bookmarkStatusLoading = false
    bookmarkTask?.cancel()
    bookmarkRevision = UUID()
    closeDetail()
    bookmarks = []
    created = []
    submissions = []
    avatar = nil
    bookmarkOverrides.removeAll()
    hasLoadedBookmarks = false
    offlineCachedOwner = nil
    if hadOfflineView {
      onOfflineFavoritesInvalidated?()
    }
    onPrivateDataInvalidated?()
  }

  /// Evaluates in one atomic check whether signed-in `owner` may read offline private cache.
  /// On genuine local expiry, expires the session; on transient Keychain unavailability,
  /// withholds in-memory private rows and closes open detail without wiping credentials.
  private func authorizeLibraryOfflineFallback(for owner: String) -> Bool {
    switch api.localSessionState(for: owner) {
    case .valid(let offlinePrivateAllowed):
      return offlinePrivateAllowed
    case .expired:
      expire()
      return false
    case .temporarilyUnavailable:
      suspendPrivateView()
      return false
    }
  }

  /// Revalidates that an unexpired local session cookie backs either the live signed-in user
  /// or the read-only offline cache. Immediately expires and wipes private state if genuinely
  /// expired; on transient Keychain unavailability, withholds in-memory private rows and closes
  /// open detail without wiping credentials so recovery succeeds on retry.
  @discardableResult
  func revalidateActiveSession() -> Bool {
    if let owner = user?.publicId {
      switch api.localSessionState(for: owner) {
      case .valid:
        return true
      case .expired:
        expire()
        return false
      case .temporarilyUnavailable:
        suspendPrivateView()
        return false
      }
    }
    return revalidateOfflineOwner() != nil
  }

  /// Revalidates that an unexpired persisted session cookie still backs the offline cache.
  /// If the local cookie has genuinely expired or belongs to another owner, immediately wipes
  /// read-only favorites, offline selections, and private disk snapshots. On transient Keychain
  /// unavailability, withholds in-memory offline rows and closes open detail without wiping credentials.
  @discardableResult
  func revalidateOfflineOwner() -> String? {
    guard user == nil else { return nil }
    let knownOfflineOwner = offlineCachedOwner ?? selectedOfflineOwner ?? suspendedOfflineOwner
    let hadOfflineState = knownOfflineOwner != nil || hasSuspendedOfflineSession
    switch api.persistedSessionOwnerState() {
    case .valid(let persisted) where !persisted.isEmpty:
      if let current = knownOfflineOwner, current != persisted {
        let verifiedBefore = hasVerifiedIdentity
        expire()
        hasVerifiedIdentity = verifiedBefore
        return nil
      }
      return persisted
    case .valid, .expired:
      if hadOfflineState {
        let verifiedBefore = hasVerifiedIdentity
        expire()
        hasVerifiedIdentity = verifiedBefore
      }
      return nil
    case .temporarilyUnavailable:
      suspendPrivateView()
      return nil
    }
  }

  /// Selects a read-only offline favorite inside `AccountStore` (never the public `PlaceStore`)
  /// so logout, 401 expiry, local cookie expiration, or account switch always closes it.
  @discardableResult
  func selectOfflineFavorite(_ marker: Marker, owner: String, token: UUID) -> Bool {
    guard user == nil,
      epoch == token,
      let validOwner = revalidateOfflineOwner(),
      validOwner == owner
    else { return false }
    closeDetail()
    offlineCachedOwner = validOwner
    selectedMarker = marker
    selectedOfflineOwner = validOwner
    detailState = .failed(.network)
    return true
  }

  private func loadOfflineFavorites(
    owner: String,
    token: UUID,
    generation: UUID,
    targetLanguage: String,
    expectedLibraryGeneration: UUID,
    errorMessage: String? = nil
  ) async {
    guard let cache = offlineCache, let origin = api.baseURL else { return }
    // Remember the validated owner immediately before any suspension point so a transient
    // Keychain outage or concurrent cancellation mid-read never loses the owner on later switch/expiry.
    if offlineCachedOwner == nil {
      suspendedOfflineOwner = owner
    }
    await flushPendingCacheOperations()
    let ownerCheck = persistedOwnerAuthorizer(for: owner)
    var target = targetLanguage
    while true {
      guard !Task.isCancelled,
        token == epoch,
        generation == identityGeneration,
        expectedLibraryGeneration == libraryGeneration,
        user == nil
      else { return }
      switch api.persistedSessionOwnerState() {
      case .valid(let preOwner) where preOwner == owner:
        break
      case .valid, .expired:
        let verifiedBefore = hasVerifiedIdentity
        expire()
        hasVerifiedIdentity = verifiedBefore
        return
      case .temporarilyUnavailable:
        suspendPrivateView(offlineOwner: owner)
        return
      }
      let cached = await cache.loadFavorites(
        origin: origin, owner: owner, language: target, isAuthorized: ownerCheck)
      guard !Task.isCancelled,
        token == epoch,
        generation == identityGeneration,
        expectedLibraryGeneration == libraryGeneration,
        user == nil
      else { return }
      // Re-verify cookie proof right after async cache I/O AND before any language-switch retry
      // so an expiry during the read immediately clears state without starting a second read,
      // while a transient Keychain outage withholds in-memory rows without wiping credentials.
      switch api.persistedSessionOwnerState() {
      case .valid(let validOwner) where validOwner == owner:
        if target != language {
          // Language switched mid-read (e.g. during cold-start offline restore); retry for current language.
          target = language
          continue
        }
        offlineCachedOwner = validOwner
        suspendedOfflineOwner = nil
        hasSuspendedOfflineSession = false
        bookmarks = cached ?? []
        if let errorMessage { libraryMessage = errorMessage }
        return
      case .valid, .expired:
        let verifiedBefore = hasVerifiedIdentity
        expire()
        hasVerifiedIdentity = verifiedBefore
        return
      case .temporarilyUnavailable:
        suspendPrivateView(offlineOwner: owner)
        return
      }
    }
  }

  /// Auth and account writes are serialized. A dismissed sheet cannot cancel a cookie-changing request.
  func authenticate(
    username: String, email: String, password: String, register: Bool, verificationCode: String = ""
  ) async -> Bool {
    guard !isBusy else { return false }
    verificationFailure = nil
    registrationRequiresLogin = false
    // Checked before any session change: a refused username leaves the current state intact.
    if register, !AccountValidation.newUsername(username) {
      verificationFailure = AccountFailure(status: 400, code: 4005)
      message = verificationFailure?.message
      return false
    }
    if register, !AccountValidation.registrationPassword(password) {
      verificationFailure = AccountFailure(status: 400, code: 4007)
      message = verificationFailure?.message
      return false
    }
    isBusy = true
    invalidatePrivateData()
    user = nil
    hasVerifiedIdentity = false
    lastRestoreFailure = nil
    message = nil
    defer {
      isBusy = false
      hasChecked = true
    }
    var expectedAuthenticatedPublicId: String?
    do {
      var fields = [
        "username": username.trimmingCharacters(in: .whitespacesAndNewlines), "password": password,
      ]
      if register {
        fields["email"] = AccountValidation.normalizedEmail(email)
        fields["verificationCode"] = verificationCode
      }
      let authenticated = try await api.user(
        .json(register ? "api/register" : "api/login", fields: fields))
      expectedAuthenticatedPublicId = authenticated.publicId
      // Verify the cookie establishes the exact identity returned by the login/register envelope.
      let current: AccountUser
      do {
        current = try await api.user()
      } catch where register && (error as? AccountFailure)?.status != 401 {
        // The account was created. Retry only the read, with the same identity check below.
        current = try await api.user()
      }
      guard current.publicId == authenticated.publicId else {
        // Do NOT reconcile into the mismatched account; wipe any session cookies and fail closed.
        if register { return requireLoginAfterRegistration() }
        lastRestoreFailure = nil
        expire()
        message = String(
          appLocalized: "The email, username, or password is incorrect.", table: "AccountFeedback")
        return false
      }
      loginLockedUntil = .distantPast
      accept(current)
      reloadLibrary()
      return true
    } catch {
      let failure = error as? AccountFailure
      if register {
        if expectedAuthenticatedPublicId != nil || failure?.code == 50323
          || error is RegistrationSessionStorageFailure
        {
          return requireLoginAfterRegistration()
        }
        // No verified registration identity. A prior session on this device is not proof
        // that this attempt succeeded. Never accept an unrelated /me in this branch.
        verificationFailure = failure
        if failure?.code == 42931 { recordVerificationFailure(failure, email: email) }
      } else if expectedAuthenticatedPublicId != nil, failure?.status == 401 {
        lastRestoreFailure = nil
        expire()
      } else {
        await reconcile(expectedPublicId: expectedAuthenticatedPublicId)
      }
      if [4002, 4005, 4007, 4008, 40021, 40022, 40023, 42931, 42932, 42933, 50321, 50322]
          .contains(failure?.code ?? 0) {
        message = failureMessage(error)
        if !register && failure?.code == 42933 {
          loginLockedUntil = Date().addingTimeInterval(
            Double(max(1, failure?.retryAfterSeconds ?? 60)))
        }
      } else if !register && failure?.status == 401 {
        message = String(
          appLocalized: "The email, username, or password is incorrect.", table: "AccountFeedback")
      } else if register && (failure == nil || failure?.status == 0 || (failure?.status ?? 0) >= 500) {
        message = String(
          appLocalized:
            "Registration could not be confirmed. Your account may have been created; try logging in."
        )
      } else {
        message = failureMessage(error)
      }
      return false
    }
  }

  private(set) var verificationFailure: AccountFailure?
  private(set) var registrationRequiresLogin = false

  private func requireLoginAfterRegistration() -> Bool {
    lastRestoreFailure = nil
    expire()
    registrationRequiresLogin = true
    message = AccountFailure.registrationLoginRequired
    return false
  }

  // Registration and password recovery share the server's per-email cooldown. Keep only
  // deadlines in memory so returning to a form cannot reset the timer or restore a code.
  private var verificationDeadlines: [String: VerificationDeadlines] = [:]
  private(set) var loginLockedUntil = Date.distantPast
  private(set) var deleteAccountLockedUntil = Date.distantPast
  private(set) var deleteAccountLockedOwner: String?

  func deleteAccountLockDeadline(for owner: String?) -> Date {
    guard let owner, deleteAccountLockedOwner == owner else { return .distantPast }
    return deleteAccountLockedUntil
  }

  func verificationTiming(for email: String) -> VerificationDeadlines {
    verificationDeadlines[AccountValidation.normalizedEmail(email)] ?? VerificationDeadlines()
  }

  private func recordVerificationFailure(_ failure: AccountFailure?, email: String) {
    guard let failure else { return }
    let locked = failure.code == 42931
    guard failure.status == 429 || [40023, 50321, 50322].contains(failure.code ?? 0)
      || failure.retryAfterSeconds != nil
    else { return }
    let address = AccountValidation.normalizedEmail(email)
    let seconds = failure.retryAfterSeconds ?? (locked ? 3600 : 60)
    let deadline = Date().addingTimeInterval(Double(min(86400, max(0, seconds))))
    var limits = verificationTiming(for: address)
    if locked {
      limits.lockedUntil = max(limits.lockedUntil, deadline)
    } else {
      limits.resendAt = max(limits.resendAt, deadline)
    }
    verificationDeadlines[address] = limits
  }

  @discardableResult
  func sendEmailCode(email: String, reset: Bool) async throws -> Date {
    guard !isBusy else { throw AccountFailure(status: 429) }
    let address = AccountValidation.normalizedEmail(email)
    guard AccountValidation.email(address) else { throw AccountFailure(status: 400, code: 40022) }
    let now = Date()
    verificationDeadlines = verificationDeadlines.filter { $0.value.nextSendAt > now }
    if let deadline = verificationDeadlines[address] {
      throw AccountFailure(
        status: 429, code: deadline.lockedUntil > now ? 42931 : 42932,
        retryAfterSeconds: Int(ceil(deadline.nextSendAt.timeIntervalSince(now))))
    }
    isBusy = true
    defer { isBusy = false }
    do {
      let timing = try await api.requireSuccessEnvelope(
        .json(
          "api/auth/email-code",
          fields: ["email": address, "purpose": reset ? "reset_password" : "register"]))
      let receivedAt = Date()
      let cooldown = min(86400, max(0, timing?.retryAfterSeconds ?? 60))
      verificationDeadlines[address] = VerificationDeadlines(
        resendAt: receivedAt.addingTimeInterval(Double(cooldown)))
      return receivedAt.addingTimeInterval(Double(min(86400, max(0, timing?.expiresInSeconds ?? 600))))
    } catch {
      recordVerificationFailure(error as? AccountFailure, email: address)
      throw error
    }
  }

  func resetPassword(email: String, code: String, password: String) async -> Bool {
    guard !isBusy else { return false }
    isBusy = true
    message = nil
    verificationFailure = nil
    defer { isBusy = false }
    do {
      try await api.requireSuccessEnvelope(
        .json(
          "api/auth/reset-password",
          fields: [
            "email": AccountValidation.normalizedEmail(email),
            "verificationCode": code, "newPassword": password,
          ]))
      // The acknowledged reset revoked the session server-side; do not retain
      // private state if a subsequent network read is unavailable.
      expire()
      hasChecked = true
      message = String(appLocalized: "Password reset. Please log in with your new password.")
      return true
    } catch {
      let failure = error as? AccountFailure
      verificationFailure = failure
      if failure?.code == 42931 { recordVerificationFailure(failure, email: email) }
      message = failureMessage(error)
      return false
    }
  }

  func logout() async {
    guard !isBusy else { return }
    isBusy = true
    invalidatePrivateData()
    message = nil
    defer { isBusy = false }
    do {
      _ = try await api.send(AccountRequest(path: "api/logout", method: "POST"))
      await reconcile()
      if user != nil {
        message = String(appLocalized: "Logout could not be confirmed. Please try again.")
      }
    } catch {
      await reconcile()
      if user != nil {
        message = String(appLocalized: "Logout could not be confirmed. Please try again.")
      }
    }
  }

  func updateProfile(nickname: String, pronouns: String, signature: String) async -> Bool {
    await writeUser {
      try await self.api.user(
        .json(
          "api/me", method: "PATCH",
          fields: [
            "nickname": nickname, "pronouns": pronouns, "signature": signature,
          ]))
    }
  }

  func updateAvatar(_ data: Data) async -> Bool {
    await writeUser {
      let jpeg = try AvatarEncoder.jpeg(from: data)
      let boundary = "Lycoris-\(UUID().uuidString)"
      var body = Data(
        "--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"avatar.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n"
          .utf8)
      body.append(jpeg)
      body.append(Data("\r\n--\(boundary)--\r\n".utf8))
      return try await self.api.user(
        AccountRequest(
          path: "api/me/avatar", method: "POST", body: body,
          contentType: "multipart/form-data; boundary=\(boundary)"))
    }
  }

  func changePassword(old: String, new: String) async -> Bool {
    guard !isBusy, let owner = user?.publicId else { return false }
    let token = epoch
    isBusy = true
    identityGeneration = UUID()
    message = nil
    defer { isBusy = false }
    do {
      try await verifyOwner(owner, token: token)
      _ = try await api.send(
        .json("api/me/password", fields: ["oldPassword": old, "newPassword": new]))
      invalidatePrivateData()
      let verified = await reconcile()
      if verified {
        message =
          user == nil
          ? String(appLocalized: "Password changed. Please log in again.")
          : String(appLocalized: "Password changed.")
      } else {
        message = String(
          appLocalized:
            "Password changed, but the session could not be checked. Please check your connection.")
      }
      return true
    } catch {
      guard matches(owner, token) else { return false }
      let status = (error as? AccountFailure)?.status
      if status == 401 { expire() }
      message =
        switch status {
        case 400: String(appLocalized: "Check your current password and the new password.")
        // Rate limiting happens before the old password is checked, so nothing changed.
        case 429: AccountFailure(status: 429).message
        default:
          String(
            appLocalized:
              "The password change could not be confirmed. Check your connection, then try logging in before retrying."
          )
        }
      await reconcile()
      return false
    }
  }

  func deleteAccount(password: String) async -> Bool {
    guard !isDeletingAccount, !password.isEmpty, let initialOwner = user?.publicId else {
      return false
    }
    // Wait briefly if a background contribution chunk currently holds the shared request gate
    // so tapping Delete is never silently dropped while an upload chunk is in flight.
    while isBusy || isChecking {
      guard user?.publicId == initialOwner else { return false }
      do {
        try await waitForAccountAccess()
      } catch {
        return false
      }
    }
    guard !isBusy, !isDeletingAccount, let owner = user?.publicId, owner == initialOwner else {
      return false
    }
    let token = epoch
    let origin = api.baseURL?.absoluteString
    isDeletingAccount = true
    isBusy = true
    identityGeneration = UUID()
    message = nil
    if let origin {
      markPendingAccountDeletion(owner: owner, origin: origin)
    }
    defer {
      isDeletingAccount = false
      isBusy = false
    }
    do {
      try await verifyOwner(owner, token: token)
      try await api.requireSuccessEnvelope(.json("api/me/delete", fields: ["password": password]))
      await finalizeConfirmedDeletion(owner: owner, origin: origin, reconciled: false)
      return true
    } catch {
      guard matches(owner, token) else { return false }
      let failure = error as? AccountFailure
      if failure?.status == 401 {
        clearPendingAccountDeletion(owner: owner, origin: origin)
        expire()
        message = failureMessage(error)
        return false
      }
      if failure?.code == 42935 {
        clearPendingAccountDeletion(owner: owner, origin: origin)
        deleteAccountLockedOwner = owner
        deleteAccountLockedUntil = Date().addingTimeInterval(
          Double(max(1, failure?.retryAfterSeconds ?? 60)))
        message = failureMessage(error)
        return false
      }
      if failure == nil || (failure?.status ?? 0) >= 500 || failure?.status == 0 {
        // Response may have been lost after the server committed deletion; reconcile via /api/me.
        let reconciled = await reconcile()
        if reconciled && user == nil && hasVerifiedIdentity {
          await finalizeConfirmedDeletion(owner: owner, origin: origin, reconciled: true)
          return true
        }
        if user?.publicId == owner {
          clearPendingAccountDeletion(owner: owner, origin: origin)
        }
        message = String(
          appLocalized:
            "Account deletion could not be confirmed. Check your connection and try signing in to verify your account status."
        )
        return false
      }
      clearPendingAccountDeletion(owner: owner, origin: origin)
      message = failureMessage(error)
      return false
    }
  }

  func activeReportLockUntil() -> Date {
    guard let owner = user?.publicId, owner == reportLockedOwner, reportLockedUntil > Date() else {
      return .distantPast
    }
    return reportLockedUntil
  }

  func reportPlace(markerID: Int64, reason: PlaceReportReason, detail: String?) async
    -> ReportPlaceResult
  {
    if let detail, detail.unicodeScalars.contains("\u{0}") {
      return .failed(String(appLocalized: "Check your details and try again."))
    }
    let trimmed = detail?.trimmingCharacters(in: .whitespacesAndNewlines)
    let normalizedDetail = (trimmed?.isEmpty == false) ? trimmed : nil
    if let normalizedDetail, normalizedDetail.unicodeScalars.count > PlaceReportReason.detailMaxScalars {
      return .failed(String(appLocalized: "Details must be 500 characters or fewer."))
    }
    if reason == .other && normalizedDetail == nil {
      return .failed(String(appLocalized: "Please describe the issue when selecting Other."))
    }
    guard !isReportingPlace else {
      return .failed(String(appLocalized: "Could not submit your report. Try again."))
    }
    guard let owner = user?.publicId else {
      return .sessionExpired(String(appLocalized: "Please log in again."))
    }
    let token = epoch
    isReportingPlace = true
    defer { isReportingPlace = false }

    var fields: [String: String] = ["reason": reason.rawValue]
    if let normalizedDetail {
      fields["detail"] = normalizedDetail
    }
    do {
      // Confirm the live session cookie still belongs to the account shown in the sheet
      // before submitting the report, matching updateProfile / changePassword / deleteAccount.
      try await verifyOwner(owner, token: token)
      let request = try AccountRequest.json("api/markers/\(markerID)/reports", fields: fields)
      _ = try await api.createReport(request, expectedMarkerID: markerID)
      guard matches(owner, token) else {
        return .sessionExpired(String(appLocalized: "Please log in again."))
      }
      return .submitted
    } catch {
      guard matches(owner, token) else {
        if let failure = error as? AccountFailure, failure.status == 409 {
          return .sessionExpired(failure.message)
        }
        return .sessionExpired(String(appLocalized: "Please log in again."))
      }
      if let failure = error as? AccountFailure {
        if failure.status == 401 {
          expire()
          return .sessionExpired(failure.message)
        }
        if failure.code == 4091 || failure.status == 409 {
          return .failed(
            String(
              appLocalized:
                "You have already reported this place. An administrator is reviewing it."))
        }
        if failure.code == 42936 || failure.status == 429 {
          let delay = max(1, min(86_400, failure.retryAfterSeconds ?? 60))
          reportLockedOwner = owner
          reportLockedUntil = Date().addingTimeInterval(Double(delay))
          return .rateLimited(
            message: String(appLocalized: "Too many reports submitted. Try again later."),
            retryAfterSeconds: delay)
        }
        if failure.status == 404 {
          return .failed(String(appLocalized: "This place is no longer available to report."))
        }
        if failure.status == 400 {
          return .failed(String(appLocalized: "Check your details and try again."))
        }
        return .failed(failure.message)
      }
      return .failed(failureMessage(error))
    }
  }

  private func finalizeConfirmedDeletion(owner: String, origin: String?, reconciled: Bool) async {
    expire()
    deleteAccountLockedOwner = nil
    deleteAccountLockedUntil = .distantPast
    hasChecked = true
    if let origin {
      onAccountDeleted?(owner, origin)
    }
    if let baseURL = api.baseURL {
      await offlineCache?.clearPublicData(origin: baseURL)
    }
    await flushPendingCacheOperations()
    clearPendingAccountDeletion(owner: owner, origin: origin)
    message =
      reconciled
      ? String(
        appLocalized:
          "Your account deletion was confirmed after reconnecting, and local data has been cleared.")
      : String(appLocalized: "Your account has been permanently deleted.")
  }

  private func markPendingAccountDeletion(owner: String, origin: String) {
    let record = PendingDeletionRecord(owner: owner, origin: origin, createdAt: Date())
    if let encoded = try? JSONEncoder().encode(record) {
      userDefaults.set(encoded, forKey: pendingDeletionDefaultsKey)
    }
  }

  private func readPendingAccountDeletion() -> PendingDeletionRecord? {
    guard let data = userDefaults.data(forKey: pendingDeletionDefaultsKey),
      let record = try? JSONDecoder().decode(PendingDeletionRecord.self, from: data)
    else { return nil }
    if Date().timeIntervalSince(record.createdAt) > 24 * 60 * 60 {
      userDefaults.removeObject(forKey: pendingDeletionDefaultsKey)
      return nil
    }
    return record
  }

  private func clearPendingAccountDeletion(owner: String, origin: String?) {
    guard let current = readPendingAccountDeletion() else { return }
    if current.owner == owner && (origin == nil || current.origin == origin) {
      userDefaults.removeObject(forKey: pendingDeletionDefaultsKey)
    }
  }

  private func reconcilePendingAccountDeletion(activeOwner: String?) async {
    guard let pending = readPendingAccountDeletion(),
      let baseURL = api.baseURL,
      pending.origin == baseURL.absoluteString
    else { return }
    if activeOwner == pending.owner {
      clearPendingAccountDeletion(owner: pending.owner, origin: pending.origin)
      return
    }
    onAccountDeleted?(pending.owner, pending.origin)
    await offlineCache?.clearPublicData(origin: baseURL)
    await flushPendingCacheOperations()
    clearPendingAccountDeletion(owner: pending.owner, origin: pending.origin)
  }

  func isBookmarked(_ id: Int64) -> Bool {
    bookmarkOverrides[id] ?? bookmarks.contains { $0.id == id }
  }

  func toggleBookmark(_ id: Int64, marker: Marker? = nil) async {
    guard id > 0, !isBusy, let owner = user?.publicId, revalidateActiveSession() else { return }
    let token = epoch
    let startSuspension = privateViewGeneration
    let startEvictionVersion = markerEvictionVersion(for: id)
    let saved = isBookmarked(id)
    let previousOverride = bookmarkOverrides[id]
    let removedMarker = saved ? bookmarks.first(where: { $0.id == id }) : nil
    bookmarkTask?.cancel()
    let writeRevision = UUID()
    bookmarkRevision = writeRevision
    bookmarkWritePending = true
    bookmarkOverrides[id] = !saved
    if saved {
      bookmarks.removeAll { $0.id == id }
    } else if let marker, marker.id == id, !bookmarks.contains(where: { $0.id == id }) {
      bookmarks.append(marker)
    }
    isBusy = true
    identityGeneration = UUID()
    message = nil
    defer {
      isBusy = false
      bookmarkWritePending = false
    }
    do {
      try await verifyOwner(owner, token: token)
      _ = try await api.send(
        AccountRequest(path: "api/markers/\(id)/favorite", method: saved ? "DELETE" : "POST"))
      guard owner == user?.publicId, token == epoch else { return }
      if saved {
        // Confirmed unfavorite: evict across ALL language offline favorite snapshots (not only
        // the current language refreshed below) so offline relaunch in another language cannot
        // resurrect or reopen the removed favorite.
        recordMarkerEviction(id)
        if let cache = offlineCache, let origin = api.baseURL {
          let authorizer = offlinePrivateAuthorizer(for: owner)
          enqueueCacheOp {
            await cache.removeFavorite(
              id: id, origin: origin, owner: owner, isAuthorized: authorizer)
          }
        }
      }
      if privateViewGeneration != startSuspension || !revalidateActiveSession() {
        // Private view was suspended or expired while this mutation was in flight; keep rows withheld.
        bookmarkOverrides.removeValue(forKey: id)
        bookmarks.removeAll { $0.id == id }
        return
      }
      // Keep the acknowledged state while refreshing only favorites. Unrelated
      // created-place and avatar requests must not hold the bookmark button busy.
      let revision = UUID()
      bookmarkRevision = revision
      let requestLanguage = language
      bookmarkTask = Task {
        await refreshBookmarks(
          owner: owner, token: token, revision: revision, requestLanguage: requestLanguage)
      }
    } catch {
      guard matches(owner, token) else { return }
      handle(error, owner: owner)
      guard matches(owner, token) else { return }
      let sessionStillValid = revalidateActiveSession()
      let suspended = privateViewGeneration != startSuspension || !sessionStillValid
      let revisionChanged = bookmarkRevision != writeRevision
      let wasEvicted = markerEvictionVersion(for: id) != startEvictionVersion
      if suspended || wasEvicted {
        bookmarkOverrides.removeValue(forKey: id)
        bookmarks.removeAll { $0.id == id }
      } else {
        bookmarkOverrides[id] = previousOverride
        if saved, let removedMarker, !bookmarks.contains(where: { $0.id == id }) {
          bookmarks.append(removedMarker)
        } else if !saved {
          bookmarks.removeAll { $0.id == id }
        }
      }
      bookmarkRevision = UUID()
      if !suspended && revisionChanged && !wasEvicted && user?.publicId == owner {
        reloadLibrary()
      }
    }
  }

  private func refreshBookmarks(
    owner: String, token: UUID, revision: UUID, requestLanguage: String
  ) async {
    let startClock = evictionClock
    do {
      let values = try await api.places(
        "api/markers/me/favorites/details", language: requestLanguage)
      guard matches(owner, token), revision == bookmarkRevision, language == requestLanguage,
        !Task.isCancelled, revalidateActiveSession()
      else { return }
      let filtered = values.filter { (evictedMarkers[$0.id] ?? 0) <= startClock }
      if acceptBookmarks(filtered, revision: revision) {
        persistFavorites(filtered, owner: owner, token: token, language: requestLanguage)
      }
    } catch {
      guard matches(owner, token), revision == bookmarkRevision, language == requestLanguage,
        !Task.isCancelled
      else { return }
      // A failed refresh does not undo a successful write.
      if (error as? AccountFailure)?.status == 401 {
        handle(error, owner: owner)
      } else {
        guard revalidateActiveSession(), matches(owner, token), revision == bookmarkRevision else {
          return
        }
        libraryMessage = failureMessage(error)
      }
    }
  }

  @discardableResult
  private func acceptBookmarks(_ values: [Marker], revision: UUID) -> Bool {
    guard revision == bookmarkRevision, !bookmarkWritePending else { return false }
    bookmarks = values
    bookmarkOverrides.removeAll()
    hasLoadedBookmarks = true
    libraryMessage = nil
    return true
  }

  func reloadLibrary() {
    libraryTask?.cancel()
    let generation = UUID()
    libraryGeneration = generation
    libraryTask = Task { await readLibrary(generation: generation) }
  }

  func loadLibrary() async {
    libraryTask?.cancel()
    let generation = UUID()
    libraryGeneration = generation
    await readLibrary(generation: generation)
  }

  private func readLibrary(generation: UUID) async {
    guard let owner = user?.publicId, generation == libraryGeneration else { return }
    guard revalidateActiveSession(), matches(owner, epoch), generation == libraryGeneration else {
      return
    }
    let token = epoch
    let revision = bookmarkRevision
    let requestLanguage = language
    libraryLoading = true
    bookmarkStatusLoading = !hasLoadedBookmarks
    libraryMessage = nil
    submissionsMessage = nil
    defer {
      if generation == libraryGeneration {
        libraryLoading = false
        bookmarkStatusLoading = false
      }
    }
    do {
      let favoritesStartClock = evictionClock
      let values = try await api.places(
        "api/markers/me/favorites/details", language: requestLanguage)
      guard matches(owner, token), generation == libraryGeneration, language == requestLanguage,
        revalidateActiveSession()
      else { return }
      let filtered = values.filter { (evictedMarkers[$0.id] ?? 0) <= favoritesStartClock }
      if acceptBookmarks(filtered, revision: revision) {
        persistFavorites(filtered, owner: owner, token: token, language: requestLanguage)
      }
      bookmarkStatusLoading = false
      let createdStartClock = evictionClock
      let own = try await api.places("api/markers/me/created", language: requestLanguage)
      guard matches(owner, token), generation == libraryGeneration, language == requestLanguage,
        revalidateActiveSession()
      else { return }
      created = own.filter { (evictedMarkers[$0.id] ?? 0) <= createdStartClock }
      do {
        let fetched = try await api.submissions(language: requestLanguage)
        guard matches(owner, token), generation == libraryGeneration, language == requestLanguage,
          revalidateActiveSession()
        else { return }
        if let fetched {
          submissionsSupported = true
          submissions = fetched
          submissionsMessage = nil
        } else {
          submissionsSupported = false
          submissions = []
          submissionsMessage = nil
        }
      } catch {
        guard matches(owner, token), generation == libraryGeneration else { return }
        if (error as? AccountFailure)?.status == 401 {
          handle(error, owner: owner)
        } else {
          guard revalidateActiveSession(), matches(owner, token), generation == libraryGeneration
          else { return }
          submissionsMessage = failureMessage(error)
        }
      }
      if user?.avatarUrl != nil {
        do {
          let bytes = try await api.send(AccountRequest(path: "api/me/avatar"))
          guard matches(owner, token), generation == libraryGeneration, revalidateActiveSession()
          else { return }
          avatar = bytes
        } catch {
          guard matches(owner, token), generation == libraryGeneration else { return }
          if (error as? AccountFailure)?.status == 401 {
            handle(error, owner: owner)
          } else {
            guard revalidateActiveSession(), matches(owner, token), generation == libraryGeneration
            else { return }
          }
          // An unavailable avatar falls back to initials without hiding the library.
          avatar = nil
        }
      } else {
        avatar = nil
      }
    } catch {
      guard matches(owner, token), generation == libraryGeneration, !Task.isCancelled else {
        return
      }
      handle(error, owner: owner)
      guard matches(owner, token), generation == libraryGeneration, !Task.isCancelled else {
        return
      }
      if (error as? AccountFailure)?.status != 401 {
        let canFallback = authorizeLibraryOfflineFallback(for: owner)
        guard matches(owner, token), generation == libraryGeneration, !Task.isCancelled else {
          return
        }
        if canFallback, bookmarks.isEmpty,
          let cache = offlineCache, let origin = api.baseURL
        {
          let targetLanguage = language
          await flushPendingCacheOperations()
          guard matches(owner, token), generation == libraryGeneration, !Task.isCancelled else {
            return
          }
          let authorizedBeforeRead = authorizeLibraryOfflineFallback(for: owner)
          guard matches(owner, token), generation == libraryGeneration, !Task.isCancelled else {
            return
          }
          if authorizedBeforeRead, language == targetLanguage {
            let cached = await cache.loadFavorites(
              origin: origin, owner: owner, language: targetLanguage,
              isAuthorized: offlinePrivateAuthorizer(for: owner))
            guard matches(owner, token), generation == libraryGeneration, !Task.isCancelled else {
              return
            }
            let authorizedAfterRead = authorizeLibraryOfflineFallback(for: owner)
            guard matches(owner, token), generation == libraryGeneration, !Task.isCancelled else {
              return
            }
            if authorizedAfterRead, let cached, !cached.isEmpty, language == targetLanguage {
              acceptBookmarks(cached, revision: revision)
            }
          }
        }
        if matches(owner, token), generation == libraryGeneration {
          libraryMessage = failureMessage(error)
        }
      }
    }
  }

  @discardableResult
  func selectResolvedAuthenticated(
    _ marker: Marker,
    owner: String,
    token: UUID,
    expectedEvictionVersion: UInt64
  ) -> Bool {
    guard matches(owner, token),
      markerEvictionVersion(for: marker.id) == expectedEvictionVersion,
      revalidateActiveSession()
    else { return false }
    select(marker)
    return true
  }

  func select(_ marker: Marker) {
    closeDetail()
    guard let owner = user?.publicId, revalidateActiveSession() else { return }
    let token = epoch
    let generation = detailGeneration
    selectedMarker = marker
    detailState = .loading
    detailTask = Task {
      do {
        let data = try await api.send(
          AccountRequest(path: "api/markers/\(marker.id)", query: ["lang": language]))
        let current = try JSONDecoder().decode(Marker.self, from: data)
        guard current.id == marker.id, current.point != nil else {
          throw PlaceFailure.invalidResponse
        }
        guard matches(owner, token), generation == detailGeneration, revalidateActiveSession() else {
          return
        }
        selectedMarker = current
        detailState = .loaded
        if let url = PlacePresentation.imageURL(current.markImage, baseURL: api.baseURL) {
          do {
            let bytes = try await api.send(AccountRequest(path: String(url.path.dropFirst())))
            guard matches(owner, token), generation == detailGeneration, revalidateActiveSession()
            else { return }
            selectedPhoto = bytes
          } catch {
            guard matches(owner, token), generation == detailGeneration else { return }
            handle(error, owner: owner)
            guard matches(owner, token), generation == detailGeneration, revalidateActiveSession()
            else { return }
            photoFailed = true
          }
        }
      } catch {
        guard matches(owner, token), generation == detailGeneration else { return }
        handle(error, owner: owner)
        guard matches(owner, token), generation == detailGeneration else { return }
        let stillAuthorized = revalidateActiveSession()
        if (error as? AccountFailure)?.status == 404 {
          recordMarkerEviction(marker.id)
          libraryTask?.cancel()
          libraryGeneration = UUID()
          bookmarkTask?.cancel()
          bookmarkRevision = UUID()
          bookmarkOverrides.removeValue(forKey: marker.id)
          bookmarks.removeAll { $0.id == marker.id }
          created.removeAll { $0.id == marker.id }
          if let cache = offlineCache, let origin = api.baseURL {
            let authorizer = offlinePrivateAuthorizer(for: owner)
            enqueueCacheOp {
              await cache.removeFavorite(
                id: marker.id, origin: origin, owner: owner, isAuthorized: authorizer)
            }
          }
          if stillAuthorized {
            reloadLibrary()
          }
        }
        guard stillAuthorized, matches(owner, token), generation == detailGeneration else { return }
        if error is CancellationError || (error as? URLError)?.code == .cancelled { return }
        let failure: PlaceFailure
        if let known = error as? PlaceFailure {
          failure = known
        } else if error is DecodingError {
          failure = .invalidResponse
        } else if let transport = error as? URLError {
          failure = transport.code == .timedOut ? .timeout : .network
        } else if let response = error as? AccountFailure {
          failure = .http(response.status)
        } else {
          failure = .requestFailed
        }
        detailState = .failed(failure)
      }
    }
  }

  /// Evicts a marker denied with an authenticated 404 from this owner's in-memory library
  /// and all-language offline favorite snapshots so it cannot be reopened offline later.
  /// Pass the pre-request `expectedPrivateViewGeneration` so a late 404 arriving after
  /// `suspendPrivateView()` evicts the marker without reloading rows into a suspended view.
  func removeUnavailableMarker(
    _ id: Int64,
    owner: String,
    token: UUID,
    expectedPrivateViewGeneration: UInt64? = nil
  ) async {
    guard matches(owner, token) else { return }
    let startSuspension = expectedPrivateViewGeneration ?? privateViewGeneration
    recordMarkerEviction(id)
    libraryTask?.cancel()
    libraryGeneration = UUID()
    bookmarkTask?.cancel()
    bookmarkRevision = UUID()
    bookmarkOverrides.removeValue(forKey: id)
    bookmarks.removeAll { $0.id == id }
    created.removeAll { $0.id == id }
    if selectedMarker?.id == id { closeDetail() }
    if let cache = offlineCache, let origin = api.baseURL {
      let authorizer = offlinePrivateAuthorizer(for: owner)
      enqueueCacheOp {
        await cache.removeFavorite(
          id: id, origin: origin, owner: owner, isAuthorized: authorizer)
      }
      await flushPendingCacheOperations()
    }
    guard matches(owner, token), privateViewGeneration == startSuspension,
      revalidateActiveSession()
    else { return }
    reloadLibrary()
  }

  func deleteMarker(_ id: Int64) async -> Bool {
    guard id > 0, !isBusy, let owner = user?.publicId else { return false }
    let token = epoch
    let startSuspension = privateViewGeneration
    isBusy = true
    identityGeneration = UUID()
    message = nil
    defer { isBusy = false }
    do {
      try await verifyOwner(owner, token: token)
      _ = try await api.send(AccountRequest(path: "api/markers/\(id)", method: "DELETE"))
      guard matches(owner, token) else { return false }
      recordMarkerEviction(id)
      bookmarkTask?.cancel()
      bookmarkRevision = UUID()
      bookmarks.removeAll { $0.id == id }
      created.removeAll { $0.id == id }
      submissions.removeAll { $0.markerId == id }
      bookmarkOverrides.removeValue(forKey: id)
      if selectedMarker?.id == id { closeDetail() }
      if let cache = offlineCache, let origin = api.baseURL {
        let authorizer = offlinePrivateAuthorizer(for: owner)
        enqueueCacheOp {
          await cache.removePublicMarker(id: id, origin: origin)
          await cache.removeFavorite(
            id: id, origin: origin, owner: owner, isAuthorized: authorizer)
        }
      }
      onMarkerDeleted?(id)
      if privateViewGeneration == startSuspension && revalidateActiveSession() {
        reloadLibrary()
      }
      return true
    } catch {
      guard matches(owner, token) else { return false }
      handle(error, owner: owner)
      if (error as? AccountFailure)?.status == 409 {
        await reconcile()
      } else if matches(owner, token) {
        _ = revalidateActiveSession()
      }
      return false
    }
  }

  func placePhoto(_ url: URL) async throws -> Data {
    guard let owner = user?.publicId, let marker = selectedMarker,
      let allowedPath = allowedPhotoPath(for: url, marker: marker)
    else { throw AccountFailure(status: 404) }
    guard revalidateActiveSession(), matches(owner, epoch), selectedMarker?.id == marker.id else {
      throw CancellationError()
    }
    if let cached = selectedPhoto,
      let primary = PlacePresentation.imageURL(marker.markImage, baseURL: baseURL),
      primary.path == allowedPath
    {
      return cached
    }
    let token = epoch
    let generation = detailGeneration
    do {
      let bytes = try await api.send(AccountRequest(path: String(allowedPath.dropFirst())))
      guard matches(owner, token), generation == detailGeneration, revalidateActiveSession()
      else { throw CancellationError() }
      return bytes
    } catch {
      guard matches(owner, token), generation == detailGeneration else {
        throw CancellationError()
      }
      if (error as? AccountFailure)?.status == 401 {
        handle(error, owner: owner)
        throw CancellationError()
      } else if !revalidateActiveSession() {
        throw CancellationError()
      }
      throw error
    }
  }

  private func allowedPhotoPath(for url: URL, marker: Marker) -> String? {
    let candidates =
      [marker.markImage] + (marker.photos ?? []).map(\.url)
    for raw in candidates {
      guard let canonical = PlacePresentation.imageURL(raw, baseURL: baseURL) else { continue }
      if canonical.path == url.path { return canonical.path }
    }
    return nil
  }

  func closeDetail() {
    detailTask?.cancel()
    detailGeneration = UUID()
    selectedMarker = nil
    selectedOfflineOwner = nil
    selectedPhoto = nil
    photoFailed = false
    detailState = .idle
  }

  /// Shares the auth mutation gate: a logout/login cannot replace cookies between
  /// the owner check and a private contribution request. Release between chunks.
  func contributionRequest(
    _ request: AccountRequest, owner: String, token: UUID,
    waitForAccount: Bool = false,
    beforeSend: () throws -> Void = {}
  ) async throws -> Data {
    if waitForAccount {
      while isBusy || isChecking {
        guard matches(owner, token) else { throw CancellationError() }
        try await waitForAccountAccess()
        try Task.checkCancellation()
      }
      try Task.checkCancellation()
    }
    guard matches(owner, token), revalidateActiveSession(), matches(owner, token) else {
      throw CancellationError()
    }
    guard !isBusy, !isChecking else { throw ContributionFailure.accountBusy }
    isBusy = true
    identityGeneration = UUID()
    defer { isBusy = false }
    do {
      try await verifyOwner(owner, token: token)
      try Task.checkCancellation()
      try beforeSend()
      let data = try await api.send(request)
      try Task.checkCancellation()
      guard matches(owner, token), revalidateActiveSession(), matches(owner, token) else {
        throw CancellationError()
      }
      return data
    } catch {
      if matches(owner, token) {
        if (error as? AccountFailure)?.status == 401 {
          expire()
        } else {
          _ = revalidateActiveSession()
        }
      }
      throw error
    }
  }

  /// A user-initiated edit read may wait for startup/foreground identity checks.
  /// Writes still use the existing fail-fast gate and are never queued for replay.
  private func waitForAccountAccess() async throws {
    let id = UUID()
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation {
        (continuation: CheckedContinuation<Void, any Error>) in
        if Task.isCancelled {
          continuation.resume(throwing: CancellationError())
        } else if !isBusy && !isChecking {
          continuation.resume()
        } else {
          accountWaiters[id] = continuation
        }
      }
    } onCancel: {
      Task { @MainActor [weak self] in
        self?.accountWaiters.removeValue(forKey: id)?.resume(throwing: CancellationError())
      }
    }
  }

  private func resumeAccountWaiters() {
    guard !isBusy, !isChecking else { return }
    let waiters = Array(accountWaiters.values)
    accountWaiters.removeAll()
    for waiter in waiters { waiter.resume() }
  }

  private func writeUser(_ operation: () async throws -> AccountUser) async -> Bool {
    guard !isBusy, let owner = user?.publicId else { return false }
    let token = epoch
    isBusy = true
    identityGeneration = UUID()
    message = nil
    defer { isBusy = false }
    do {
      try await verifyOwner(owner, token: token)
      let updated = try await operation()
      guard matches(owner, token) else { return false }
      guard updated.publicId == owner else { throw AccountFailure(status: 401) }
      user = updated
      avatar = nil
      reloadLibrary()
      return true
    } catch {
      guard matches(owner, token) else { return false }
      handle(error, owner: owner)
      if (error as? AccountFailure)?.status == 409 {
        await reconcile()
      } else if matches(owner, token) {
        _ = revalidateActiveSession()
      }
      return false
    }
  }

  private func verifyOwner(_ owner: String, token: UUID) async throws {
    let current = try await api.user()
    guard matches(owner, token) else { throw CancellationError() }
    guard current.publicId == owner else {
      accept(current)
      reloadLibrary()
      message = AccountFailure(status: 409).message
      throw AccountFailure(status: 409)
    }
    user = current
  }

  @discardableResult private func reconcile(expectedPublicId: String? = nil) async -> Bool {
    do {
      let current = try await api.user()
      if let expectedPublicId, current.publicId != expectedPublicId {
        lastRestoreFailure = nil
        expire()
        return false
      }
      accept(current)
      reloadLibrary()
      return true
    } catch {
      if (error as? AccountFailure)?.status == 401 {
        lastRestoreFailure = nil
        expire()
        return true
      } else {
        hasVerifiedIdentity = false
        lastRestoreFailure = Self.mapRestoreFailure(error)
        message = failureMessage(error)
        if user != nil {
          _ = revalidateActiveSession()
        }
        return false
      }
    }
  }

  private func accept(_ value: AccountUser) {
    let previousOwner = user?.publicId ?? offlineCachedOwner ?? suspendedOfflineOwner
    let offlineSelectionToUpgrade =
      selectedOfflineOwner == value.publicId ? selectedMarker : nil
    if let previousOwner, previousOwner != value.publicId {
      // Switching between two accounts (or recovering online under a different owner than
      // the offline cache) wipes all private disk caches immediately.
      invalidatePrivateData()
    } else if user == nil {
      // Cold-start restore (or fresh login after an explicit wipe): reset in-memory state
      // and prune any other owner's files, while preserving this owner's cached favorites.
      invalidatePrivateData(preservingOwnerOnDisk: value.publicId)
    }
    if deleteAccountLockedOwner != value.publicId {
      deleteAccountLockedOwner = nil
      deleteAccountLockedUntil = .distantPast
    }
    user = value
    offlineCachedOwner = nil
    suspendedOfflineOwner = nil
    hasSuspendedOfflineSession = false
    lastRestoreFailure = nil
    hasVerifiedIdentity = true
    api.recordSessionOwner(value.publicId)
    if let offlineSelectionToUpgrade {
      select(offlineSelectionToUpgrade)
    }
  }

  private func matches(_ owner: String, _ token: UUID) -> Bool {
    user?.publicId == owner && epoch == token
  }
  private func expire() {
    api.clearSession()
    invalidatePrivateData()
    deleteAccountLockedOwner = nil
    deleteAccountLockedUntil = .distantPast
    user = nil
    hasVerifiedIdentity = true
  }

  private func invalidatePrivateData(preservingOwnerOnDisk ownerToPreserve: String? = nil) {
    if ownerToPreserve == nil && (offlineCachedOwner != nil || selectedOfflineOwner != nil) {
      onOfflineFavoritesInvalidated?()
    }
    onPrivateDataInvalidated?()
    epoch = UUID()
    identityGeneration = UUID()
    privateViewGeneration += 1
    libraryTask?.cancel()
    bookmarkTask?.cancel()
    bookmarkRevision = UUID()
    bookmarkOverrides.removeAll()
    evictedMarkers.removeAll()
    hasLoadedBookmarks = false
    bookmarkStatusLoading = false
    libraryGeneration = UUID()
    libraryLoading = false
    libraryMessage = nil
    submissionsMessage = nil
    offlineCachedOwner = nil
    selectedOfflineOwner = nil
    suspendedOfflineOwner = nil
    hasSuspendedOfflineSession = false
    bookmarks = []
    created = []
    submissions = []
    submissionsSupported = true
    avatar = nil
    reportLockedOwner = nil
    reportLockedUntil = .distantPast
    closeDetail()
    if let cache = offlineCache {
      let origin = api.baseURL
      enqueueCacheOp {
        if let ownerToPreserve {
          await cache.clearPrivateData(exceptOwner: ownerToPreserve, origin: origin)
        } else {
          await cache.clearPrivateData()
        }
      }
    }
  }

  private func persistFavorites(_ values: [Marker], owner: String, token: UUID, language: String) {
    guard let cache = offlineCache, let origin = api.baseURL,
      api.canServeOfflinePrivateData(for: owner)
    else { return }
    let authorizer = offlinePrivateAuthorizer(for: owner)
    enqueueCacheOp { [weak self] in
      let generation = await cache.currentPrivateGeneration()
      let stillValid = await MainActor.run {
        guard let self else { return false }
        return self.matches(owner, token) && self.api.canServeOfflinePrivateData(for: owner)
      }
      guard stillValid else { return }
      await cache.saveFavorites(
        values, origin: origin, owner: owner, language: language, generation: generation,
        isAuthorized: authorizer)
    }
  }

  private func enqueueCacheOp(_ operation: @escaping @Sendable () async -> Void) {
    let previous = cacheOpsTask
    cacheOpsVersion += 1
    cacheOpsTask = Task {
      await previous?.value
      await operation()
    }
  }

  private func handle(_ error: Error, owner: String) {
    guard user?.publicId == owner else { return }
    if (error as? AccountFailure)?.status == 401 { expire() }
    message = failureMessage(error)
  }

  private static func mapRestoreFailure(_ error: Error) -> PlaceFailure {
    if let urlError = error as? URLError {
      return urlError.code == .timedOut ? .timeout : .network
    }
    if let accountFailure = error as? AccountFailure {
      return .http(accountFailure.status)
    }
    return .requestFailed
  }

  func failureMessage(_ error: Error) -> String {
    if error is SessionStorageFailure {
      return String(appLocalized: "Could not save your session securely. Please try again.")
    }
    if let error = error as? URLError {
      switch error.code {
      case .notConnectedToInternet, .dataNotAllowed:
        return String(
          appLocalized:
            "No internet connection. Check your connection and allow Lycoris to use Wi-Fi or cellular data in Settings.",
          table: "Network")
      case .timedOut:
        return String(appLocalized: "The request timed out. Please try again.", table: "Network")
      default: break
      }
    }
    return (error as? AccountFailure)?.message ?? AccountFailure(status: 0).message
  }
}
