import CryptoKit
import Foundation
import Security
import Synchronization

/// Identification of the backend session cookie(s):
/// - `.known(name)`: exact verified session cookie name (e.g. `LYCORIS_SESSION`, or a sole
///   persistent HttpOnly cookie observed on a verified successful login/register). May authorize
///   both warm sessions and offline private cache reads while that exact cookie is unexpired.
/// - `.liveOnly(names)`: multiple non-default persistent HttpOnly cookies (or upgraded non-default
///   cookies without a fresh login). NEVER authorizes offline private cache reads; warm sessions
///   require EVERY listed cookie name to remain present and unexpired in live storage right now.
enum SessionCookieIdentification: Equatable, Sendable {
  case known(String)
  case liveOnly(Set<String>)
}

enum LocalSessionState: Equatable, Sendable {
  /// Session is locally valid; `offlinePrivateAllowed` is true ONLY when a known, unambiguous
  /// session cookie matches the cryptographically bound owner digest (never `.liveOnly`).
  case valid(offlinePrivateAllowed: Bool)
  case expired
  case temporarilyUnavailable

  var isValid: Bool {
    if case .valid = self { return true }
    return false
  }

  var allowsOfflinePrivateData: Bool {
    if case .valid(let allowed) = self { return allowed }
    return false
  }
}

enum PersistedOwnerState: Equatable, Sendable {
  case valid(String)
  case expired
  case temporarilyUnavailable
}

/// URLSession's cookie disk writes may lag an immediate process termination.
/// Snapshot only this service's persistent cookies synchronously in the device-only Keychain.
struct SessionCookieVault: Sendable {
  typealias KeychainWriter = @Sendable ([String: Any], [String: Any]) -> OSStatus
  typealias KeychainReader = @Sendable ([String: Any]) -> (OSStatus, Data?)
  typealias KeychainDeleter = @Sendable ([String: Any]) -> OSStatus

  enum RestoreResult: Equatable, Sendable {
    case completed
    case temporarilyUnavailable(OSStatus)
  }

  private final class RestoreTracker: Sendable {
    let pending = Mutex<Bool>(false)
  }

  let origin: URL
  let service: String
  let installSentinelKey: String
  private let writeKeychain: KeychainWriter
  private let readKeychain: KeychainReader
  private let deleteKeychain: KeychainDeleter
  private let restoreTracker = RestoreTracker()
  static let defaultSessionCookieName = "LYCORIS_SESSION"
  static let defaultService = "com.lycoris.maps.session-cookies"
  static let defaultInstallSentinelKey = "com.lycoris.maps.session-cookies.installed"
  private static let vaultLock = Mutex<Void>(())

  init(
    origin: URL,
    service: String = SessionCookieVault.defaultService,
    installSentinelKey: String = SessionCookieVault.defaultInstallSentinelKey,
    writeKeychain: KeychainWriter? = nil,
    readKeychain: KeychainReader? = nil,
    deleteKeychain: KeychainDeleter? = nil
  ) {
    self.origin = origin
    self.service = service
    self.installSentinelKey = installSentinelKey
    self.writeKeychain = writeKeychain ?? Self.defaultKeychainWrite
    self.readKeychain = readKeychain ?? Self.defaultKeychainRead
    self.deleteKeychain = deleteKeychain ?? Self.defaultKeychainDelete
  }

