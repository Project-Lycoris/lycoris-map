import Foundation
import Security
import Synchronization

/// Unambiguous identification of the backend session cookie name.
/// `.ambiguous` means login/register set multiple persistent HttpOnly cookies without
/// `LYCORIS_SESSION`, so the app refuses to guess an unrelated cookie as offline proof.
enum SessionCookieIdentification: Equatable, Sendable {
  case known(String)
  case ambiguous
}

/// URLSession's cookie disk writes may lag an immediate process termination.
/// Snapshot only this service's persistent cookies synchronously in the device-only Keychain.
struct SessionCookieVault: Sendable {
  let origin: URL
  static let defaultSessionCookieName = "LYCORIS_SESSION"
  private static let ambiguousSentinel = "__LYCORIS_AMBIGUOUS_SESSION_COOKIE__"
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

  func restore(into storage: HTTPCookieStorage) {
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
      restoreSnapshot(into: storage)
    }
  }

  private func purgeLegacySharedCookies() {
    let shared = HTTPCookieStorage.shared
    for cookie in shared.cookies(for: cookieURL) ?? [] {
      shared.deleteCookie(cookie)
    }
  }

  private func restoreSnapshot(into storage: HTTPCookieStorage) {
    var query = key
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var value: CFTypeRef?
    let readStatus = SecItemCopyMatching(query as CFDictionary, &value)
    guard readStatus == errSecSuccess,
      let data = value as? Data, let cookies = try? Self.decode(data)
    else { return }
    // The snapshot also records an empty jar after logout, overriding any stale cookies.
    for cookie in storage.cookies(for: cookieURL) ?? [] { storage.deleteCookie(cookie) }
    for cookie in cookies {
      storage.setCookie(cookie)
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
        switch sessionCookie {
        case .known(let name) where !name.isEmpty:
          storeKeychainString(name, for: sessionCookieNameKey)
        case .ambiguous:
          storeKeychainString(Self.ambiguousSentinel, for: sessionCookieNameKey)
          SecItemDelete(ownerKey as CFDictionary)
        default:
          break
        }
      }
      switch currentIdentification() {
      case .known(let expectedName):
        if !Self.hasValidSessionCookie(in: cookies, sessionCookieName: expectedName) {
          SecItemDelete(ownerKey as CFDictionary)
        }
      case .ambiguous:
        SecItemDelete(ownerKey as CFDictionary)
      }
    }
  }

  func saveOwner(_ publicId: String) {
    let trimmed = publicId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, let data = trimmed.data(using: .utf8) else { return }
    Self.vaultLock.withLock { _ in
      // Never record an offline owner when the session cookie could not be unambiguously identified.
      guard case .known = currentIdentification() else {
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
      guard case .known(let expectedName) = currentIdentification(),
        let storage,
        Self.hasValidSessionCookie(
          in: storage.cookies(for: cookieURL) ?? [],
          sessionCookieName: expectedName,
          now: now)
      else { return nil }
      guard let owner = loadKeychainString(for: ownerKey), !owner.isEmpty else { return nil }
      return owner
    }
  }

  /// Validates a live warm session without destructively logging out an ambiguous custom-cookie
  /// deployment while persistent HttpOnly cookies still exist, while strictly enforcing expiry
  /// whenever the session cookie name is unambiguously known (or when all HttpOnly cookies lapsed).
  func hasValidWarmSession(
    matching storage: HTTPCookieStorage?, owner: String, now: Date = Date()
  ) -> Bool {
    Self.vaultLock.withLock { _ in
      guard let storage else { return false }
      let cookies = storage.cookies(for: cookieURL) ?? []
      switch currentIdentification() {
      case .known(let expectedName):
        guard Self.hasValidSessionCookie(in: cookies, sessionCookieName: expectedName, now: now)
        else { return false }
        guard let storedOwner = loadKeychainString(for: ownerKey), !storedOwner.isEmpty else {
          return true
        }
        return storedOwner == owner
      case .ambiguous:
        return cookies.contains { cookie in
          cookie.isHTTPOnly && !cookie.isSessionOnly && (cookie.expiresDate ?? .distantPast) > now
        }
      }
    }
  }

  private func currentIdentification() -> SessionCookieIdentification {
    guard let stored = loadKeychainString(for: sessionCookieNameKey), !stored.isEmpty else {
      return .known(Self.defaultSessionCookieName)
    }
    if stored == Self.ambiguousSentinel { return .ambiguous }
    return .known(stored)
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

  static func decode(_ data: Data, now: Date = Date()) throws -> [HTTPCookie] {
    try JSONDecoder().decode([StoredCookie].self, from: data).compactMap { record in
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
