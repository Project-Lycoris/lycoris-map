import Foundation

struct AccountUser: Codable, Equatable, Sendable {
  let publicId: String
  var username: String?
  var nickname: String?
  var email: String?
  var avatarUrl: String?
  var pronouns: String?
  var signature: String?

  var displayName: String { nickname ?? username ?? String(appLocalized: "Account") }
  var initials: String {
    let words = displayName.split(whereSeparator: \.isWhitespace)
    return String(words.prefix(2).compactMap(\.first)).uppercased()
  }
}

struct AccountFailure: Error, Equatable, Sendable {
  let status: Int
  var code: Int? = nil
  var requestID: String? = nil
  var retryAfterSeconds: Int? = nil

  // Only a definitive rejection invalidates the current input. A username conflict
  // or an unconfirmed resend can still be completed using the previous code.
  var rejectsEnteredCode: Bool { code == 40021 }

  static var registrationLoginRequired: String {
    String(appLocalized: "Your account was created. Log in with your email and password.")
  }

  var message: String {
    switch code {
    case 4002:
      return String(appLocalized: "That email is already registered. Log in or reset your password.")
    case 4005: return String(appLocalized: "Usernames can't contain @.")
    case 4006: return String(appLocalized: "Current password is incorrect. Please try again.")
    case 4007: return String(appLocalized: "Use at least 8 characters and no more than 72 UTF-8 bytes.")
    case 4008:
      return String(appLocalized: "That username is taken. Choose another and use the same code.")
    case 4031: return String(appLocalized: "Admin accounts cannot be self-deleted.")
    case 4091:
      return String(
        appLocalized: "You have already reported this place. An administrator is reviewing it.")
    case 40021: return String(appLocalized: "Verification code is invalid or expired.")
    case 40022: return String(appLocalized: "Enter a valid email address.")
    case 40023:
      return String(
        appLocalized: "We couldn't deliver the code. Check your email address or use another one.")
    case 42931: return String(appLocalized: "Too many incorrect codes. Try again in one hour.")
    case 42932: return String(appLocalized: "Please wait before requesting another code.")
    case 42933: return String(appLocalized: "Too many sign-in attempts. Try again later.")
    case 42935: return String(appLocalized: "Too many account deletion attempts. Try again later.")
    case 42936: return String(appLocalized: "Too many reports submitted. Try again later.")
    case 50321:
      return String(appLocalized: "Email verification is temporarily unavailable. Try again later.")
    case 50322:
      return String(
        appLocalized:
          "We couldn't confirm delivery. The new code won't work. Use an unexpired previous code or resend when the countdown ends.")
    case 50323: return Self.registrationLoginRequired
    default: break
    }
    return switch status {
    case 0: String(appLocalized: "Could not reach the service. Please try again.")
    case 401: String(appLocalized: "Please log in again.")
    case 404: String(appLocalized: "This item is no longer available.")
    case 409: String(appLocalized: "Your account changed. Reload it before trying again.")
    case 413: String(appLocalized: "Choose a smaller photo.")
    case 429: String(appLocalized: "Too many attempts. Please try again later.")
    case 400: String(appLocalized: "Check your details and try again.")
    case -1: String(appLocalized: "The account service is not configured yet.")
    default: String(appLocalized: "The service is unavailable. Please try again.")
    }
  }
}

/// An accepted registration envelope confirms creation even when Keychain writes fail.
struct RegistrationSessionStorageFailure: Error {}

struct AccountRequest: Sendable {
  let path: String
  var method = "GET"
  var body: Data? = nil
  var contentType = "application/json"
  var query: [String: String] = [:]

  static func json(_ path: String, method: String = "POST", fields: [String: String]) throws -> Self
  {
    Self(path: path, method: method, body: try JSONEncoder().encode(fields))
  }
}

protocol AccountServing: Sendable {
  var baseURL: URL? { get }
  var tracksPersistentSession: Bool { get }
  func send(_ request: AccountRequest) async throws -> Data
  func clearSession()
  func recordSessionOwner(_ publicId: String)
  func persistedSessionOwner() -> String?
  func persistedSessionOwnerState() -> PersistedOwnerState
  func localSessionState(for owner: String) -> LocalSessionState
  func hasValidLocalSession(for owner: String) -> Bool
  func canServeOfflinePrivateData(for owner: String) -> Bool
}

