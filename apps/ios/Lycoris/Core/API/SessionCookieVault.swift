import Foundation
import Security
import Synchronization

/// URLSession's cookie disk writes may lag an immediate process termination.
/// Snapshot only this service's persistent cookies synchronously in the device-only Keychain.
struct SessionCookieVault: Sendable {
  let origin: URL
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

  func save(from storage: HTTPCookieStorage) throws {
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
      if !Self.hasValidPersistentCookie(in: cookies) {
        SecItemDelete(ownerKey as CFDictionary)
      }
    }
  }

  func saveOwner(_ publicId: String) {
    let trimmed = publicId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, let data = trimmed.data(using: .utf8) else { return }
    Self.vaultLock.withLock { _ in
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

  /// Returns the last verified owner publicId ONLY when a valid unexpired session cookie exists.
  func loadOwner(matching storage: HTTPCookieStorage?, now: Date = Date()) -> String? {
    Self.vaultLock.withLock { _ in
      guard let storage,
        Self.hasValidPersistentCookie(in: storage.cookies(for: cookieURL) ?? [], now: now)
      else { return nil }
      var query = ownerKey
      query[kSecReturnData as String] = true
      query[kSecMatchLimit as String] = kSecMatchLimitOne
      var value: CFTypeRef?
      guard SecItemCopyMatching(query as CFDictionary, &value) == errSecSuccess,
        let data = value as? Data,
        let owner = String(data: data, encoding: .utf8),
        !owner.isEmpty
      else { return nil }
      return owner
    }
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
    }
  }

  private static func hasValidPersistentCookie(in cookies: [HTTPCookie], now: Date = Date()) -> Bool
  {
    cookies.contains { cookie in
      guard let expires = cookie.expiresDate else { return false }
      return expires > now && !cookie.isSessionOnly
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
