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

/// URLSession's cookie disk writes may lag an immediate process termination.
/// Snapshot only this service's persistent cookies synchronously in the device-only Keychain.
struct SessionCookieVault: Sendable {
  typealias KeychainWriter = @Sendable ([String: Any], [String: Any]) -> OSStatus
  typealias KeychainReader = @Sendable ([String: Any]) -> (OSStatus, Data?)
  typealias KeychainDeleter = @Sendable ([String: Any]) -> OSStatus

  let origin: URL
  let service: String
  let installSentinelKey: String
  private let writeKeychain: KeychainWriter
  private let readKeychain: KeychainReader
  private let deleteKeychain: KeychainDeleter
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

  func restore(into storage: HTTPCookieStorage, now: Date = Date()) {
    Self.vaultLock.withLock { _ in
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
          }
          return
        }
        UserDefaults.standard.set(true, forKey: installSentinelKey)
      }
      restoreSnapshot(into: storage, now: now)
    }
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
    let s1 = deleteKeychain(key)
    let s2 = deleteKeychain(ownerKey)
    let ok1 = (s1 == errSecSuccess || s1 == errSecItemNotFound)
    let ok2 = (s2 == errSecSuccess || s2 == errSecItemNotFound)
    if ok1 && ok2 {
      UserDefaults.standard.removeObject(forKey: pendingWipeKey)
      return true
    }
    return false
  }

  private func schedulePendingWipe() {
    UserDefaults.standard.set(true, forKey: pendingWipeKey)
    _ = flushPendingWipe()
  }

  private func deleteOwnerOrScheduleWipe() {
    let status = deleteKeychain(ownerKey)
    if status != errSecSuccess && status != errSecItemNotFound {
      schedulePendingWipe()
    }
  }

  private func restoreSnapshot(into storage: HTTPCookieStorage, now: Date = Date()) {
    // Honor any durable revocation wipe that could not complete while Keychain I/O was unavailable.
    if UserDefaults.standard.bool(forKey: pendingWipeKey) {
      for cookie in matchingCookies(in: storage) { storage.deleteCookie(cookie) }
      _ = flushPendingWipe()
      return
    }
    guard let payload = loadStoredPayload() else { return }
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
        if !Self.hasValidSessionCookie(
          in: cookies, sessionCookieName: Self.defaultSessionCookieName, now: now)
        {
          deleteOwnerOrScheduleWipe()
        }
      } else {
        let liveHttpOnlyNames = Set(
          cookies.filter {
            $0.isHTTPOnly && !$0.isSessionOnly && ($0.expiresDate ?? .distantPast) > now
          }.map(\.name))
        migrated = .liveOnly(liveHttpOnlyNames)
        deleteOwnerOrScheduleWipe()
      }
      if let encoded = try? JSONEncoder().encode(
        StoredVaultPayload(cookies: payload.cookies, identification: StoredIdentification(migrated)))
      {
        let attributes: [String: Any] = [
          kSecValueData as String: encoded,
          kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        _ = writeKeychain(key, attributes)
      }
    }
  }

  func cookies(from storage: HTTPCookieStorage, for url: URL) -> [HTTPCookie] {
    Self.vaultLock.withLock { _ in
      storage.cookies(for: url) ?? []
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
  /// and persists the updated jar to Keychain under `vaultLock`. If the Keychain write
  /// fails, restores `storage` to its pre-call cookies EXCEPT any cookies explicitly
  /// revoked by `incoming` (scheduling a durable pending wipe so a revocation is never
  /// rolled back across live storage or relaunch).
  func applyAcceptedCookies(
    _ incoming: [HTTPCookie],
    into storage: HTTPCookieStorage,
    sessionCookie: SessionCookieIdentification? = nil,
    now: Date = Date()
  ) throws {
    try Self.vaultLock.withLock { _ in
      let priorCookies = matchingCookies(in: storage)
      let revoked = incoming.filter {
        !$0.isSessionOnly && ($0.expiresDate ?? .distantFuture) <= now
      }
      for cookie in incoming {
        storage.setCookie(cookie)
      }
      do {
        try saveUnlocked(from: storage, sessionCookie: sessionCookie, now: now)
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
      var persisted = false
      if let data = try? JSONEncoder().encode(
        StoredVaultPayload(cookies: filteredStored, identification: priorPayload.identification))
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
        return
      }
      let remaining = Self.cookies(from: filteredStored, now: now)
      switch activeIdentification() {
      case .known(let expectedName):
        if !Self.hasValidSessionCookie(
          in: remaining, sessionCookieName: expectedName, now: now)
        {
          deleteOwnerOrScheduleWipe()
        }
      case .liveOnly:
        deleteOwnerOrScheduleWipe()
      }
    }
  }

  private func saveUnlocked(
    from storage: HTTPCookieStorage,
    sessionCookie: SessionCookieIdentification? = nil,
    now: Date = Date()
  ) throws {
    if sessionCookie == nil, UserDefaults.standard.bool(forKey: pendingWipeKey) {
      guard flushPendingWipe() else {
        throw SessionStorageFailure(status: errSecIO)
      }
    }
    let cookies = storage.cookies(for: cookieURL) ?? []
    let effectiveId: StoredIdentification?
    if let sessionCookie {
      effectiveId = StoredIdentification(sessionCookie)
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
      case .notFound:
        effectiveId = nil
      case .unreadable(let status):
        // Never overwrite an unreadable vault payload with nil identification (which would
        // weaken a .liveOnly multi-cookie requirement to surviving cookies).
        throw SessionStorageFailure(status: status)
      }
    }
    // Persist the cookie jar AND its identification atomically in a single Keychain item
    // so a failed Keychain write can never leave an updated jar paired with stale metadata.
    let payload = StoredVaultPayload(
      cookies: Self.makeRecords(cookies, now: now),
      identification: effectiveId)
    let data = try JSONEncoder().encode(payload)
    let attributes: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    let status = writeKeychain(key, attributes)
    guard status == errSecSuccess else { throw SessionStorageFailure(status: status) }
    // A fresh accepted login/register cleanly replaces any prior revoked jar.
    if sessionCookie != nil {
      UserDefaults.standard.removeObject(forKey: pendingWipeKey)
      // A fresh login/register replacing the session cookie must never inherit a prior owner binding.
      _ = deleteKeychain(ownerKey)
    }
    switch activeIdentification() {
    case .known(let expectedName):
      if !Self.hasValidSessionCookie(in: cookies, sessionCookieName: expectedName, now: now) {
        deleteOwnerOrScheduleWipe()
      }
    case .liveOnly:
      deleteOwnerOrScheduleWipe()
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
      // Cryptographically bind the offline owner to the exact live session cookie value so
      // even a mid-switch crash or failed Keychain delete can never pair cookie B with owner A.
      guard !UserDefaults.standard.bool(forKey: pendingWipeKey),
        case .known(let expectedName) = activeIdentification(),
        let storage,
        let cookie = Self.validSessionCookie(
          in: storage.cookies(for: cookieURL) ?? [],
          sessionCookieName: expectedName,
          now: now),
        let data = try? JSONEncoder().encode(
          BoundOwnerRecord(publicId: trimmed, sessionCookieDigest: Self.cookieDigest(cookie)))
      else {
        SecItemDelete(ownerKey as CFDictionary)
        return
      }
      let attributes: [String: Any] = [
        kSecValueData as String: data,
        kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      ]
      _ = writeKeychain(ownerKey, attributes)
    }
  }

  /// Returns the last verified owner publicId ONLY when a known, unambiguous, unexpired
  /// session cookie exists right now AND its exact value matches the bound owner digest.
  func loadOwner(matching storage: HTTPCookieStorage?, now: Date = Date()) -> String? {
    Self.vaultLock.withLock { _ in
      guard !UserDefaults.standard.bool(forKey: pendingWipeKey), let storage else { return nil }
      let cookies = storage.cookies(for: cookieURL) ?? []
      guard case .known(let expectedName) = activeIdentification(),
        let cookie = Self.validSessionCookie(
          in: cookies, sessionCookieName: expectedName, now: now),
        let bound = loadBoundOwner(),
        !bound.publicId.isEmpty,
        bound.sessionCookieDigest == Self.cookieDigest(cookie)
      else { return nil }
      return bound.publicId
    }
  }

  /// Validates a live warm session against the live cookie jar right now:
  /// - `.known(name)`: requires that exact persistent HttpOnly cookie to be unexpired AND
  ///   a valid bound owner record whose `publicId` and SHA-256 cookie digest match (fails closed
  ///   if the owner record is missing, unreadable, or malformed).
  /// - `.liveOnly(names)`: requires EVERY listed cookie name to remain present and unexpired
  ///   in live storage right now, so shortening any cookie's expiry takes effect immediately.
  func hasValidWarmSession(
    matching storage: HTTPCookieStorage?, owner: String, now: Date = Date()
  ) -> Bool {
    Self.vaultLock.withLock { _ in
      guard !UserDefaults.standard.bool(forKey: pendingWipeKey), let storage else { return false }
      let cookies = storage.cookies(for: cookieURL) ?? []
      switch activeIdentification() {
      case .known(let expectedName):
        guard
          let cookie = Self.validSessionCookie(
            in: cookies, sessionCookieName: expectedName, now: now),
          let bound = loadBoundOwner(),
          !bound.publicId.isEmpty
        else { return false }
        return bound.publicId == owner && bound.sessionCookieDigest == Self.cookieDigest(cookie)
      case .liveOnly(let names):
        guard !names.isEmpty else { return false }
        return names.allSatisfy { name in
          Self.hasValidSessionCookie(in: cookies, sessionCookieName: name, now: now)
        }
      }
    }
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

  private func activeIdentification() -> SessionCookieIdentification {
    guard let payload = loadStoredPayload() else {
      return .liveOnly([])
    }
    if let stored = payload.identification?.identification {
      return stored
    }
    // Unmigrated pre-1.2.0 payload (no identification persisted yet).
    return Self.inferLegacyIdentification(from: payload.cookies)
  }

  func clear(from storage: HTTPCookieStorage? = nil) {
    Self.vaultLock.withLock { _ in
      purgeLegacySharedCookies()
      if let storage {
        for cookie in matchingCookies(in: storage) {
          storage.deleteCookie(cookie)
        }
      }
      let s1 = deleteKeychain(key)
      let s2 = deleteKeychain(ownerKey)
      _ = deleteKeychain(sessionCookieNameKey)
      let ok1 = (s1 == errSecSuccess || s1 == errSecItemNotFound)
      let ok2 = (s2 == errSecSuccess || s2 == errSecItemNotFound)
      if ok1 && ok2 {
        UserDefaults.standard.removeObject(forKey: pendingWipeKey)
      } else {
        UserDefaults.standard.set(true, forKey: pendingWipeKey)
      }
    }
  }

  private func loadBoundOwner() -> BoundOwnerRecord? {
    var query = ownerKey
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var value: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &value) == errSecSuccess,
      let data = value as? Data
    else { return nil }
    return try? JSONDecoder().decode(BoundOwnerRecord.self, from: data)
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
    return StoredVaultPayload(cookies: legacy, identification: nil)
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