extension AccountServing {
  var tracksPersistentSession: Bool { false }
  func clearSession() {}
  func recordSessionOwner(_ publicId: String) {}
  func persistedSessionOwner() -> String? { nil }
  func persistedSessionOwnerState() -> PersistedOwnerState {
    if let owner = persistedSessionOwner(), !owner.isEmpty {
      return .valid(owner)
    }
    return .expired
  }
  func localSessionState(for owner: String) -> LocalSessionState {
    guard hasValidLocalSession(for: owner) else { return .expired }
    return .valid(offlinePrivateAllowed: canServeOfflinePrivateData(for: owner))
  }
  func hasValidLocalSession(for owner: String) -> Bool {
    guard tracksPersistentSession else { return true }
    return persistedSessionOwner() == owner
  }
  func canServeOfflinePrivateData(for owner: String) -> Bool {
    guard tracksPersistentSession else { return true }
    return persistedSessionOwner() == owner
  }
}

/// Only this session carries account cookies. Cookies live in an isolated ephemeral
/// in-memory jar backed solely by the device-only Keychain, never unencrypted disk cookies.
struct AccountAPI: AccountServing {
  let baseURL: URL?
  let session: URLSession
  private let cookieVault: SessionCookieVault?
  private let cookieStorage: HTTPCookieStorage?

  init(
    baseURL: URL? = (try? AppConfiguration.bundled())?.apiBaseURL,
    session: URLSession? = nil,
    cookieVault injectedVault: SessionCookieVault? = nil,
    restoreFromVault: Bool? = nil
  ) {
    self.baseURL = baseURL
    cookieVault = injectedVault ?? (session == nil ? baseURL.map { SessionCookieVault(origin: $0) } : nil)
    let configuration = URLSessionConfiguration.ephemeral
    let ephemeralStorage = configuration.httpCookieStorage
    configuration.httpCookieStorage = ephemeralStorage
    configuration.httpShouldSetCookies = true
    configuration.urlCredentialStorage = nil
    configuration.urlCache = nil
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.timeoutIntervalForRequest = 20
    // Startup map reads wait for a network grant; account writes fail promptly
    // so an offline login cannot hold its nondismissable sheet through two waits.
    configuration.waitsForConnectivity = false
    configuration.timeoutIntervalForResource = 60
    let targetStorage = session == nil ? ephemeralStorage : session?.configuration.httpCookieStorage
    if restoreFromVault ?? (session == nil), let targetStorage {
      _ = cookieVault?.restore(into: targetStorage)
    }
    self.cookieStorage = targetStorage
    self.session = session ?? URLSession(configuration: configuration)
  }

  var tracksPersistentSession: Bool { cookieVault != nil }

  func clearSession() {
    cookieVault?.clear(from: cookieStorage)
  }

  func recordSessionOwner(_ publicId: String) {
    cookieVault?.saveOwner(publicId, matching: cookieStorage)
  }

  func persistedSessionOwnerState() -> PersistedOwnerState {
    guard let cookieVault else { return .expired }
    return cookieVault.persistedOwnerState(matching: cookieStorage)
  }

  func persistedSessionOwner() -> String? {
    if case .valid(let owner) = persistedSessionOwnerState() {
      return owner
    }
    return nil
  }

  func localSessionState(for owner: String) -> LocalSessionState {
    guard let cookieVault else { return .valid(offlinePrivateAllowed: true) }
    return cookieVault.warmSessionState(matching: cookieStorage, owner: owner)
  }

  func hasValidLocalSession(for owner: String) -> Bool {
    localSessionState(for: owner).isValid
  }

  func canServeOfflinePrivateData(for owner: String) -> Bool {
    localSessionState(for: owner).allowsOfflinePrivateData
  }

