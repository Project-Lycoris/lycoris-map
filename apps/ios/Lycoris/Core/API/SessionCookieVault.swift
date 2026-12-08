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
  let origin: URL
  static let defaultSessionCookieName = "LYCORIS_SESSION"
  private static let liveOnlyPrefix = "__LYCORIS_LIVE_ONLY__:"
  private static let service = "com.lycoris.maps.session-cookies"
  private static let installSentinelKey = "com.lycoris.maps.session-cookies.installed"
  private static let vaultLock = Mutex<Void>(())
  // Use a canonical root path when asking Foundation for origin cookies.
  var cookieURL: URL {
    var components = URLComponents(url: origin, resolvingAgainstBaseURL: false)!
    if components.path.isEmpty { components.path = "/" }
    return components.url!
  }
  private var key: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.service,
      kSecAttrAccount as String: origin.absoluteString,
    ]
  }
  private var ownerKey: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.service,
      kSecAttrAccount as String: "owner:\(origin.absoluteString)",
    ]
  }
  private var sessionCookieNameKey: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.service,
      kSecAttrAccount as String: "session-cookie-name:\(origin.absoluteString)",
    ]
  }

  func restore(into storage: HTTPCookieStorage, now: Date = Date()) {
    Self.vaultLock.withLock { _ in
      // Legacy shared cookies live inside the app container and vanish on uninstall, so
      // their presence when the sentinel is absent proves an in-place upgrade rather than
      // a fresh reinstall.
      let hadLegacyCookies = !(HTTPCookieStorage.shared.cookies(for: cookieURL) ?? []).isEmpty
      purgeLegacySharedCookies()
      if !UserDefaults.standard.bool(forKey: Self.installSentinelKey) {
        UserDefaults.standard.set(true, forKey: Self.installSentinelKey)
        if !hadLegacyCookies {
          // Keychain items survive app uninstall on iOS; wipe stale sessions on fresh install.
          let serviceQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
          ]
          SecItemDelete(serviceQuery as CFDictionary)
          for cookie in storage.cookies(for: cookieURL) ?? [] { storage.deleteCookie(cookie) }
          return
        }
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
    for cookie in shared.cookies(for: cookieURL) ?? [] {
      shared.deleteCookie(cookie)
    }
  }

  private func restoreSnapshot(into storage: HTTPCookieStorage, now: Date = Date()) {
    var query = key
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var value: CFTypeRef?
    let readStatus = SecItemCopyMatching(query as CFDictionary, &value)
    guard readStatus == errSecSuccess,
      let data = value as? Data,
      let allStored = try? Self.decodeRecords(data),
      let cookies = try? Self.decode(data, now: now)
    else { return }
    // The snapshot also records an empty jar after logout, overriding any stale cookies.
    for cookie in storage.cookies(for: cookieURL) ?? [] { storage.deleteCookie(cookie) }
    for cookie in cookies {
      storage.setCookie(cookie)
    }
    // Migrate pre-1.2.0 upgraded Keychain snapshots safely:
    // - If `LYCORIS_SESSION` existed in the snapshot (live OR expired), bind `.known("LYCORIS_SESSION")`.
    // - Otherwise, NEVER promote an unverified non-default cookie to offline proof; bind `.liveOnly`
    //   for the live persistent HttpOnly names so upgraded custom-cookie online sessions survive
    //   without ever allowing an analytics cookie to unlock offline favorites.
    if storedIdentification() == nil, !allStored.isEmpty {
      if allStored.contains(where: { $0.httpOnly && $0.name == Self.defaultSessionCookieName }) {
        persistIdentification(.known(Self.defaultSessionCookieName))
        if !Self.hasValidSessionCookie(
          in: cookies, sessionCookieName: Self.defaultSessionCookieName, now: now)
        {
          SecItemDelete(ownerKey as CFDictionary)
        }
      } else {
        let liveHttpOnlyNames = Set(
          cookies.filter {
            $0.isHTTPOnly && !$0.isSessionOnly && ($0.expiresDate ?? .distantPast) > now
          }.map(\.name))
        if !liveHttpOnlyNames.isEmpty {
          persistIdentification(.liveOnly(liveHttpOnlyNames))
        }
      }
    }
  }

  func save(
    from storage: HTTPCookieStorage,
    sessionCookie: SessionCookieIdentification? = nil
  ) throws {
    try Self.vaultLock.withLock { _ in
      let cookies = storage.cookies(for: cookieURL) ?? []
      let data = try Self.encode(cookies)
      let attributes: [String: Any] = [
        kSecValueData as String: data,
        kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      ]
      let status = SecItemUpdate(key as CFDictionary, attributes as CFDictionary)
      if status == errSecItemNotFound {
        var item = key
        item.merge(attributes) { _, new in new }
        let added = SecItemAdd(item as CFDictionary, nil)
        guard added == errSecSuccess else { throw SessionStorageFailure(status: added) }
      } else if status != errSecSuccess {
        throw SessionStorageFailure(status: status)
      }
      if let sessionCookie {
        persistIdentification(sessionCookie)
      }
      switch activeIdentification() {
      case .known(let expectedName):
        if !Self.hasValidSessionCookie(in: cookies, sessionCookieName: expectedName) {
          SecItemDelete(ownerKey as CFDictionary)
        }
      case .liveOnly:
        SecItemDelete(ownerKey as CFDictionary)
      }
    }
  }

  /// Discards unverified `Set-Cookie` mutations absorbed by `URLSession` into `storage`,
  /// restoring only the previously persisted Keychain snapshot (and honoring explicit cookie
  /// revocations). Never extends an existing cookie's expiry or preserves an expired owner.
  func rollback(
    _ storage: HTTPCookieStorage,
    removingCookieNames revokedNames: Set<String> = [],
    now: Date = Date()
  ) {
    Self.vaultLock.withLock { _ in
      for cookie in matchingCookies(in: storage) {
        storage.deleteCookie(cookie)
      }
      var query = key
      query[kSecReturnData as String] = true
      query[kSecMatchLimit as String] = kSecMatchLimitOne
      var value: CFTypeRef?
      let readStatus = SecItemCopyMatching(query as CFDictionary, &value)
      var restoredCookies: [HTTPCookie] = []
      if readStatus == errSecSuccess,
        let data = value as? Data,
        let decoded = try? Self.decode(data, now: now)
      {
        restoredCookies = decoded.filter { !revokedNames.contains($0.name) }
        for cookie in restoredCookies {
          storage.setCookie(cookie)
        }
        if !revokedNames.isEmpty, let updatedData = try? Self.encode(restoredCookies, now: now) {
          let attributes: [String: Any] = [
            kSecValueData as String: updatedData,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
          ]
          SecItemUpdate(key as CFDictionary, attributes as CFDictionary)
        }
      }
      switch activeIdentification() {
      case .known(let expectedName):
        if !Self.hasValidSessionCookie(
          in: restoredCookies, sessionCookieName: expectedName, now: now)
        {
          SecItemDelete(ownerKey as CFDictionary)
        }
      case .liveOnly:
        SecItemDelete(ownerKey as CFDictionary)
      }
    }
  }

  func saveOwner(_ publicId: String) {
    let trimmed = publicId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, let data = trimmed.data(using: .utf8) else { return }
    Self.vaultLock.withLock { _ in
      // Never record an offline owner when the session cookie could not be unambiguously identified.
      guard case .known = activeIdentification() else {
        SecItemDelete(ownerKey as CFDictionary)
        return
      }
      let attributes: [String: Any] = [
        kSecValueData as String: data,
        kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      ]
      let status = SecItemUpdate(ownerKey as CFDictionary, attributes as CFDictionary)
      if status == errSecItemNotFound {
        var item = ownerKey
        item.merge(attributes) { _, new in new }
        SecItemAdd(item as CFDictionary, nil)
      }
    }
  }

  /// Returns the last verified owner publicId ONLY when a known, unambiguous, unexpired
  /// session cookie exists right now.
  func loadOwner(matching storage: HTTPCookieStorage?, now: Date = Date()) -> String? {
    Self.vaultLock.withLock { _ in
      guard let storage else { return nil }
      let cookies = storage.cookies(for: cookieURL) ?? []
      guard case .known(let expectedName) = activeIdentification(),
        Self.hasValidSessionCookie(in: cookies, sessionCookieName: expectedName, now: now)
      else { return nil }
      guard let owner = loadKeychainString(for: ownerKey), !owner.isEmpty else { return nil }
      return owner
    }
  }

  /// Validates a live warm session against the live cookie jar right now:
  /// - `.known(name)`: requires that exact persistent HttpOnly cookie to be unexpired.
  /// - `.liveOnly(names)`: requires EVERY listed cookie name to remain present and unexpired
  ///   in live storage right now, so shortening any cookie's expiry takes effect immediately.
  func hasValidWarmSession(
    matching storage: HTTPCookieStorage?, owner: String, now: Date = Date()
  ) -> Bool {
    Self.vaultLock.withLock { _ in
      guard let storage else { return false }
      let cookies = storage.cookies(for: cookieURL) ?? []
      switch activeIdentification() {
      case .known(let expectedName):
        guard Self.hasValidSessionCookie(in: cookies, sessionCookieName: expectedName, now: now)
        else { return false }
        guard let storedOwner = loadKeychainString(for: ownerKey), !storedOwner.isEmpty else {
          return true
        }
        return storedOwner == owner
      case .liveOnly(let names):
        guard !names.isEmpty else { return false }
        return names.allSatisfy { name in
          Self.hasValidSessionCookie(in: cookies, sessionCookieName: name, now: now)
        }
      }
    }
  }

  private func persistIdentification(_ identification: SessionCookieIdentification) {
    switch identification {
    case .known(let name) where !name.isEmpty:
      storeKeychainString(name, for: sessionCookieNameKey)
    case .liveOnly(let names):
      let encoded =
        (try? JSONEncoder().encode(names.sorted())).flatMap { String(data: $0, encoding: .utf8) }
        ?? "[]"
      storeKeychainString("\(Self.liveOnlyPrefix)\(encoded)", for: sessionCookieNameKey)
      SecItemDelete(ownerKey as CFDictionary)
    default:
      break
    }
  }

  private func storedIdentification() -> SessionCookieIdentification? {
    guard let stored = loadKeychainString(for: sessionCookieNameKey), !stored.isEmpty else {
      return nil
    }
    if stored.hasPrefix(Self.liveOnlyPrefix) {
      let raw = String(stored.dropFirst(Self.liveOnlyPrefix.count))
      let names =
        (raw.data(using: .utf8).flatMap { try? JSONDecoder().decode([String].self, from: $0) })
        ?? []
      return .liveOnly(Set(names))
    }
    return .known(stored)
  }

  private func activeIdentification() -> SessionCookieIdentification {
    storedIdentification() ?? .known(Self.defaultSessionCookieName)
  }

  func clear(from storage: HTTPCookieStorage? = nil) {
    Self.vaultLock.withLock { _ in
      purgeLegacySharedCookies()
      if let storage {
        for cookie in storage.cookies(for: cookieURL) ?? [] {
          storage.deleteCookie(cookie)
        }
      }
      SecItemDelete(key as CFDictionary)
      SecItemDelete(ownerKey as CFDictionary)
      SecItemDelete(sessionCookieNameKey as CFDictionary)
    }
  }

  private func storeKeychainString(_ value: String, for itemKey: [String: Any]) {
    guard let data = value.data(using: .utf8) else { return }
    let attributes: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    let status = SecItemUpdate(itemKey as CFDictionary, attributes as CFDictionary)
    if status == errSecItemNotFound {
      var item = itemKey
      item.merge(attributes) { _, new in new }
      SecItemAdd(item as CFDictionary, nil)
    }
  }

  private func loadKeychainString(for itemKey: [String: Any]) -> String? {
    var query = itemKey
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var value: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &value) == errSecSuccess,
      let data = value as? Data
    else { return nil }
    return String(data: data, encoding: .utf8)
  }

  static func hasValidSessionCookie(
    in cookies: [HTTPCookie],
    sessionCookieName: String = defaultSessionCookieName,
    now: Date = Date()
  ) -> Bool {
    cookies.contains { cookie in
      guard cookie.name == sessionCookieName,
        cookie.isHTTPOnly,
        !cookie.isSessionOnly,
        let expires = cookie.expiresDate
      else { return false }
      return expires > now
    }
  }

  static func encode(_ cookies: [HTTPCookie], now: Date = Date()) throws -> Data {
    try JSONEncoder().encode(
      cookies.compactMap { cookie -> StoredCookie? in
        guard let expires = cookie.expiresDate, expires > now, !cookie.isSessionOnly else {
          return nil
        }
        return StoredCookie(
          name: cookie.name, value: cookie.value, domain: cookie.domain,
          path: cookie.path, secure: cookie.isSecure, httpOnly: cookie.isHTTPOnly,
          expires: expires, ports: cookie.portList?.map(\.intValue))
      })
  }

  private static func decodeRecords(_ data: Data) throws -> [StoredCookie] {
    try JSONDecoder().decode([StoredCookie].self, from: data)
  }

  static func decode(_ data: Data, now: Date = Date()) throws -> [HTTPCookie] {
    try decodeRecords(data).compactMap { record in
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
}

struct SessionStorageFailure: Error, Equatable { let status: OSStatus }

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