  private static func defaultKeychainRead(_ query: [String: Any]) -> (OSStatus, Data?) {
    var value: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &value)
    return (status, value as? Data)
  }

  private static func defaultKeychainDelete(_ query: [String: Any]) -> OSStatus {
    SecItemDelete(query as CFDictionary)
  }

  private var pendingWipeKey: String {
    let digest = SHA256.hash(data: Data("\(service)|\(origin.absoluteString)".utf8))
      .prefix(12).map { String(format: "%02x", $0) }.joined()
    return "\(installSentinelKey).pending-wipe.\(digest)"
  }

  private static func defaultKeychainWrite(
    _ query: [String: Any], _ attributes: [String: Any]
  ) -> OSStatus {
    let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
    if status == errSecItemNotFound {
      var item = query
      item.merge(attributes) { _, new in new }
      return SecItemAdd(item as CFDictionary, nil)
    }
    return status
  }

  // Use a canonical root path when asking Foundation for origin cookies.
  var cookieURL: URL {
    var components = URLComponents(url: origin, resolvingAgainstBaseURL: false)!
    if components.path.isEmpty { components.path = "/" }
    return components.url!
  }
  private var key: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: origin.absoluteString,
    ]
  }
  private var ownerKey: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: "owner:\(origin.absoluteString)",
    ]
  }
  private var sessionCookieNameKey: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: "session-cookie-name:\(origin.absoluteString)",
    ]
  }

  @discardableResult
  func restore(into storage: HTTPCookieStorage, now: Date = Date()) -> RestoreResult {
    Self.vaultLock.withLock { _ in
      restoreUnlocked(into: storage, now: now)
    }
  }

  private func restoreUnlocked(into storage: HTTPCookieStorage, now: Date = Date()) -> RestoreResult
  {
    // Legacy shared cookies live inside the app container and vanish on uninstall, so
    // their presence when the sentinel is absent proves an in-place upgrade rather than
    // a fresh reinstall.
    let hadLegacyCookies = !matchingCookies(in: HTTPCookieStorage.shared).isEmpty
    purgeLegacySharedCookies()
    if !UserDefaults.standard.bool(forKey: installSentinelKey) {
      if !hadLegacyCookies {
        // Keychain items survive app uninstall on iOS; wipe stale sessions on fresh install.
        // Only mark the sentinel complete once deletion actually succeeds so a transient
        // Keychain error retries the wipe on the next launch instead of restoring old data.
        let serviceQuery: [String: Any] = [
          kSecClass as String: kSecClassGenericPassword,
          kSecAttrService as String: service,
        ]
        let status = deleteKeychain(serviceQuery)
        for cookie in matchingCookies(in: storage) { storage.deleteCookie(cookie) }
        if status == errSecSuccess || status == errSecItemNotFound {
          UserDefaults.standard.set(true, forKey: installSentinelKey)
          UserDefaults.standard.removeObject(forKey: pendingWipeKey)
          restoreTracker.pending.withLock { $0 = false }
          return .completed
        }
        restoreTracker.pending.withLock { $0 = true }
        return .temporarilyUnavailable(status)
      }
      UserDefaults.standard.set(true, forKey: installSentinelKey)
    }
    return restoreSnapshotUnlocked(into: storage, now: now)
  }

  private func ensureRestoredUnlocked(
    into storage: HTTPCookieStorage, now: Date = Date()
  ) -> RestoreResult {
    guard restoreTracker.pending.withLock({ $0 }) else { return .completed }
    return restoreUnlocked(into: storage, now: now)
  }

  private func matchingCookies(in storage: HTTPCookieStorage) -> [HTTPCookie] {
    let host = cookieURL.host?.lowercased()
    var seen = Set<HTTPCookie>()
    var result: [HTTPCookie] = []
    for cookie in (storage.cookies(for: cookieURL) ?? []) + (storage.cookies ?? []) {
      let domain = cookie.domain.trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased()
      let matchesOrigin =
        host == nil
        || domain == host
        || (host?.hasSuffix(".\(domain)") ?? false)
      if matchesOrigin, seen.insert(cookie).inserted {
        result.append(cookie)
      }
    }
    return result
  }

  private func purgeLegacySharedCookies() {
    let shared = HTTPCookieStorage.shared
    for cookie in matchingCookies(in: shared) {
      shared.deleteCookie(cookie)
    }
  }

  private func flushPendingWipe() -> Bool {
    guard UserDefaults.standard.bool(forKey: pendingWipeKey) else { return true }
    let status = deleteKeychain(key)
    if status == errSecSuccess || status == errSecItemNotFound {
      UserDefaults.standard.removeObject(forKey: pendingWipeKey)
      return true
    }
    return false
  }

  private func schedulePendingWipe() {
    UserDefaults.standard.set(true, forKey: pendingWipeKey)
    _ = flushPendingWipe()
  }

  private func restoreSnapshotUnlocked(
    into storage: HTTPCookieStorage, now: Date = Date()
  ) -> RestoreResult {
    // Honor any durable revocation wipe that could not complete while Keychain I/O was unavailable.
    if UserDefaults.standard.bool(forKey: pendingWipeKey) {
      for cookie in matchingCookies(in: storage) { storage.deleteCookie(cookie) }
      _ = flushPendingWipe()
      restoreTracker.pending.withLock { $0 = false }
      return .completed
    }
    let payload: StoredVaultPayload
    switch readStoredPayload() {
    case .found(let found):
      payload = found
    case .notFound:
      restoreTracker.pending.withLock { $0 = false }
      return .completed
    case .unreadable(let status):
      // Keep restore pending so the next request or revalidation retries once Keychain recovers
      // instead of sending a cookieless /api/me that triggers a bogus 401 expiry.
      restoreTracker.pending.withLock { $0 = true }
      return .temporarilyUnavailable(status)
    }
    let cookies = Self.cookies(from: payload.cookies, now: now)
    // The snapshot also records an empty jar after logout, overriding any stale cookies.
    for cookie in matchingCookies(in: storage) { storage.deleteCookie(cookie) }
    for cookie in cookies {
      storage.setCookie(cookie)
    }
    // Migrate pre-1.2.0 upgraded Keychain snapshots safely in a single atomic vault payload:
    // - If `LYCORIS_SESSION` existed in the snapshot (live OR expired), bind `.known("LYCORIS_SESSION")`.
    // - Otherwise, NEVER promote an unverified non-default cookie to offline proof; bind `.liveOnly`
    //   for the live persistent HttpOnly names so upgraded custom-cookie online sessions survive
    //   without ever allowing an analytics cookie to unlock offline favorites.
    if payload.identification == nil, !payload.cookies.isEmpty {
      let migrated: SessionCookieIdentification
      if payload.cookies.contains(where: { $0.httpOnly && $0.name == Self.defaultSessionCookieName })
      {
        migrated = .known(Self.defaultSessionCookieName)
      } else {
        let liveHttpOnlyNames = Set(
          cookies.filter {
            $0.isHTTPOnly && !$0.isSessionOnly && ($0.expiresDate ?? .distantPast) > now
          }.map(\.name))
        migrated = .liveOnly(liveHttpOnlyNames)
      }
      if let encoded = try? JSONEncoder().encode(
        StoredVaultPayload(
          cookies: payload.cookies,
          identification: StoredIdentification(migrated),
          boundOwner: nil))
      {
        let attributes: [String: Any] = [
          kSecValueData as String: encoded,
          kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        _ = writeKeychain(key, attributes)
      }
    }
    restoreTracker.pending.withLock { $0 = false }
    return .completed
  }

  func cookies(from storage: HTTPCookieStorage, for url: URL) -> [HTTPCookie] {
    Self.vaultLock.withLock { _ in
      storage.cookies(for: url) ?? []
    }
  }

  /// Retries any incomplete cold-start cookie restoration under `vaultLock` before reading
  /// outbound cookies for `url`. When `requireRestored` is `true` and Keychain is still
  /// transiently unreadable, throws `SessionStorageFailure` so session-reading requests like
  /// `/api/me` never go out cookieless and trigger a bogus 401 wipe of valid persisted credentials.
  func outboundCookies(
    from storage: HTTPCookieStorage,
    for url: URL,
    requireRestored: Bool = true,
    now: Date = Date()
  ) throws -> [HTTPCookie] {
    try Self.vaultLock.withLock { _ in
      if case .temporarilyUnavailable(let status) = ensureRestoredUnlocked(into: storage, now: now),
        requireRestored
      {
        throw SessionStorageFailure(status: status)
      }
      return storage.cookies(for: url) ?? []
    }
  }

  func save(
    from storage: HTTPCookieStorage,
    sessionCookie: SessionCookieIdentification? = nil
  ) throws {
    try Self.vaultLock.withLock { _ in
      try saveUnlocked(from: storage, sessionCookie: sessionCookie)
    }
  }

  /// Atomically installs cookies from a validated accepted response into `storage`
  /// and persists the updated jar to Keychain under `vaultLock`.
  /// When `replacingSession` is `true` (an accepted `api/login` / `api/register` exchange),
  /// prior origin cookies are cleared before installing `incoming` so a login/register response
  /// with missing or non-session `Set-Cookie` headers can never retain a prior account's session.
  /// If the Keychain write fails, restores `storage` to its pre-call cookies EXCEPT any cookies
  /// explicitly revoked by `incoming` (scheduling a durable pending wipe so revocations are
  /// never rolled back across live storage or relaunch).
  func applyAcceptedCookies(
    _ incoming: [HTTPCookie],
    into storage: HTTPCookieStorage,
    sessionCookie: SessionCookieIdentification? = nil,
    replacingSession: Bool = false,
    now: Date = Date()
  ) throws {
    try Self.vaultLock.withLock { _ in
      if !replacingSession,
        case .temporarilyUnavailable(let status) = ensureRestoredUnlocked(into: storage, now: now)
      {
        throw SessionStorageFailure(status: status)
      }
      let priorCookies = matchingCookies(in: storage)
      let revoked = incoming.filter {
        !$0.isSessionOnly && ($0.expiresDate ?? .distantFuture) <= now
      }
      if replacingSession {
        for cookie in priorCookies {
          storage.deleteCookie(cookie)
        }
      }
      for cookie in incoming {
        storage.setCookie(cookie)
      }
      do {
        try saveUnlocked(
          from: storage,
          sessionCookie: replacingSession ? (sessionCookie ?? .liveOnly([])) : sessionCookie,
          now: now)
      } catch {
        for cookie in matchingCookies(in: storage) {
          storage.deleteCookie(cookie)
        }
        var revokedAnyPrior = false
        for cookie in priorCookies {
          if revoked.contains(where: { Self.matchesCookieIdentity(cookie, $0) }) {
            revokedAnyPrior = true
          } else {
            storage.setCookie(cookie)
          }
        }
        if revokedAnyPrior || !revoked.isEmpty {
          schedulePendingWipe()
        }
        throw error
      }
    }
  }

  /// Applies ONLY explicit cookie revocations (`Max-Age=0` / past `Expires`) from a rejected
  /// auth or non-2xx response, matching exact `(name, domain, path)` cookie identity so a
  /// subpath revocation never removes a valid root-path session. Never installs or extends
  /// any unexpired cookie. Always checks the persisted Keychain jar even if live storage is
  /// empty, and records a durable pending-wipe flag if Keychain I/O fails so relaunch can
  /// never resurrect a revoked cookie.
  func applyRevocationsOnly(
    from incoming: [HTTPCookie],
    into storage: HTTPCookieStorage,
    now: Date = Date()
  ) {
    let revoked = incoming.filter {
      !$0.isSessionOnly && ($0.expiresDate ?? .distantFuture) <= now
    }
    guard !revoked.isEmpty else { return }
    Self.vaultLock.withLock { _ in
      var removedFromStorage = false
      for existing in matchingCookies(in: storage) {
        if revoked.contains(where: { Self.matchesCookieIdentity(existing, $0) }) {
          storage.deleteCookie(existing)
          removedFromStorage = true
        }
      }
      if UserDefaults.standard.bool(forKey: pendingWipeKey) {
        _ = flushPendingWipe()
        return
      }
      let priorPayload: StoredVaultPayload
      switch readStoredPayload() {
      case .found(let payload):
        priorPayload = payload
      case .notFound:
        return
      case .unreadable:
        // Cannot inspect or rewrite the persisted jar safely: record a durable wipe so
        // relaunch deletes the old jar once Keychain recovers.
        schedulePendingWipe()
        return
      }
      let filteredStored = priorPayload.cookies.filter { record in
        guard record.expires > now else { return false }
        return !revoked.contains(where: { Self.matchesStoredIdentity(record, $0) })
      }
      let removedFromVault = filteredStored.count != priorPayload.cookies.count
      guard removedFromStorage || removedFromVault else { return }
      let remaining = Self.cookies(from: filteredStored, now: now)
      let resolvedId = Self.resolvedIdentification(from: priorPayload)
      let retainedOwner = Self.validatedBoundOwner(
        priorPayload.boundOwner, identification: resolvedId, cookies: remaining, now: now)
      var persisted = false
      if let data = try? JSONEncoder().encode(
        StoredVaultPayload(
          cookies: filteredStored,
          identification: priorPayload.identification,
          boundOwner: retainedOwner))
      {
        let attributes: [String: Any] = [
          kSecValueData as String: data,
          kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        persisted = (writeKeychain(key, attributes) == errSecSuccess)
      }
      if !persisted {
        // Never leave the revoked cookie persisted in Keychain across relaunch.
        schedulePendingWipe()
      }
    }
  }

  private func saveUnlocked(
    from storage: HTTPCookieStorage,
    sessionCookie: SessionCookieIdentification? = nil,
    now: Date = Date()
  ) throws {
    // If an earlier startup reinstall wipe failed transiently and Keychain has now recovered,
    // complete the service-wide wipe BEFORE persisting new credentials so the next launch
    // does not erase this newly authenticated session.
    if !UserDefaults.standard.bool(forKey: installSentinelKey) {
      let serviceQuery: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
      ]
      let wipeStatus = deleteKeychain(serviceQuery)
      guard wipeStatus == errSecSuccess || wipeStatus == errSecItemNotFound else {
        throw SessionStorageFailure(status: wipeStatus)
      }
      UserDefaults.standard.set(true, forKey: installSentinelKey)
      UserDefaults.standard.removeObject(forKey: pendingWipeKey)
    }
    if sessionCookie == nil, UserDefaults.standard.bool(forKey: pendingWipeKey) {
      guard flushPendingWipe() else {
        throw SessionStorageFailure(status: errSecIO)
      }
    }
    let cookies = storage.cookies(for: cookieURL) ?? []
    let effectiveId: StoredIdentification?
    let effectiveOwner: BoundOwnerRecord?
    if let sessionCookie {
      // Fresh login/register atomically replaces cookies, identification, and clears any prior
      // owner binding in a single Keychain item write (zero multi-item split-brain).
      effectiveId = StoredIdentification(sessionCookie)
      effectiveOwner = nil
    } else {
      switch readStoredPayload() {
      case .found(let prior):
        if let priorId = prior.identification {
          effectiveId = priorId
        } else if !prior.cookies.isEmpty {
          effectiveId = StoredIdentification(Self.inferLegacyIdentification(from: prior.cookies))
        } else {
          effectiveId = nil
        }
        let resolvedId = effectiveId?.identification ?? Self.inferLegacyIdentification(from: prior.cookies)
        effectiveOwner = Self.validatedBoundOwner(
          prior.boundOwner, identification: resolvedId, cookies: cookies, now: now)
      case .notFound:
        effectiveId = nil
        effectiveOwner = nil
      case .unreadable(let status):
        // Never overwrite an unreadable vault payload with nil identification (which would
        // weaken a .liveOnly multi-cookie requirement to surviving cookies).
        throw SessionStorageFailure(status: status)
      }
    }
    // Persist the cookie jar, identification, and bound owner atomically in ONE Keychain item.
    let payload = StoredVaultPayload(
      cookies: Self.makeRecords(cookies, now: now),
      identification: effectiveId,
      boundOwner: effectiveOwner)
    let data = try JSONEncoder().encode(payload)
    let attributes: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    let status = writeKeychain(key, attributes)
    guard status == errSecSuccess else { throw SessionStorageFailure(status: status) }
    // A fresh accepted login/register cleanly replaces any prior revoked jar or pending cold-start restore.
    if sessionCookie != nil {
      UserDefaults.standard.removeObject(forKey: pendingWipeKey)
      restoreTracker.pending.withLock { $0 = false }
    }
  }

  private static func matchesCookieIdentity(_ lhs: HTTPCookie, _ rhs: HTTPCookie) -> Bool {
    lhs.name == rhs.name
      && lhs.domain.lowercased() == rhs.domain.lowercased()
      && lhs.path == rhs.path
  }

  private static func matchesStoredIdentity(_ lhs: StoredCookie, _ rhs: HTTPCookie) -> Bool {
    lhs.name == rhs.name
      && lhs.domain.lowercased() == rhs.domain.lowercased()
      && lhs.path == rhs.path
  }

  func saveOwner(
    _ publicId: String,
    matching storage: HTTPCookieStorage?,
    now: Date = Date()
  ) {
    let trimmed = publicId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    Self.vaultLock.withLock { _ in
      // Cryptographically bind the offline owner to the exact live session cookie value inside
      // the single atomic vault payload so cookie, identification, and owner never diverge.
      guard !UserDefaults.standard.bool(forKey: pendingWipeKey),
        let storage,
        case .completed = ensureRestoredUnlocked(into: storage, now: now),
        case .found(let prior) = readStoredPayload()
      else { return }
      let resolvedId = Self.resolvedIdentification(from: prior)
      let boundOwner: BoundOwnerRecord?
      if case .known(let expectedName) = resolvedId,
        let cookie = Self.validSessionCookie(
          in: storage.cookies(for: cookieURL) ?? [],
          sessionCookieName: expectedName,
          now: now)
      {
        boundOwner = BoundOwnerRecord(
          publicId: trimmed, sessionCookieDigest: Self.cookieDigest(cookie))
      } else {
        boundOwner = nil
      }
      guard let data = try? JSONEncoder().encode(
        StoredVaultPayload(
          cookies: prior.cookies,
          identification: prior.identification,
          boundOwner: boundOwner))
      else { return }
      let attributes: [String: Any] = [
        kSecValueData as String: data,
        kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      ]
      _ = writeKeychain(key, attributes)
    }
  }

  /// Evaluates the persisted offline session owner against the live cookie jar while
  /// distinguishing transient Keychain read unavailability (`.temporarilyUnavailable`) from
  /// genuine expiration, absence, ambiguity, or ownership mismatch (`.expired`).
  func persistedOwnerState(
    matching storage: HTTPCookieStorage?, now: Date = Date()
  ) -> PersistedOwnerState {
    Self.vaultLock.withLock { _ in
      guard !UserDefaults.standard.bool(forKey: pendingWipeKey), let storage else {
        return .expired
      }
      if case .temporarilyUnavailable = ensureRestoredUnlocked(into: storage, now: now) {
        return .temporarilyUnavailable
      }
      let payload: StoredVaultPayload
      switch readStoredPayload() {
      case .found(let found):
        payload = found
      case .notFound:
        return .expired
      case .unreadable:
        return .temporarilyUnavailable
      }
      let cookies = storage.cookies(for: cookieURL) ?? []
      let resolvedId = Self.resolvedIdentification(from: payload)
      guard let validOwner = Self.validatedBoundOwner(
        payload.boundOwner, identification: resolvedId, cookies: cookies, now: now)
      else { return .expired }
      return .valid(validOwner.publicId)
    }
  }

  /// Returns the last verified owner publicId ONLY when a known, unambiguous, unexpired
  /// session cookie exists right now AND its exact value matches the bound owner digest.
  func loadOwner(matching storage: HTTPCookieStorage?, now: Date = Date()) -> String? {
    if case .valid(let owner) = persistedOwnerState(matching: storage, now: now) {
      return owner
    }
    return nil
  }

  /// Evaluates a live warm session against the live cookie jar right now while distinguishing
  /// transient Keychain read unavailability (`.temporarilyUnavailable`) from genuine expiration
  /// or ownership mismatch (`.expired`), so a transient Keychain hiccup denies private access
  /// temporarily without permanently wiping credentials or signing the user out.
  func warmSessionState(
    matching storage: HTTPCookieStorage?, owner: String, now: Date = Date()
  ) -> LocalSessionState {
    Self.vaultLock.withLock { _ in
      guard !UserDefaults.standard.bool(forKey: pendingWipeKey), let storage else {
        return .expired
      }
      if case .temporarilyUnavailable = ensureRestoredUnlocked(into: storage, now: now) {
        return .temporarilyUnavailable
      }
      let payload: StoredVaultPayload
      switch readStoredPayload() {
      case .found(let found):
        payload = found
      case .notFound:
        return .expired
      case .unreadable:
        return .temporarilyUnavailable
      }
      let cookies = storage.cookies(for: cookieURL) ?? []
      let resolvedId = Self.resolvedIdentification(from: payload)
      switch resolvedId {
      case .known:
        guard let validOwner = Self.validatedBoundOwner(
          payload.boundOwner, identification: resolvedId, cookies: cookies, now: now)
        else { return .expired }
        return validOwner.publicId == owner
          ? .valid(offlinePrivateAllowed: true)
          : .expired
      case .liveOnly(let names):
        guard !names.isEmpty else { return .expired }
        return names.allSatisfy({ name in
          Self.hasValidSessionCookie(in: cookies, sessionCookieName: name, now: now)
        }) ? .valid(offlinePrivateAllowed: false) : .expired
      }
    }
  }

  /// Convenience boolean view of `warmSessionState` (true ONLY when `.valid`).
  func hasValidWarmSession(
    matching storage: HTTPCookieStorage?, owner: String, now: Date = Date()
  ) -> Bool {
    warmSessionState(matching: storage, owner: owner, now: now).isValid
  }

  private static func resolvedIdentification(
    from payload: StoredVaultPayload
  ) -> SessionCookieIdentification {
    if let stored = payload.identification?.identification {
      return stored
    }
    return inferLegacyIdentification(from: payload.cookies)
  }

  private static func validatedBoundOwner(
    _ bound: BoundOwnerRecord?,
    identification: SessionCookieIdentification,
    cookies: [HTTPCookie],
    now: Date
  ) -> BoundOwnerRecord? {
    guard case .known(let expectedName) = identification,
      let cookie = validSessionCookie(in: cookies, sessionCookieName: expectedName, now: now),
      let bound,
      !bound.publicId.isEmpty,
      bound.sessionCookieDigest == cookieDigest(cookie)
    else { return nil }
    return bound
  }

  private enum PayloadReadResult {
    case found(StoredVaultPayload)
    case notFound
    case unreadable(OSStatus)
  }

  private func readStoredPayload() -> PayloadReadResult {
    var query = key
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    let (status, data) = readKeychain(query)
    if status == errSecItemNotFound { return .notFound }
    guard status == errSecSuccess,
      let data,
      let payload = try? Self.decodePayload(data)
    else { return .unreadable(status == errSecSuccess ? errSecDecode : status) }
    return .found(payload)
  }

  private func loadStoredPayload() -> StoredVaultPayload? {
    if case .found(let payload) = readStoredPayload() {
      return payload
    }
    return nil
  }

  private static func inferLegacyIdentification(
    from cookies: [StoredCookie]
  ) -> SessionCookieIdentification {
    if cookies.contains(where: { $0.httpOnly && $0.name == Self.defaultSessionCookieName }) {
      return .known(Self.defaultSessionCookieName)
    }
    return .liveOnly(Set(cookies.filter(\.httpOnly).map(\.name)))
  }

  func clear(from storage: HTTPCookieStorage? = nil) {
    Self.vaultLock.withLock { _ in
      purgeLegacySharedCookies()
      if let storage {
        for cookie in matchingCookies(in: storage) {
          storage.deleteCookie(cookie)
        }
      }
      let status = deleteKeychain(key)
      _ = deleteKeychain(ownerKey)
      _ = deleteKeychain(sessionCookieNameKey)
      if status == errSecSuccess || status == errSecItemNotFound {
        UserDefaults.standard.removeObject(forKey: pendingWipeKey)
      } else {
        UserDefaults.standard.set(true, forKey: pendingWipeKey)
      }
      restoreTracker.pending.withLock { $0 = false }
    }
  }

  private static func cookieDigest(_ cookie: HTTPCookie) -> String {
    let material = Data("\(cookie.name)\0\(cookie.value)".utf8)
    return SHA256.hash(data: material).map { String(format: "%02x", $0) }.joined()
  }

  static func validSessionCookie(
    in cookies: [HTTPCookie],
    sessionCookieName: String = defaultSessionCookieName,
    now: Date = Date()
  ) -> HTTPCookie? {
    cookies.first { cookie in
      guard cookie.name == sessionCookieName,
        cookie.isHTTPOnly,
        !cookie.isSessionOnly,
        let expires = cookie.expiresDate
      else { return false }
      return expires > now
    }
  }

  static func hasValidSessionCookie(
    in cookies: [HTTPCookie],
    sessionCookieName: String = defaultSessionCookieName,
    now: Date = Date()
  ) -> Bool {
    validSessionCookie(in: cookies, sessionCookieName: sessionCookieName, now: now) != nil
  }

  private static func makeRecords(_ cookies: [HTTPCookie], now: Date) -> [StoredCookie] {
    cookies.compactMap { cookie -> StoredCookie? in
      guard let expires = cookie.expiresDate, expires > now, !cookie.isSessionOnly else {
        return nil
      }
      return StoredCookie(
        name: cookie.name, value: cookie.value, domain: cookie.domain,
        path: cookie.path, secure: cookie.isSecure, httpOnly: cookie.isHTTPOnly,
        expires: expires, ports: cookie.portList?.map(\.intValue))
    }
  }

  static func encode(_ cookies: [HTTPCookie], now: Date = Date()) throws -> Data {
    try JSONEncoder().encode(makeRecords(cookies, now: now))
  }

  private static func decodePayload(_ data: Data) throws -> StoredVaultPayload {
    if let payload = try? JSONDecoder().decode(StoredVaultPayload.self, from: data) {
      return payload
    }
    let legacy = try JSONDecoder().decode([StoredCookie].self, from: data)
    return StoredVaultPayload(cookies: legacy, identification: nil, boundOwner: nil)
  }

  private static func cookies(from records: [StoredCookie], now: Date) -> [HTTPCookie] {
    records.compactMap { record in
      guard record.expires > now else { return nil }
      var properties: [HTTPCookiePropertyKey: Any] = [
        .name: record.name, .value: record.value, .domain: record.domain,
        .path: record.path, .expires: record.expires,
      ]
      if record.secure { properties[.secure] = "TRUE" }
      if record.httpOnly { properties[HTTPCookiePropertyKey("HttpOnly")] = "TRUE" }
      // Darwin reports [] for unrestricted cookies; Port="" incorrectly restricts them to port 0.
      if let ports = record.ports, !ports.isEmpty {
        properties[.port] = ports.map(String.init).joined(separator: ",")
      }
      return HTTPCookie(properties: properties)
    }
  }

  static func decode(_ data: Data, now: Date = Date()) throws -> [HTTPCookie] {
    cookies(from: try decodePayload(data).cookies, now: now)
  }
}

struct SessionStorageFailure: Error, Equatable { let status: OSStatus }

private struct BoundOwnerRecord: Codable {
  let publicId: String
  let sessionCookieDigest: String
}

private struct StoredVaultPayload: Codable {
  let cookies: [StoredCookie]
  let identification: StoredIdentification?
  let boundOwner: BoundOwnerRecord?
}

private enum StoredIdentification: Codable, Equatable {
  case known(String)
  case liveOnly([String])

  init(_ value: SessionCookieIdentification) {
    switch value {
    case .known(let name): self = .known(name)
    case .liveOnly(let names): self = .liveOnly(names.sorted())
    }
  }

  var identification: SessionCookieIdentification? {
    switch self {
    case .known(let name) where !name.isEmpty: return .known(name)
    case .liveOnly(let names): return .liveOnly(Set(names))
    default: return nil
    }
  }
}

private struct StoredCookie: Codable {
  let name: String
  let value: String
  let domain: String
  let path: String
  let secure: Bool
  let httpOnly: Bool
  let expires: Date
  let ports: [Int]?
}