  func send(_ input: AccountRequest) async throws -> Data {
    guard let baseURL else { throw AccountFailure(status: -1) }
    guard !input.path.contains(".."), !input.path.contains(":") else {
      throw AccountFailure(status: 400)
    }
    var url = URLComponents(
      url: baseURL.appendingPathComponent(input.path), resolvingAgainstBaseURL: false)!
    if !input.query.isEmpty {
      guard let encoded = URLQueryEncoding.encodedItems(input.query) else {
        throw AccountFailure(status: 400)
      }
      url.percentEncodedQueryItems = encoded
    }
    var request = URLRequest(url: url.url!)
    request.httpMethod = input.method
    request.httpBody = input.body
    if input.body != nil {
      request.setValue(input.contentType, forHTTPHeaderField: "Content-Type")
    }
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
    request.setValue(AppLanguage.current().rawValue, forHTTPHeaderField: "X-App-Language")
    // Disable automatic URLSession cookie mutation so unvalidated in-flight Set-Cookie headers
    // can never pollute live storage or concurrent Keychain snapshots before envelope validation.
    request.httpShouldHandleCookies = false
    let requiresRestoredSession = ![
      "api/login", "api/register", "api/auth/email-code", "api/auth/reset-password",
    ].contains(input.path)
    if let requestURL = request.url, let storage = cookieStorage {
      let outbound: [HTTPCookie]
      if let cookieVault {
        outbound = try cookieVault.outboundCookies(
          from: storage, for: requestURL, requireRestored: requiresRestoredSession)
      } else {
        outbound = storage.cookies(for: requestURL) ?? []
      }
      for (header, value) in HTTPCookie.requestHeaderFields(with: outbound) {
        request.setValue(value, forHTTPHeaderField: header)
      }
    }
    let (data, response) = try await session.data(for: request)
    guard let response = response as? HTTPURLResponse else { throw AccountFailure(status: 0) }
    let isAuthExchange = ["api/login", "api/register"].contains(input.path)
    let isHTTP2xx = (200..<300).contains(response.statusCode)
    let isAcceptedCookieResponse =
      isHTTP2xx && (!isAuthExchange || Self.isSuccessfulAuthEnvelope(data))
    let hasSetCookie = response.value(forHTTPHeaderField: "Set-Cookie") != nil
    if (hasSetCookie || (isAuthExchange && isAcceptedCookieResponse)),
      let storage = cookieStorage
    {
      let responseCookies =
        hasSetCookie
        ? Self.parsedSetCookies(from: response, fallbackURL: request.url ?? baseURL)
        : []
      if isAcceptedCookieResponse {
        // Only a verified successful authentication envelope (HTTP 2xx + code == 0 + non-empty user)
        // may establish a new session-cookie binding, and it ALWAYS replaces any prior session
        // even when Set-Cookie is missing or contains only non-session cookies.
        let detectedSession: SessionCookieIdentification? =
          isAuthExchange
          ? Self.identifySessionCookie(from: responseCookies)
          : nil
        if let cookieVault {
          do {
            try cookieVault.applyAcceptedCookies(
              responseCookies, into: storage, sessionCookie: detectedSession,
              replacingSession: isAuthExchange)
          } catch where input.path == "api/register" {
            throw RegistrationSessionStorageFailure()
          }
        } else {
          if isAuthExchange {
            for cookie in storage.cookies ?? [] {
              storage.deleteCookie(cookie)
            }
          }
          for cookie in responseCookies {
            storage.setCookie(cookie)
          }
        }
      } else {
        // Rejected auth or non-2xx responses must never install or extend cookies; only apply
        // exact (name, domain, path) revocations.
        cookieVault?.applyRevocationsOnly(from: responseCookies, into: storage)
      }
    }
    guard (200..<300).contains(response.statusCode) else {
      let decoded = try? JSONDecoder().decode(ServiceErrorBody.self, from: data)
      let headerRetry = response.value(forHTTPHeaderField: "Retry-After").flatMap(Int.init)
      throw AccountFailure(
        status: response.statusCode,
        code: decoded?.code,
        requestID: response.value(forHTTPHeaderField: "X-Request-ID"),
        retryAfterSeconds: headerRetry ?? decoded?.data?.retryAfterSeconds)
    }
    return data
  }

  private static func isSuccessfulAuthEnvelope(_ data: Data) -> Bool {
    guard let envelope = try? JSONDecoder().decode(AccountEnvelope.self, from: data),
      envelope.code == 0, let user = envelope.data, !user.publicId.isEmpty
    else { return false }
    return true
  }

  /// Unambiguously identifies the backend session cookie from `api/login` / `api/register`:
  /// - Prefers exact `LYCORIS_SESSION`.
  /// - Accepts a single persistent HttpOnly cookie for custom `SESSION_COOKIE_NAME` deployments.
  /// - Marks multiple non-default persistent HttpOnly cookies as `.liveOnly` instead of guessing.
  static func identifySessionCookie(
    from setCookies: [HTTPCookie], now: Date = Date()
  ) -> SessionCookieIdentification? {
    let persistentHttpOnly = setCookies.filter { cookie in
      cookie.isHTTPOnly && !cookie.isSessionOnly && (cookie.expiresDate ?? .distantPast) > now
    }
    guard !persistentHttpOnly.isEmpty else { return nil }
    if persistentHttpOnly.contains(where: { $0.name == SessionCookieVault.defaultSessionCookieName })
    {
      return .known(SessionCookieVault.defaultSessionCookieName)
    }
    let uniqueNames = Set(persistentHttpOnly.map(\.name))
    if uniqueNames.count == 1, let soleName = uniqueNames.first {
      return .known(soleName)
    }
    return .liveOnly(uniqueNames)
  }

  private static func parsedSetCookies(
    from response: HTTPURLResponse, fallbackURL: URL
  ) -> [HTTPCookie] {
    var headers: [String: String] = [:]
    for (k, v) in response.allHeaderFields {
      if let key = k as? String, let value = v as? String { headers[key] = value }
    }
    return HTTPCookie.cookies(withResponseHeaderFields: headers, for: response.url ?? fallbackURL)
  }
}

private struct ServiceErrorBody: Decodable {
  let code: Int?
  let data: RetryAfterData?
}
struct RetryAfterData: Decodable, Sendable {
  let retryAfterSeconds: Int?
  let expiresInSeconds: Int?
}
private struct AccountEnvelope: Decodable {
  let code: Int
  let data: AccountUser?
}
private struct EmptyAccountEnvelope: Decodable {
  let code: Int
  let data: RetryAfterData?

  // A 2xx response with a nonzero business code is still a rejection.
  var rejection: AccountFailure? {
    guard code != 0 else { return nil }
    let status =
      switch code {
      case 400...599: code
      case 42931...42936: 429
      case 50321...50323: 503
      case 4031: 403
      case 4091: 409
      default: 400
      }
    return AccountFailure(status: status, code: code, retryAfterSeconds: data?.retryAfterSeconds)
  }
}

private struct CreatedReportReceipt: Decodable {
  let id: Int64
  let markerId: Int64
  let reason: String
  let status: String
}

private struct CreatedReportEnvelope: Decodable {
  let code: Int
  let data: CreatedReportReceipt?
}

extension AccountServing {
  func user(_ request: AccountRequest = AccountRequest(path: "api/me")) async throws -> AccountUser
  {
    let data = try await send(request)
    guard let envelope = try? JSONDecoder().decode(AccountEnvelope.self, from: data),
      envelope.code == 0, let user = envelope.data, !user.publicId.isEmpty
    else {
      if request.path == "api/register",
        let rejection = try? JSONDecoder().decode(EmptyAccountEnvelope.self, from: data).rejection
      {
        throw rejection
      }
      throw AccountFailure(status: 502)
    }
    return user
  }

  /// Validates that a 2xx response body carries a JSON `ApiResponse` envelope with `code == 0`.
  /// Rejects proxy HTML pages or HTTP 200 error envelopes before callers destroy local state.
  @discardableResult
  func requireSuccessEnvelope(_ request: AccountRequest) async throws -> RetryAfterData? {
    let data = try await send(request)
    guard let envelope = try? JSONDecoder().decode(EmptyAccountEnvelope.self, from: data) else {
      throw AccountFailure(status: 502)
    }
    if let rejection = envelope.rejection { throw rejection }
    return envelope.data
  }

  /// Validates a report-creation response: preserves HTTP 200 error envelopes (`code != 0`,
  /// including `42936` retryAfterSeconds) and requires a valid creation receipt on `code == 0`.
  func createReport(_ request: AccountRequest, expectedMarkerID: Int64) async throws -> Int64 {
    let data = try await send(request)
    guard let header = try? JSONDecoder().decode(EmptyAccountEnvelope.self, from: data) else {
      throw AccountFailure(status: 502)
    }
    guard header.code == 0 else {
      let inferredStatus =
        switch header.code {
        case 42935, 42936: 429
        case 4031: 403
        case 4091: 409
        default: 400
        }
      throw AccountFailure(
        status: inferredStatus,
        code: header.code,
        retryAfterSeconds: header.data?.retryAfterSeconds)
    }
    guard let envelope = try? JSONDecoder().decode(CreatedReportEnvelope.self, from: data),
      envelope.code == 0,
      let receipt = envelope.data,
      receipt.id > 0,
      receipt.markerId == expectedMarkerID
    else {
      throw AccountFailure(status: 502)
    }
    return receipt.id
  }

  func places(_ path: String, language: String) async throws -> [Marker] {
    let data = try await send(AccountRequest(path: path, query: ["lang": language]))
    guard let markers = try? JSONDecoder().decode([Marker].self, from: data),
      markers.allSatisfy({ $0.id > 0 && $0.point != nil })
    else { throw AccountFailure(status: 502) }
    var seen = Set<Int64>()
    return markers.filter { seen.insert($0.id).inserted }
  }

  /// Contributor's own submissions (markers, edits, images). Returns `nil` when the
  /// server returns 404 (endpoint not shipped yet).
  func submissions(language: String) async throws -> [Submission]? {
    do {
      let data = try await send(
        AccountRequest(path: "api/markers/me/submissions", query: ["lang": language]))
      guard let items = try? JSONDecoder().decode([Submission].self, from: data) else {
        throw AccountFailure(status: 502)
      }
      var seen = Set<String>()
      return items.filter { seen.insert($0.id).inserted }
    } catch let failure as AccountFailure where failure.status == 404 {
      return nil
    }
  }
}

enum AccountValidation {
  static func normalizedEmail(_ value: String) -> String {
    value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  }
  static func email(_ value: String) -> Bool {
    let address = normalizedEmail(value)
    let parts = address.split(separator: "@", omittingEmptySubsequences: false)
    guard address.utf8.count <= 254, !address.contains(where: \.isWhitespace),
      parts.count == 2, !parts[0].isEmpty, parts[0].utf8.count <= 64,
      !parts[0].hasPrefix("."), !parts[0].hasSuffix("."), !address.contains("..")
    else { return false }
    let domain = parts[1].split(separator: ".", omittingEmptySubsequences: false)
    return domain.count >= 2 && domain.allSatisfy {
      !$0.isEmpty && !$0.hasPrefix("-") && !$0.hasSuffix("-")
    }
  }
  static func suggestedUsername() -> String {
    "Lycoris_" + UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(12).lowercased()
  }
  static func registrationPassword(_ value: String) -> Bool {
    value.utf16.count >= 8 && value.utf8.count <= 72
  }
  static func password(_ value: String) -> Bool { value.utf16.count >= 4 && value.utf8.count <= 72 }
  /// Registration only. Sign-in matches a username or an email, so a new username
  /// shaped like an address could shadow someone's email; existing ones still sign in.
  static func newUsername(_ value: String) -> Bool { !value.contains("@") }
  static func profile(nickname: String, pronouns: String, signature: String) -> Bool {
    nickname.unicodeScalars.count <= 255 && pronouns.unicodeScalars.count <= 64
      && signature.unicodeScalars.count <= 200
  }
}

enum PlaceReportReason: String, CaseIterable, Identifiable, Sendable {
  case permanentlyClosed = "permanently_closed"
  case wrongLocation = "wrong_location"
  case inaccurateInfo = "inaccurate_info"
  case duplicate = "duplicate"
  case inappropriate = "inappropriate"
  case other = "other"

  static let detailMaxScalars = 500
  var id: String { rawValue }

  func localizedLabel(language: AppLanguage = AppLanguage.current()) -> String {
    switch self {
    case .permanentlyClosed: String(appLocalized: "Permanently closed or gone", language: language)
    case .wrongLocation: String(appLocalized: "Wrong location on map", language: language)
    case .inaccurateInfo: String(appLocalized: "Inaccurate or outdated details", language: language)
    case .duplicate: String(appLocalized: "Duplicate place", language: language)
    case .inappropriate: String(appLocalized: "Inappropriate or unsafe content", language: language)
    case .other: String(appLocalized: "Other issue", language: language)
    }
  }
}
