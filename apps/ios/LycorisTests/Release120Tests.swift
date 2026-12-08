import Foundation
import MapKit
import Synchronization
import Testing

@testable import Lycoris

@MainActor
struct Release120Tests {
  // MARK: - PlaceFailure Retryability & Link Lookup Configuration

  @Test func placeFailureRetryabilityDistinguishesPermanentFromTransientFailures() {
    #expect(!PlaceFailure.unavailable.isRetryable)
    #expect(!PlaceFailure.unconfigured.isRetryable)
    for failure: PlaceFailure in [
      .network, .timeout, .server, .rateLimited, .requestFailed, .invalidResponse,
      .unauthenticated, .forbidden,
    ] {
      #expect(failure.isRetryable)
    }
  }

  @Test func linkLookupClientIsCookieFreeAndDoesNotStallWaitingForConnectivity() {
    let api = MarkerAPI.linkLookup(baseURL: URL(string: "https://link.example.test"))
    #expect(api.session.configuration.waitsForConnectivity == false)
    #expect(api.session.configuration.httpCookieStorage == nil)
    #expect(api.session.configuration.httpShouldSetCookies == false)
  }

  // MARK: - P0-1: Private/Offline Selections Never Enter Public PlaceStore

  @Test func publicPlaceStoreRejectsPrivateAndUnapprovedMarkers() {
    let api = DeferredMarkers()
    let store = PlaceStore(api: api)
    let privateMarker = makeMarker(
      id: 901, title: "Private Pin", isPublic: false, reviewStatus: "PENDING")
    let unapprovedMarker = makeMarker(
      id: 902, title: "Pending Public", isPublic: true, reviewStatus: "PENDING")

    store.select(store.presentation(privateMarker))
    #expect(store.selectedPlace == nil)
    store.select(store.presentation(unapprovedMarker))
    #expect(store.selectedPlace == nil)
    store.selectResolvedPublic(privateMarker, cachedFailure: .network)
    #expect(store.selectedPlace == nil)
    store.stop()
  }

  @Test func offlinePrivateFavoriteStaysInAccountStoreUpgradesOnReconnectAndClearsOnLogout()
    async throws
  {
    let dir = tempDir("p0-1-offline-owner")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://offline-owner.example.test")!

    let privateFav = makeMarker(
      id: 302, title: "Owner A Private Favorite", isPublic: false, reviewStatus: "PENDING")
    let gen = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [privateFav], origin: origin, owner: "owner-1", language: "en", generation: gen)

    let offlineMarkerAPI = StubMarkerService(
      baseURL: origin, outcome: .failure(PlaceFailure.network))
    let accountAPI = StubLinkAccountService(
      baseURL: origin, privateMarkers: [302: privateFav], failMeOffline: true,
      tracksPersistentSession: true)
    accountAPI.recordSessionOwner("owner-1")
    let account = AccountStore(api: accountAPI, offlineCache: cache, initialLanguage: "en")

    let favLink = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=302")!))
    let result = await PlaceLinkResolver.resolve(
      link: favLink, account: account, markerAPI: offlineMarkerAPI, offlineCache: cache)

    guard case .opened(let resolvedMarker, access: .offlineFavorite(let owner, let token)) = result
    else {
      Issue.record("Expected .offlineFavorite access, got \(result)")
      return
    }
    #expect(resolvedMarker.id == 302)
    #expect(owner == "owner-1")

    // Selecting into AccountStore keeps it out of the public PlaceStore.
    let selected = account.selectOfflineFavorite(resolvedMarker, owner: owner, token: token)
    #expect(selected)
    #expect(account.selectedMarker?.id == 302)
    #expect(account.selectedOfflineOwner == "owner-1")

    // Reconnect as the SAME owner -> upgrades to live authenticated AccountStore selection.
    await accountAPI.setFailMeOffline(false)
    await account.restore()
    #expect(account.user?.publicId == "owner-1")
    #expect(account.selectedOfflineOwner == nil)
    #expect(account.selectedMarker?.id == 302)

    // Subsequent logout MUST close A's private selection completely.
    await accountAPI.setIdentity(nil)
    await account.logout()
    #expect(account.user == nil)
    #expect(account.selectedMarker == nil)
    #expect(account.selectedOfflineOwner == nil)
  }

  // MARK: - P0-2: Public 404 Invalidates In-Flight Viewport Writers & Evicts All-Language Cache

  @Test func public404CancelsInFlightViewportAndPreventsStaleDiskResurrection() async throws {
    let dir = tempDir("p0-2-viewport-race")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://evict-race.example.test")!

    let publicEn = makeMarker(
      id: 500, title: "Public En", isPublic: true, reviewStatus: "APPROVED", contentLanguage: "en")
    let publicZh = makeMarker(
      id: 500, title: "公开点位", isPublic: true, reviewStatus: "APPROVED", contentLanguage: "zh")
    await cache.savePublicMarkers([publicEn], origin: origin, language: "en")
    await cache.savePublicMarkers([publicZh], origin: origin, language: "zh")

    // Start a viewport fetch that will deliver marker 500 AFTER the 404 finishes.
    let deferredAPI = OriginDeferredMarkers(baseURL: origin)
    let placeStore = PlaceStore(api: deferredAPI, language: "en", offlineCache: cache)
    let viewport = try #require(
      MapViewport(rect: MKMapRect.world, center: CLLocationCoordinate2D(latitude: 31, longitude: 121)))
    placeStore.viewportChanged(viewport, debounce: false)
    for _ in 0..<200 where await deferredAPI.count() < 1 {
      try await Task.sleep(for: .milliseconds(5))
    }

    // Confirmed public 404 via link triggers both store invalidation and cache eviction.
    let link = try #require(PlaceLink(url: URL(string: "https://lycoris-map.com/maps?markerId=500")!))
    let api404 = StubMarkerService(
      baseURL: origin,
      outcome: .failure(MarkerRequestFailure(failure: .unavailable, status: 404, requestID: nil)))
    let guestAccount = AccountStore(
      api: StubLinkAccountService(baseURL: origin, identity: nil),
      offlineCache: cache, initialLanguage: "en")

    let onlineResult = await PlaceLinkResolver.resolve(
      link: link, account: guestAccount, markerAPI: api404, offlineCache: cache,
      onPublicMarkerUnavailable: { id in placeStore.removeUnavailable(id, clearSelected: true) })
    #expect(onlineResult == .failed(.unavailable))

    // Deliver the held pre-404 viewport response containing marker 500 -> MUST be rejected.
    await deferredAPI.finish(0, .success([publicEn]))
    await Task.yield()
    #expect(placeStore.viewportMarkers.isEmpty)
    #expect(await cache.loadPublicMarker(id: 500, origin: origin, language: "en") == nil)
    #expect(await cache.loadPublicMarker(id: 500, origin: origin, language: "zh") == nil)

    // Going offline afterward MUST NOT reopen the evicted public snapshot.
    let apiOffline = StubMarkerService(baseURL: origin, outcome: .failure(PlaceFailure.network))
    let offlineResult = await PlaceLinkResolver.resolve(
      link: link, account: guestAccount, markerAPI: apiOffline, offlineCache: cache)
    #expect(offlineResult == .failed(.network))
    placeStore.stop()
  }

  // MARK: - P0-3: Authenticated 404 Evicts Owner's In-Memory & Offline Favorites

  @Test func authenticated404EvictsBookmarkFromMemoryAndDiskSoOfflineLinkCannotReopenIt() async throws
  {
    let dir = tempDir("p0-3-auth-404")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://auth404.example.test")!

    let formerPublic = makeMarker(
      id: 555, title: "Former Public Place", isPublic: true, reviewStatus: "APPROVED")
    let accountAPI = StubLinkAccountService(
      baseURL: origin, identity: "user-b", privateMarkers: [:],
      favoriteList: [formerPublic], tracksPersistentSession: true)
    accountAPI.recordSessionOwner("user-b")
    let account = AccountStore(api: accountAPI, offlineCache: cache, initialLanguage: "en")
    await account.restore()
    await account.loadLibrary()
    #expect(account.bookmarks.map(\.id) == [555])
    let gen = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [formerPublic], origin: origin, owner: "user-b", language: "en", generation: gen)
    await cache.saveFavorites(
      [formerPublic], origin: origin, owner: "user-b", language: "zh", generation: gen)

    // Owner A makes marker 555 private -> both public and B's authenticated detail return 404.
    await accountAPI.setFavoriteList([])
    let api404 = StubMarkerService(
      baseURL: origin,
      outcome: .failure(MarkerRequestFailure(failure: .unavailable, status: 404, requestID: nil)))
    let link = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=555")!))
    let denied = await PlaceLinkResolver.resolve(
      link: link, account: account, markerAPI: api404, offlineCache: cache)
    #expect(denied == .failed(.unavailable))
    #expect(account.bookmarks.isEmpty)
    #expect(await cache.loadFavorites(origin: origin, owner: "user-b", language: "en")?.isEmpty != false)
    #expect(await cache.loadFavorites(origin: origin, owner: "user-b", language: "zh")?.isEmpty != false)

    // Going offline afterward as B MUST NOT reopen marker 555.
    let apiOffline = StubMarkerService(baseURL: origin, outcome: .failure(PlaceFailure.network))
    let offlineRetry = await PlaceLinkResolver.resolve(
      link: link, account: account, markerAPI: apiOffline, offlineCache: cache)
    #expect(offlineRetry == .failed(.network))
  }

  // MARK: - P0-4: Local Cookie Expiry (Warm Session & Unrelated Non-Session Cookie)

  @Test func warmSignedInSessionExpiresLocallyWhenCookieLapsesOffline() async throws {
    let dir = tempDir("p0-4-warm-expiry")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://warm-expiry.example.test")!

    let privateFav = makeMarker(
      id: 602, title: "Warm Private Favorite", isPublic: false, reviewStatus: "PENDING")
    let accountAPI = StubLinkAccountService(
      baseURL: origin, identity: "owner-1", privateMarkers: [602: privateFav],
      favoriteList: [privateFav], tracksPersistentSession: true)
    accountAPI.recordSessionOwner("owner-1")
    let account = AccountStore(api: accountAPI, offlineCache: cache, initialLanguage: "en")
    await account.restore()
    await account.loadLibrary()
    #expect(account.user?.publicId == "owner-1")
    #expect(account.bookmarks.map(\.id) == [602])

    // Keep process alive, go offline, and let the local session cookie expire.
    await accountAPI.setFailMeOffline(true)
    accountAPI.clearSession()

    let offlineMarkerAPI = StubMarkerService(
      baseURL: origin, outcome: .failure(PlaceFailure.network))
    let link = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=602")!))
    let result = await PlaceLinkResolver.resolve(
      link: link, account: account, markerAPI: offlineMarkerAPI, offlineCache: cache)
    #expect(result == .failed(.network))
    #expect(account.user == nil)
    #expect(account.bookmarks.isEmpty)
    #expect(account.selectedMarker == nil)
  }

  @Test func sessionCookieVaultRejectsUnrelatedPersistentCookieWhenSessionCookieExpired() throws {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let expiredSession = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "expired",
        .domain: "api.example.test", .path: "/", .secure: "TRUE",
        HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(-10),
      ]))
    let unrelatedCookie = try #require(
      HTTPCookie(properties: [
        .name: "__cf_bm", .value: "cdn-token",
        .domain: "api.example.test", .path: "/", .secure: "TRUE",
        HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    let validSession = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "live",
        .domain: "api.example.test", .path: "/", .secure: "TRUE",
        HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))

    #expect(
      !SessionCookieVault.hasValidSessionCookie(
        in: [expiredSession, unrelatedCookie], now: now))
    #expect(
      SessionCookieVault.hasValidSessionCookie(
        in: [unrelatedCookie, validSession], now: now))
  }

  // MARK: - P1-4 (Round 2): Post-Login Timeout After Earlier Guest 401 Keeps Link Retryable

  @Test func postLoginTimeoutAfterGuest401ResetsVerifiedIdentityAndPreservesRetryableFailure()
    async throws
  {
    let origin = URL(string: "https://post-login-timeout.example.test")!
    let accountAPI = StubLinkAccountService(baseURL: origin, identity: nil)
    let account = AccountStore(api: accountAPI, initialLanguage: "en")

    // 1. Start as confirmed guest (401 -> hasVerifiedIdentity == true).
    await account.restore()
    #expect(account.user == nil && account.hasVerifiedIdentity)

    // 2. Login POST succeeds, but subsequent /api/me and reconciliation time out.
    await accountAPI.setLoginSucceedsButMeTimesOut(true)
    let loggedIn = await account.authenticate(
      username: "owner", email: "", password: "secret", register: false)
    #expect(!loggedIn)
    #expect(account.user == nil)
    #expect(!account.hasVerifiedIdentity)
    #expect(account.lastRestoreFailure == .timeout)

    // 3. Private link must NOT treat this undecided session as a permanent non-retryable 404.
    let api404 = StubMarkerService(
      baseURL: origin,
      outcome: .failure(MarkerRequestFailure(failure: .unavailable, status: 404, requestID: nil)))
    let link = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=777")!))
    let result = await PlaceLinkResolver.resolve(
      link: link, account: account, markerAPI: api404, offlineCache: nil)
    #expect(result == .failed(.timeout))
    if case .failed(let failure) = result {
      #expect(failure.isRetryable)
    }
  }

  // MARK: - P2-5: Deterministic In-Flight Epoch Change Followed by Late HTTP 200 -> .cancelled

  @Test func late200PrivateResponseAfterInFlightEpochInvalidationIsCancelled() async throws {
    let origin = URL(string: "https://epoch-inflight.example.test")!
    let api404 = StubMarkerService(
      baseURL: origin,
      outcome: .failure(MarkerRequestFailure(failure: .unavailable, status: 404, requestID: nil)))
    let link = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=404")!))

    let gate = DeferredFetchGate()
    let accountAPI = StubLinkAccountService(baseURL: origin, markerGate: gate)
    let account = AccountStore(api: accountAPI, initialLanguage: "en")
    await account.restore()
    #expect(account.user?.publicId == "owner-1")
    let initialEpoch = account.epoch

    let oldOwnerMarker = makeMarker(
      id: 404, title: "Owner 1 Secret", isPublic: false, reviewStatus: "PENDING")
    let encodedMarker = try JSONEncoder().encode(oldOwnerMarker)

    // Start private link fetch and suspend inside GET /api/markers/404.
    let resolveTask = Task {
      await PlaceLinkResolver.resolve(
        link: link, account: account, markerAPI: api404, offlineCache: nil)
    }
    await gate.waitUntilEntered()

    // While the GET is in flight, trigger an independent library 401 -> advances epoch & clears user!
    await accountAPI.setFailFavorites401(true)
    account.reloadLibrary()
    for _ in 0..<200 where account.epoch == initialEpoch || account.user != nil {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(account.epoch != initialEpoch)
    #expect(account.user == nil)

    // Now deliver the late HTTP 200 for Owner 1's private marker -> MUST be cancelled!
    await gate.resume(with: .success(encodedMarker))
    #expect(await resolveTask.value == .cancelled)
  }

  // MARK: - R3 P0-1: Delayed refreshBookmarks Cannot Resurrect 404-Evicted Private Marker

  @Test func delayedBookmarkRefreshCannotRestoreRevokedMarkerToMemoryOrDisk() async throws {
    let dir = tempDir("r3-p0-1-bookmark-race")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://bookmark-race.example.test")!

    let revoked = makeMarker(
      id: 801, title: "Revoked Private", isPublic: false, reviewStatus: "PENDING")
    let other = makeMarker(
      id: 802, title: "Other Public", isPublic: true, reviewStatus: "APPROVED")
    let refreshGate = DeferredFetchGate()
    let accountAPI = StubLinkAccountService(
      baseURL: origin, identity: "user-b", privateMarkers: [:],
      favoriteList: [revoked], tracksPersistentSession: true)
    accountAPI.recordSessionOwner("user-b")
    let account = AccountStore(api: accountAPI, offlineCache: cache, initialLanguage: "en")
    await account.restore()
    await account.loadLibrary()
    #expect(account.bookmarks.map(\.id) == [801])

    // Bookmark another place so `refreshBookmarks` (`bookmarkTask`) starts and suspends on the gate.
    await accountAPI.setFavoritesGate(refreshGate)
    await account.toggleBookmark(802, marker: other)
    await refreshGate.waitUntilEntered()

    // Clear the gate for the replacement library load triggered by eviction, and return empty list.
    await accountAPI.setFavoritesGate(nil)
    await accountAPI.setFavoriteList([other])

    // Authenticated 404 via link evicts marker 801 and cancels/invalidates `bookmarkTask`.
    let api404 = StubMarkerService(
      baseURL: origin,
      outcome: .failure(MarkerRequestFailure(failure: .unavailable, status: 404, requestID: nil)))
    let link = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=801")!))
    let denied = await PlaceLinkResolver.resolve(
      link: link, account: account, markerAPI: api404, offlineCache: cache)
    #expect(denied == .failed(.unavailable))

    // Now release the stale `refreshBookmarks` response that still contains marker 801!
    let stalePayload = try JSONEncoder().encode([revoked, other])
    await refreshGate.resume(with: .success(stalePayload))
    try await Task.sleep(for: .milliseconds(30))

    #expect(!account.bookmarks.contains(where: { $0.id == 801 }))
    let persisted = await cache.loadFavorites(origin: origin, owner: "user-b", language: "en") ?? []
    #expect(!persisted.contains(where: { $0.id == 801 }))
  }

  // MARK: - R3 P0-2: Delayed Public-Link 200 Rejected After Newer Public-Detail 404

  @Test func delayedPublicLink200CannotReopenMarkerAfterNewerDetail404() async throws {
    let dir = tempDir("r3-p0-2-link-200-race")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://link200-race.example.test")!

    let marker = makeMarker(
      id: 850, title: "Soon Private", isPublic: true, reviewStatus: "APPROVED")
    await cache.savePublicMarkers([marker], origin: origin, language: "en")

    // 1. Ordinary detail fetch starts and is held.
    let storeAPI = OriginDeferredMarkers(baseURL: origin)
    let store = PlaceStore(api: storeAPI, language: "en", offlineCache: cache)
    store.select(store.presentation(marker))
    for _ in 0..<200 where await storeAPI.count() < 1 {
      try await Task.sleep(for: .milliseconds(5))
    }

    // 2. Concurrent public link lookup starts and is held.
    let linkAPI = OriginDeferredMarkers(baseURL: origin)
    let guest = AccountStore(
      api: StubLinkAccountService(baseURL: origin, identity: nil),
      offlineCache: cache, initialLanguage: "en")
    let link = try #require(PlaceLink(url: URL(string: "https://lycoris-map.com/maps?markerId=850")!))
    let linkTask = Task {
      await PlaceLinkResolver.resolve(
        link: link, account: guest, markerAPI: linkAPI, offlineCache: cache,
        publicEvictionVersion: { id in store.evictionVersion(for: id) },
        onPublicMarkerUnavailable: { id in store.removeUnavailable(id, clearSelected: true) })
    }
    for _ in 0..<200 where await linkAPI.count() < 1 {
      try await Task.sleep(for: .milliseconds(5))
    }

    // 3. Ordinary detail fetch finishes with 404 and evicts marker 850.
    await storeAPI.finish(
      0, .failure(MarkerRequestFailure(failure: .unavailable, status: 404, requestID: nil)))
    for _ in 0..<200 where store.detailState != .failed(.unavailable) {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(store.evictionVersion(for: 850) > 0)

    // 4. Delayed public-link 200 arrives -> MUST be rejected as .unavailable, never reopened or cached.
    await linkAPI.finish(0, .success([marker]))
    let resolution = await linkTask.value
    #expect(resolution == .failed(.unavailable))
    #expect(await cache.loadPublicMarker(id: 850, origin: origin, language: "en") == nil)
    store.stop()
  }

  // MARK: - R3 P0-3 & P1-2: Unambiguous Session Cookie Identification & Vault Validation

  @Test func sessionCookieIdentificationRejectsAmbiguousCookiesAndSupportsSingleCustomCookie()
    throws
  {
    let now = Date()
    let host = "cookie-id-\(UUID().uuidString).example.invalid"
    let origin = URL(string: "https://\(host)")!
    func makeCookie(name: String, expiresIn: TimeInterval) throws -> HTTPCookie {
      try #require(
        HTTPCookie(properties: [
          .name: name, .value: "v-\(name)", .domain: host,
          .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
          .expires: now.addingTimeInterval(expiresIn),
        ]))
    }

    let authToken = try makeCookie(name: "auth_token", expiresIn: 3600)
    let analyticsSession = try makeCookie(name: "analytics_session", expiresIn: 7200)
    let defaultSession = try makeCookie(
      name: SessionCookieVault.defaultSessionCookieName, expiresIn: 3600)

    // 1. Default LYCORIS_SESSION wins unambiguously even alongside analytics_session.
    #expect(
      AccountAPI.identifySessionCookie(from: [analyticsSession, defaultSession], now: now)
        == .known(SessionCookieVault.defaultSessionCookieName))

    // 2. Single custom persistent HttpOnly cookie (auth_token alone) is unambiguously identified.
    #expect(
      AccountAPI.identifySessionCookie(from: [authToken], now: now) == .known("auth_token"))

    // 3. auth_token + analytics_session without LYCORIS_SESSION is marked .liveOnly (never offline proof!).
    let liveOnlyID = AccountAPI.identifySessionCookie(from: [authToken, analyticsSession], now: now)
    #expect(liveOnlyID == .liveOnly(["auth_token", "analytics_session"]))

    // Verify Keychain vault behavior for .known("auth_token"), .liveOnly, AND pre-1.2.0 upgrades.
    let (vault, cleanupVault) = isolatedVault(origin: origin)
    defer { cleanupVault() }
    let storage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)

    // Custom single cookie: valid while unexpired (no destructive logout), revoked once expired.
    storage.setCookie(authToken)
    try vault.save(from: storage, sessionCookie: .known("auth_token"))
    vault.saveOwner("owner-custom", matching: storage, now: now)
    #expect(vault.loadOwner(matching: storage, now: now) == "owner-custom")
    #expect(vault.hasValidWarmSession(matching: storage, owner: "owner-custom", now: now))
    #expect(vault.loadOwner(matching: storage, now: now.addingTimeInterval(4000)) == nil)
    #expect(
      !vault.hasValidWarmSession(
        matching: storage, owner: "owner-custom", now: now.addingTimeInterval(4000)))

    // R5 #3: Live-only ambiguous cookies never grant offline proof, AND if a later response
    // shortens auth_token to 60s, warm validation immediately revokes at +90s even while
    // analytics_session still has hours left!
    storage.setCookie(analyticsSession)
    try vault.save(from: storage, sessionCookie: liveOnlyID)
    vault.saveOwner("owner-ambiguous", matching: storage, now: now)
    #expect(vault.loadOwner(matching: storage, now: now) == nil)
    #expect(vault.hasValidWarmSession(matching: storage, owner: "owner-ambiguous", now: now))
    let shortenedAuth = try makeCookie(name: "auth_token", expiresIn: 60)
    storage.setCookie(shortenedAuth)
    try vault.save(from: storage, sessionCookie: nil)
    #expect(
      !vault.hasValidWarmSession(
        matching: storage, owner: "owner-ambiguous", now: now.addingTimeInterval(90)))

    // R4 #6: Pre-1.2.0 in-place upgrade with custom auth_token -> .liveOnly keeps valid online
    // session alive without destructive logout, while never granting unverified offline proof.
    let upgradeHost = "upgrade-custom-\(UUID().uuidString).example.invalid"
    let upgradeOrigin = URL(string: "https://\(upgradeHost)")!
    let (upgradeVault, cleanupUpgrade) = isolatedVault(origin: upgradeOrigin)
    defer { cleanupUpgrade() }
    let upgradeCookie = try #require(
      HTTPCookie(properties: [
        .name: "auth_token", .value: "legacy-token", .domain: upgradeHost,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    let seedStorage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    seedStorage.setCookie(upgradeCookie)
    try upgradeVault.save(from: seedStorage, sessionCookie: nil)
    let restoredStorage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    upgradeVault.restore(into: restoredStorage, now: now)
    #expect(upgradeVault.hasValidWarmSession(matching: restoredStorage, owner: "owner-upgraded", now: now))
    #expect(upgradeVault.loadOwner(matching: restoredStorage, now: now) == nil)
    #expect(
      !upgradeVault.hasValidWarmSession(
        matching: restoredStorage, owner: "owner-upgraded", now: now.addingTimeInterval(4000)))

    // R5 #1: Pre-1.2.0 upgrade where LYCORIS_SESSION expired and analytics_session survived
    // MUST NOT designate analytics_session as offline proof and MUST delete ownerKey!
    let expUpgradeHost = "upgrade-exp-\(UUID().uuidString).example.invalid"
    let expUpgradeOrigin = URL(string: "https://\(expUpgradeHost)")!
    let (expVault, cleanupExp) = isolatedVault(origin: expUpgradeOrigin)
    defer { cleanupExp() }
    let oldRealSession = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "old-real",
        .domain: expUpgradeHost, .path: "/", .secure: "TRUE",
        HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(300),
      ]))
    let oldAnalytics = try #require(
      HTTPCookie(properties: [
        .name: "analytics_session", .value: "long-track", .domain: expUpgradeHost,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(7200),
      ]))
    let expSeedStorage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    expSeedStorage.setCookie(oldRealSession)
    expSeedStorage.setCookie(oldAnalytics)
    try expVault.save(from: expSeedStorage, sessionCookie: nil)
    expVault.saveOwner("owner-expired", matching: expSeedStorage, now: now)
    let expRestoredStorage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    // Upgrade occurs at +600s (oldRealSession expired, oldAnalytics still alive).
    expVault.restore(into: expRestoredStorage, now: now.addingTimeInterval(600))
    #expect(expVault.loadOwner(matching: expRestoredStorage, now: now.addingTimeInterval(600)) == nil)
    #expect(
      !expVault.hasValidWarmSession(
        matching: expRestoredStorage, owner: "owner-expired", now: now.addingTimeInterval(600)))
  }

  // MARK: - R4 #2: Main-Actor Handoff Rejects Stale Eviction Version (Online & Offline Cache)

  @Test func placeStoreSelectResolvedPublicRejectsStaleEvictionVersionAtomically() {
    let api = DeferredMarkers()
    let store = PlaceStore(api: api)
    let marker = makeMarker(id: 910, title: "Race Marker", isPublic: true, reviewStatus: "APPROVED")
    let startVersion = store.evictionVersion(for: 910)

    // Intervening 404 bumps evictionVersion synchronously on @MainActor.
    store.removeUnavailable(910, clearSelected: true)
    #expect(store.evictionVersion(for: 910) != startVersion)

    // Attempting to install a link result captured before the 404 MUST be rejected.
    let installed = store.selectResolvedPublic(
      marker, cachedFailure: nil, expectedEvictionVersion: startVersion)
    #expect(!installed)
    #expect(store.selectedPlace == nil)

    // Installing with the current eviction version succeeds normally.
    let freshVersion = store.evictionVersion(for: 910)
    #expect(
      store.selectResolvedPublic(
        marker, cachedFailure: .network, expectedEvictionVersion: freshVersion))
    #expect(store.selectedPlace?.id == "910")
    store.stop()
  }

  // MARK: - R4 #3: Failed Bookmark Mutation Never Restores 404-Evicted Private Favorite

  @Test func failedBookmarkMutationNeverRestoresRevokedPrivateFavoriteToMemory() async throws {
    let dir = tempDir("r4-3-bookmark-rollback")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://rollback-404.example.test")!

    let privateFav = makeMarker(
      id: 920, title: "Revoked Favorite", isPublic: false, reviewStatus: "PENDING")
    let detailGate = DeferredFetchGate()
    let favoriteMutationGate = DeferredFetchGate()
    let accountAPI = StubLinkAccountService(
      baseURL: origin, identity: "owner-1", privateMarkers: [:],
      favoriteList: [privateFav], markerGate: detailGate, tracksPersistentSession: true)
    accountAPI.recordSessionOwner("owner-1")
    await accountAPI.setFavoriteMutationGate(favoriteMutationGate)
    let account = AccountStore(api: accountAPI, offlineCache: cache, initialLanguage: "en")
    await account.restore()
    await account.loadLibrary()
    #expect(account.bookmarks.map(\.id) == [920])

    // 1. Start selecting privateFav (detail held) and toggle its bookmark (mutation held).
    account.select(privateFav)
    await detailGate.waitUntilEntered()
    let mutationTask = Task { await account.toggleBookmark(920, marker: privateFav) }
    await favoriteMutationGate.waitUntilEntered()

    // 2. Detail returns 404 -> evicts 920 and triggers library reload without 920.
    await accountAPI.setFavoriteList([])
    await detailGate.resume(with: .failure(AccountFailure(status: 404)))
    for _ in 0..<200 where account.detailState != .failed(.unavailable) {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(account.bookmarks.isEmpty)

    // 3. Bookmark mutation fails with a transport error -> MUST NOT restore 920!
    await favoriteMutationGate.resume(with: .failure(URLError(.notConnectedToInternet)))
    await mutationTask.value
    #expect(!account.bookmarks.contains(where: { $0.id == 920 }))
  }

  // MARK: - R4 #7: Delayed Bookmark Refresh in Old Language Never Overwrites New Language

  @Test func delayedBookmarkRefreshInOldLanguageCannotOverwriteNewLanguageCache() async throws {
    let dir = tempDir("r4-7-lang-race")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://lang-race.example.test")!

    let enFav = makeMarker(
      id: 930, title: "English Station", isPublic: true, reviewStatus: "APPROVED",
      contentLanguage: "en")
    let zhFav = makeMarker(
      id: 930, title: "中文车站", isPublic: true, reviewStatus: "APPROVED",
      contentLanguage: "zh")
    let enRefreshGate = DeferredFetchGate()
    let accountAPI = StubLinkAccountService(
      baseURL: origin, identity: "owner-1", favoriteList: [enFav], tracksPersistentSession: true)
    accountAPI.recordSessionOwner("owner-1")
    let account = AccountStore(api: accountAPI, offlineCache: cache, initialLanguage: "en")
    await account.restore()
    await account.loadLibrary()

    // 1. Toggle bookmark in English so `refreshBookmarks` starts and suspends on the gate.
    await accountAPI.setFavoritesGate(enRefreshGate)
    await account.toggleBookmark(930, marker: enFav)
    await enRefreshGate.waitUntilEntered()

    // 2. Switch language to Chinese and let the Chinese library reload finish.
    await accountAPI.setFavoritesGate(nil)
    await accountAPI.setFavoriteList([zhFav])
    account.updateLanguage("zh")
    for _ in 0..<200 where account.bookmarks.first?.title != "中文车站" {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(account.bookmarks.first?.title == "中文车站")

    // 3. Release the held English refresh response -> MUST be rejected (neither memory nor zh cache overwritten).
    await enRefreshGate.resume(with: .success(try JSONEncoder().encode([enFav])))
    try await Task.sleep(for: .milliseconds(30))
    #expect(account.bookmarks.first?.title == "中文车站")
    let cachedZh = await cache.loadFavorites(origin: origin, owner: "owner-1", language: "zh") ?? []
    #expect(cachedZh.first?.title == "中文车站")
  }

  // MARK: - R5 #4: Unrelated 404 Must Not Prevent Rollback of a Failed Unfavorite

  @Test func unrelated404DoesNotPreventRollbackOfFailedUnfavorite() async throws {
    let origin = URL(string: "https://unrelated-404-rollback.example.test")!
    let favA = makeMarker(id: 941, title: "Favorite A", isPublic: true, reviewStatus: "APPROVED")
    let favB = makeMarker(id: 942, title: "Favorite B", isPublic: false, reviewStatus: "PENDING")
    let detailGate = DeferredFetchGate()
    let deleteFavGate = DeferredFetchGate()
    let accountAPI = StubLinkAccountService(
      baseURL: origin, identity: "owner-1", privateMarkers: [:],
      favoriteList: [favA, favB], markerGate: detailGate)
    await accountAPI.setFavoriteMutationGate(deleteFavGate)
    let account = AccountStore(api: accountAPI, initialLanguage: "en")
    await account.restore()
    await account.loadLibrary()
    #expect(account.bookmarks.map(\.id) == [941, 942])

    // 1. Hold detail for B and start optimistically unfavoriting A (DELETE held).
    account.select(favB)
    await detailGate.waitUntilEntered()
    let unfavoriteTask = Task { await account.toggleBookmark(941, marker: favA) }
    await deleteFavGate.waitUntilEntered()

    // 2. B returns 404 -> evicts B and bumps bookmarkRevision while A's DELETE is still pending.
    await accountAPI.setFavoriteList([favA])
    await detailGate.resume(with: .failure(AccountFailure(status: 404)))
    for _ in 0..<200 where account.detailState != .failed(.unavailable) {
      try await Task.sleep(for: .milliseconds(5))
    }

    // 3. A's DELETE fails with HTTP 500 -> A MUST roll back into bookmarks while B stays gone!
    await deleteFavGate.resume(with: .failure(AccountFailure(status: 500)))
    await unfavoriteTask.value
    #expect(account.bookmarks.contains(where: { $0.id == 941 }))
    #expect(account.isBookmarked(941))
    #expect(!account.bookmarks.contains(where: { $0.id == 942 }))
  }

  // MARK: - R5 #2: HTTP 200 Login Envelope Failure Never Rebinds Session Cookie End-to-End

  @Test func http200NonzeroEnvelopeLoginDoesNotRebindSessionCookieToAnalytics() async throws {
    let host = "login200fail-\(UUID().uuidString).example.invalid"
    let origin = URL(string: "https://\(host)")!
    let (vault, cleanup) = isolatedVault(origin: origin)
    defer { cleanup() }
    let now = Date()

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [Login200EnvelopeFailProtocol.self]
    let storage = try #require(config.httpCookieStorage)
    let realSession = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "real-token", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(600),
      ]))
    storage.setCookie(realSession)
    try vault.save(from: storage, sessionCookie: .known(SessionCookieVault.defaultSessionCookieName))
    vault.saveOwner("owner-1", matching: storage, now: now)

    let api = AccountAPI(baseURL: origin, session: URLSession(configuration: config), cookieVault: vault)
    // End-to-end call through AccountAPI.user(.json("api/login", ...)):
    // server returns HTTP 200 + {"code": 4001, "data": null} + Set-Cookie: analytics_session=...
    await #expect(throws: AccountFailure(status: 502)) {
      _ = try await api.user(.json("api/login", fields: ["username": "u", "password": "bad"]))
    }

    // Once realSession expires at +1000s, analytics_session (valid until +7200s) MUST NOT
    // keep the session alive or return the owner offline.
    #expect(vault.loadOwner(matching: storage, now: now.addingTimeInterval(1000)) == nil)
    #expect(
      !vault.hasValidWarmSession(
        matching: storage, owner: "owner-1", now: now.addingTimeInterval(1000)))
  }

  // MARK: - R6 #1: Failed Auth Cannot Extend Existing Bound Session Cookie or Owner Proof

  @Test func failedAuthResponseCannotExtendExistingSessionCookieOrOwnerProof() async throws {
    let host = "login-extend-fail-\(UUID().uuidString).example.invalid"
    let origin = URL(string: "https://\(host)")!
    let (vault, cleanup) = isolatedVault(origin: origin)
    defer { cleanup() }
    let now = Date()

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [FailedAuthExtendingCookieProtocol.self]
    let storage = try #require(config.httpCookieStorage)
    let shortSession = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "original-short", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(60),
      ]))
    storage.setCookie(shortSession)
    try vault.save(from: storage, sessionCookie: .known(SessionCookieVault.defaultSessionCookieName))
    vault.saveOwner("owner-A", matching: storage, now: now)

    let api = AccountAPI(baseURL: origin, session: URLSession(configuration: config), cookieVault: vault)
    let sessionStorage = try #require(api.session.configuration.httpCookieStorage)

    // 1. HTTP 200 nonzero-code login envelope sending a longer-lived replacement LYCORIS_SESSION.
    await #expect(throws: AccountFailure(status: 502)) {
      _ = try await api.user(.json("api/login", fields: ["username": "u", "password": "bad"]))
    }
    // 2. HTTP 401 register failure sending a longer-lived replacement LYCORIS_SESSION.
    await #expect(throws: AccountFailure(status: 401, code: 401)) {
      _ = try await api.user(.json("api/register", fields: ["username": "u", "password": "bad"]))
    }

    // Live storage must still hold the original value and original 60s expiry, NEVER the 86400s forged cookie.
    let liveCookie = (sessionStorage.cookies(for: origin) ?? []).first {
      $0.name == SessionCookieVault.defaultSessionCookieName
    }
    #expect(liveCookie?.value == "original-short")
    #expect(vault.loadOwner(matching: sessionStorage, now: now.addingTimeInterval(120)) == nil)
    #expect(
      !vault.hasValidWarmSession(
        matching: sessionStorage, owner: "owner-A", now: now.addingTimeInterval(120)))

    // Restoring into a fresh storage after the original 60s expiry also rejects the expired owner.
    let freshStorage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    vault.restore(into: freshStorage, now: now.addingTimeInterval(120))
    #expect(vault.loadOwner(matching: freshStorage, now: now.addingTimeInterval(120)) == nil)
  }

  // MARK: - R6 #2: Live-Only Session Never Reads Private Favorites From Disk When Refresh Fails

  @Test func liveOnlySessionCannotReadPrivateFavoritesFromDiskWhenRefreshFails() async throws {
    let dir = tempDir("r6-liveonly-library")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://liveonly-library.example.test")!
    let cachedPrivate = makeMarker(
      id: 960, title: "Prior Cached Private", isPublic: false, reviewStatus: "PENDING")
    let gen = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [cachedPrivate], origin: origin, owner: "owner-1", language: "en", generation: gen)

    let accountAPI = StubLinkAccountService(
      baseURL: origin, identity: "owner-1", privateMarkers: [:], favoriteList: [],
      tracksPersistentSession: true, offlinePrivateAllowed: false)
    accountAPI.recordSessionOwner("owner-1")
    await accountAPI.setFailFavoritesOffline(true)
    let account = AccountStore(api: accountAPI, offlineCache: cache, initialLanguage: "en")
    await account.restore()
    #expect(account.user?.publicId == "owner-1")
    await account.loadLibrary()
    #expect(account.bookmarks.isEmpty)
  }

  // MARK: - R6 #3: Cold Offline Restore Drops Favorites When Cookie Expires Mid-Cache-Read

  @Test func coldOfflineRestoreDropsFavoritesWhenCookieExpiresDuringCacheRead() async throws {
    let dir = tempDir("r6-cold-expiry-mid-read")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cacheGate = SignalGate()
    let origin = URL(string: "https://cold-expiry-mid-read.example.test")!
    let cachedPrivate = makeMarker(
      id: 961, title: "Expiring Cold Favorite", isPublic: false, reviewStatus: "PENDING")

    // Seed favorites before installing the blocking read hook.
    let seedCache = OfflinePlaceCache(directory: dir)
    let gen = await seedCache.currentPrivateGeneration()
    await seedCache.saveFavorites(
      [cachedPrivate], origin: origin, owner: "owner-1", language: "en", generation: gen)

    let gatedCache = OfflinePlaceCache(
      directory: dir,
      beforeFavoritesReadHook: { await cacheGate.enterAndWait() })
    let accountAPI = StubLinkAccountService(
      baseURL: origin, identity: "owner-1", failMeOffline: true, tracksPersistentSession: true)
    accountAPI.recordSessionOwner("owner-1")
    let account = AccountStore(api: accountAPI, offlineCache: gatedCache, initialLanguage: "en")

    let restoreTask = Task { await account.restore() }
    await cacheGate.waitUntilEntered()
    // Cookie expires locally while loadOfflineFavorites is suspended on cache I/O.
    accountAPI.clearSession()
    await cacheGate.release()
    await restoreTask.value

    #expect(account.user == nil)
    #expect(account.offlineCachedOwner == nil)
    #expect(account.bookmarks.isEmpty)
  }

  // MARK: - R7 #1 & #5: Stalled Rejected Auth Never Pollutes Jar & Exact (Name, Domain, Path) Revocation

  @Test func stalledRejectedLoginCannotPolluteConcurrentSnapshotAndSubpathRevocationPreservesRoot()
    async throws
  {
    let host = "stalled-auth-\(UUID().uuidString).example.invalid"
    let origin = URL(string: "https://\(host)")!
    let (vault, cleanup) = isolatedVault(origin: origin)
    defer { cleanup() }
    let now = Date()

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [StalledAuthAndPathRevocationProtocol.self]
    let storage = try #require(config.httpCookieStorage)
    let shortSession = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "original-short", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(60),
      ]))
    storage.setCookie(shortSession)
    try vault.save(from: storage, sessionCookie: .known(SessionCookieVault.defaultSessionCookieName))
    vault.saveOwner("owner-A", matching: storage, now: now)

    let stalledBodyGate = SignalGate()
    let observedMeCookieHeader = Mutex<String?>(nil)
    StalledAuthAndPathRevocationProtocol.configure(
      host: host, stalledBodyGate: stalledBodyGate,
      onMeRequest: { cookieHeader in observedMeCookieHeader.withLock { $0 = cookieHeader } })
    defer { StalledAuthAndPathRevocationProtocol.clear(host: host) }

    let api = AccountAPI(baseURL: origin, session: URLSession(configuration: config), cookieVault: vault)
    let sessionStorage = try #require(api.session.configuration.httpCookieStorage)

    // 1. Start a rejected login whose headers arrive with a longer-lived forged LYCORIS_SESSION, then stall.
    let stalledLogin = Task {
      try await api.user(.json("api/login", fields: ["username": "u", "password": "bad"]))
    }
    await stalledBodyGate.waitUntilEntered()

    // While stalled, live jar MUST still hold original-short (NOT forged-stalled).
    let liveWhileStalled = (sessionStorage.cookies(for: origin) ?? []).first {
      $0.name == SessionCookieVault.defaultSessionCookieName
    }
    #expect(liveWhileStalled?.value == "original-short")

    // 2. Concurrent accepted /api/me sets an unrelated cookie (snapshotting the jar into Keychain)
    //    and verifies outbound Cookie header still sends original-short.
    let me = try await api.user()
    #expect(me.publicId == "owner-A")
    #expect(observedMeCookieHeader.withLock { $0 }?.contains("LYCORIS_SESSION=original-short") == true)

    // 3. Release stalled rejected login body -> fails with 502.
    await stalledBodyGate.release()
    await #expect(throws: AccountFailure(status: 502)) {
      _ = try await stalledLogin.value
    }

    // Even after the concurrent snapshot + stalled rejection, owner-A expires at original +60s.
    #expect(vault.loadOwner(matching: sessionStorage, now: now.addingTimeInterval(120)) == nil)
    let freshStorage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    vault.restore(into: freshStorage, now: now.addingTimeInterval(120))
    #expect(vault.loadOwner(matching: freshStorage, now: now.addingTimeInterval(120)) == nil)

    // 4. R7 #5: Rejected response revoking Path=/api/login MUST preserve valid root Path=/ session.
    await #expect(throws: AccountFailure(status: 401, code: 401)) {
      _ = try await api.send(AccountRequest(path: "api/revoke-subpath", method: "POST"))
    }
    #expect(vault.loadOwner(matching: sessionStorage, now: now.addingTimeInterval(10)) == "owner-A")

    // 5. Rejected response revoking exact Path=/ DOES revoke root session and clears owner.
    await #expect(throws: AccountFailure(status: 401, code: 401)) {
      _ = try await api.send(AccountRequest(path: "api/revoke-root", method: "POST"))
    }
    #expect(vault.loadOwner(matching: sessionStorage, now: now.addingTimeInterval(10)) == nil)
  }

  // MARK: - R7 #2, #3, #4: Live-Only Wholesale Eviction, Language-Change Expiry, & Authorized Save

  @Test func liveOnly404EvictsSnapshotsWholesaleWithoutRewritingAndUnauthorizedSaveAborts()
    async throws
  {
    let dir = tempDir("r7-liveonly-evict")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://liveonly-evict.example.test")!
    let favA = makeMarker(id: 971, title: "Revoked", isPublic: false, reviewStatus: "PENDING")
    let favB = makeMarker(id: 972, title: "Other Private", isPublic: false, reviewStatus: "PENDING")

    // Unauthorized save must write nothing to disk.
    let gen0 = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [favA], origin: origin, owner: "owner-1", language: "en", generation: gen0,
      isAuthorized: { false })
    #expect(await cache.loadFavorites(origin: origin, owner: "owner-1", language: "en") == nil)

    // Seed prior snapshot, then sign in as .liveOnly (offlinePrivateAllowed == false).
    await cache.saveFavorites(
      [favA, favB], origin: origin, owner: "owner-1", language: "en", generation: gen0)
    let accountAPI = StubLinkAccountService(
      baseURL: origin, identity: "owner-1", privateMarkers: [:], favoriteList: [favA, favB],
      tracksPersistentSession: true, offlinePrivateAllowed: false)
    accountAPI.recordSessionOwner("owner-1")
    let account = AccountStore(api: accountAPI, offlineCache: cache, initialLanguage: "en")
    await account.restore()

    // Authenticated 404 eviction under .liveOnly must delete snapshot wholesale, never rewrite favB.
    await account.removeUnavailableMarker(971, owner: "owner-1", token: account.epoch)
    #expect(await cache.loadFavorites(origin: origin, owner: "owner-1", language: "en") == nil)
  }

  @Test func coldOfflineRestoreLanguageSwitchWithExpiryStopsWithoutSecondCacheRead() async throws {
    let dir = tempDir("r7-lang-expiry-once")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cacheGate = SignalGate()
    let readCount = Mutex<Int>(0)
    let origin = URL(string: "https://lang-expiry-once.example.test")!
    let fav = makeMarker(id: 975, title: "Cold Private", isPublic: false, reviewStatus: "PENDING")

    let seedCache = OfflinePlaceCache(directory: dir)
    let gen = await seedCache.currentPrivateGeneration()
    await seedCache.saveFavorites(
      [fav], origin: origin, owner: "owner-1", language: "en", generation: gen)
    await seedCache.saveFavorites(
      [fav], origin: origin, owner: "owner-1", language: "zh-CN", generation: gen)

    let gatedCache = OfflinePlaceCache(
      directory: dir,
      beforeFavoritesReadHook: {
        let count = readCount.withLock { value -> Int in
          value += 1
          return value
        }
        if count == 1 {
          await cacheGate.enterAndWait()
        }
      })
    let accountAPI = StubLinkAccountService(
      baseURL: origin, identity: "owner-1", failMeOffline: true, tracksPersistentSession: true)
    accountAPI.recordSessionOwner("owner-1")
    let account = AccountStore(api: accountAPI, offlineCache: gatedCache, initialLanguage: "en")

    let restoreTask = Task { await account.restore() }
    await cacheGate.waitUntilEntered()
    // Both language switches AND cookie expires before the first cache read finishes.
    account.updateLanguage("zh-CN")
    accountAPI.clearSession()
    await cacheGate.release()
    await restoreTask.value

    #expect(readCount.withLock { $0 } == 1)
    #expect(account.offlineCachedOwner == nil)
    #expect(account.bookmarks.isEmpty)
  }

  // MARK: - R8 #1 & #2: Atomic Keychain Commit Rollback & Path-Scoped Cookie Clearing

  @Test func failedKeychainWriteRollsBackLiveStorageAndClearWipesSubpathCookies() throws {
    let host = "atomic-clear-\(UUID().uuidString).example.invalid"
    let origin = URL(string: "https://\(host)")!
    let now = Date()
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    UserDefaults.standard.set(true, forKey: sentinel)
    let shouldFailWrite = Mutex<Bool>(false)

    let vault = SessionCookieVault(
      origin: origin, service: service, installSentinelKey: sentinel,
      writeKeychain: { query, attributes in
        if shouldFailWrite.withLock({ $0 }) { return errSecIO }
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
          var item = query
          item.merge(attributes) { _, new in new }
          return SecItemAdd(item as CFDictionary, nil)
        }
        return status
      })
    defer {
      vault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
    }

    let storage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    let cookieA = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "token-A", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    let cookieB = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "token-B", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    let apiSubpathCookie = try #require(
      HTTPCookie(properties: [
        .name: "api_scoped", .value: "secret-api", .domain: host,
        .path: "/api", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))

    try vault.applyAcceptedCookies(
      [cookieA, apiSubpathCookie], into: storage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-A", matching: storage, now: now)

    // R8 #1: Simulate Keychain write failure while switching from A to B -> live storage rolls back to A.
    shouldFailWrite.withLock { $0 = true }
    #expect(throws: SessionStorageFailure(status: errSecIO)) {
      try vault.applyAcceptedCookies(
        [cookieB], into: storage,
        sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    }
    let liveAfterFail = (storage.cookies(for: origin) ?? []).first {
      $0.name == SessionCookieVault.defaultSessionCookieName
    }
    #expect(liveAfterFail?.value == "token-A")
    #expect(vault.loadOwner(matching: storage, now: now) == "owner-A")

    // R8 #2: clear(from:) must remove BOTH root "/" and subpath "/api" cookies!
    let apiMeURL = origin.appendingPathComponent("api/me")
    #expect((storage.cookies(for: apiMeURL) ?? []).contains(where: { $0.name == "api_scoped" }))
    vault.clear(from: storage)
    #expect((storage.cookies(for: origin) ?? []).isEmpty)
    #expect((storage.cookies(for: apiMeURL) ?? []).isEmpty)
  }

  // MARK: - R8 #3 & #4: Authenticated Link Eviction Race & Post-404 Visibility Restoration

  @Test func delayedAuthenticatedLinkCannotReopenEvictedMarkerAndFreshLibraryRestoresVisibility()
    async throws
  {
    let dir = tempDir("r8-auth-eviction-restore")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://auth-evict-restore.example.test")!
    let marker = makeMarker(
      id: 981, title: "Private Restorable", isPublic: false, reviewStatus: "PENDING")

    let linkGate = DeferredFetchGate()
    let accountAPI = StubLinkAccountService(
      baseURL: origin, identity: "owner-1", privateMarkers: [981: marker],
      favoriteList: [marker], markerGate: linkGate, tracksPersistentSession: true)
    accountAPI.recordSessionOwner("owner-1")
    let account = AccountStore(api: accountAPI, offlineCache: cache, initialLanguage: "en")
    await account.restore()
    await account.loadLibrary()
    #expect(account.bookmarks.map(\.id) == [981])

    // R8 #3: Start authenticated deep-link lookup (public 404 -> authenticated detail held on linkGate).
    let public404 = StubMarkerService(
      baseURL: origin,
      outcome: .failure(MarkerRequestFailure(failure: .unavailable, status: 404, requestID: nil)))
    let link = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=981")!))
    let startVersion = account.markerEvictionVersion(for: 981)
    let linkTask = Task {
      await PlaceLinkResolver.resolve(
        link: link, account: account, markerAPI: public404, offlineCache: cache)
    }
    await linkGate.waitUntilEntered()

    // Concurrent authenticated 404 evicts marker 981 while the deep-link fetch is still in flight.
    await accountAPI.setFavoriteList([])
    await account.removeUnavailableMarker(981, owner: "owner-1", token: account.epoch)
    #expect(account.bookmarks.isEmpty)

    // Delayed 200 arrives for the earlier deep-link lookup -> MUST be rejected as unavailable!
    let stalePayload = try JSONEncoder().encode(marker)
    await linkGate.resume(with: .success(stalePayload))
    let resolved = await linkTask.value
    #expect(resolved == .failed(.unavailable))
    #expect(
      !account.selectResolvedAuthenticated(
        marker, owner: "owner-1", token: account.epoch, expectedEvictionVersion: startVersion))
    #expect(account.selectedMarker == nil)

    // R8 #4: Access to marker 981 is later restored -> a fresh authoritative loadLibrary() MUST
    // restore marker 981 to both UI bookmarks and the offline cache snapshot.
    await accountAPI.setFavoriteList([marker])
    await account.loadLibrary()
    #expect(account.bookmarks.map(\.id) == [981])
    for _ in 0..<200 {
      if let disk = await cache.loadFavorites(origin: origin, owner: "owner-1", language: "en"),
        disk.map(\.id) == [981]
      {
        break
      }
      try await Task.sleep(for: .milliseconds(5))
    }
    let persisted = await cache.loadFavorites(origin: origin, owner: "owner-1", language: "en")
    #expect(persisted?.map(\.id) == [981])
  }

  // MARK: - R9 #1 & #2: Cryptographic Owner-Cookie Binding & Queued Eviction Flush Before Offline Lookup

  @Test func ownerRecordIsBoundToExactSessionCookieDigestAcrossCrashOrDeleteFailure() throws {
    let host = "bound-digest-\(UUID().uuidString).example.invalid"
    let origin = URL(string: "https://\(host)")!
    let (vault, cleanup) = isolatedVault(origin: origin)
    defer { cleanup() }
    let now = Date()

    let storage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    let cookieA = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "token-A", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    let cookieB = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "token-B", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))

    try vault.applyAcceptedCookies(
      [cookieA], into: storage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-A", matching: storage, now: now)
    #expect(vault.loadOwner(matching: storage, now: now) == "owner-A")

    // Simulate process crash or SecItemDelete failure leaving owner-A's Keychain record intact
    // after cookie B's snapshot has already committed (save with sessionCookie: nil does not delete ownerKey).
    storage.setCookie(cookieB)
    try vault.save(from: storage, sessionCookie: nil)

    // On next launch, cookie B restores alongside stale owner-A record -> digest mismatch MUST reject!
    let relaunchedStorage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    vault.restore(into: relaunchedStorage, now: now)
    #expect(vault.loadOwner(matching: relaunchedStorage, now: now) == nil)
    #expect(!vault.hasValidWarmSession(matching: relaunchedStorage, owner: "owner-A", now: now))

    // Once owner-B is recorded for cookie B, digest matches owner-B.
    vault.saveOwner("owner-B", matching: relaunchedStorage, now: now)
    #expect(vault.loadOwner(matching: relaunchedStorage, now: now) == "owner-B")
    #expect(vault.hasValidWarmSession(matching: relaunchedStorage, owner: "owner-B", now: now))
  }

  @Test func offlineLinkWaitsForQueuedAuthenticated404EvictionBeforeReadingDisk() async throws {
    let dir = tempDir("r9-queued-evict-offline")
    defer { try? FileManager.default.removeItem(at: dir) }
    let removeGate = SignalGate()
    let origin = URL(string: "https://queued-evict-offline.example.test")!
    let marker = makeMarker(
      id: 985, title: "Evicting Private", isPublic: false, reviewStatus: "PENDING")

    // Seed disk snapshot first, then attach the hook-gated cache.
    let seedCache = OfflinePlaceCache(directory: dir)
    let gen = await seedCache.currentPrivateGeneration()
    await seedCache.saveFavorites(
      [marker], origin: origin, owner: "owner-1", language: "en", generation: gen)

    let cache = OfflinePlaceCache(
      directory: dir,
      beforeRemoveFavoriteHook: { await removeGate.enterAndWait() })
    let detailGate = DeferredFetchGate()
    let accountAPI = StubLinkAccountService(
      baseURL: origin, identity: "owner-1", privateMarkers: [:],
      favoriteList: [marker], markerGate: detailGate, tracksPersistentSession: true)
    accountAPI.recordSessionOwner("owner-1")
    let account = AccountStore(api: accountAPI, offlineCache: cache, initialLanguage: "en")
    await account.restore()
    await account.loadLibrary()

    // 1. Trigger authenticated 404 via select() -> increments eviction version and queues removeFavorite,
    //    which pauses BEFORE removing marker 985 from disk.
    account.select(marker)
    await detailGate.waitUntilEntered()
    await accountAPI.setFavoriteList([])
    await detailGate.resume(with: .failure(AccountFailure(status: 404)))
    await removeGate.waitUntilEntered()
    #expect(account.bookmarks.isEmpty)

    // 2. While disk removal is STILL pending (old disk file still has marker 985!),
    //    an offline deep link for 985 starts resolving.
    let offlineAPI = StubMarkerService(baseURL: origin, outcome: .failure(PlaceFailure.network))
    let link = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=985")!))
    let resolveTask = Task {
      await PlaceLinkResolver.resolve(
        link: link, account: account, markerAPI: offlineAPI, offlineCache: cache)
    }
    try await Task.sleep(for: .milliseconds(25))

    // 3. Release queued disk eviction -> resolver MUST wait for it and NEVER reopen 985 from disk!
    await removeGate.release()
    let resolved = await resolveTask.value
    #expect(resolved == .failed(.network))
  }

  // MARK: - R10 #1 & #2: Fail-Closed Warm Session Without Owner Record & Disk-Full Eviction Resilience

  @Test func warmSessionFailsClosedWhenOwnerRecordIsMissingAndDiskFullEvictionStillSuppressesMarker()
    async throws
  {
    // R10 #1: Missing ownerKey for .known cookie MUST fail closed in hasValidWarmSession.
    let host = "missing-owner-\(UUID().uuidString).example.invalid"
    let origin = URL(string: "https://\(host)")!
    let (vault, cleanup) = isolatedVault(origin: origin)
    defer { cleanup() }
    let now = Date()

    let storage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    let cookie = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "token-B", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    try vault.applyAcceptedCookies(
      [cookie], into: storage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    // No saveOwner call (simulates failed saveOwner or missing/malformed owner record).
    #expect(vault.loadOwner(matching: storage, now: now) == nil)
    #expect(!vault.hasValidWarmSession(matching: storage, owner: "owner-A", now: now))

    // R10 #2: Disk-full atomic rewrite failure during removeFavorite deletes snapshot and
    // suppresses the revoked marker from offline link lookup until an authoritative restore.
    let dir = tempDir("r10-disk-full-evict")
    defer { try? FileManager.default.removeItem(at: dir) }
    let failWrites = Mutex<Bool>(false)
    let cache = OfflinePlaceCache(
      directory: dir,
      writeData: { data, url, options in
        if failWrites.withLock({ $0 }) {
          throw CocoaError(.fileWriteOutOfSpace)
        }
        try data.write(to: url, options: options)
      })
    let favA = makeMarker(id: 991, title: "Revoked Private", isPublic: false, reviewStatus: "PENDING")
    let favB = makeMarker(id: 992, title: "Kept Private", isPublic: false, reviewStatus: "PENDING")
    let gen = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [favA, favB], origin: origin, owner: "owner-1", language: "en", generation: gen)

    let accountAPI = StubLinkAccountService(
      baseURL: origin, identity: "owner-1", privateMarkers: [:],
      favoriteList: [favB], tracksPersistentSession: true)
    accountAPI.recordSessionOwner("owner-1")
    let account = AccountStore(api: accountAPI, offlineCache: cache, initialLanguage: "en")
    await account.restore()

    // Simulate disk full during authenticated 404 eviction of favA.
    failWrites.withLock { $0 = true }
    await account.removeUnavailableMarker(991, owner: "owner-1", token: account.epoch)

    // Offline link lookup for favA MUST NOT reopen it even though atomic rewrite threw out-of-space!
    let offlineAPI = StubMarkerService(baseURL: origin, outcome: .failure(PlaceFailure.network))
    let link = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=991")!))
    let resolved = await PlaceLinkResolver.resolve(
      link: link, account: account, markerAPI: offlineAPI, offlineCache: cache)
    #expect(resolved == .failed(.network))
    #expect(await cache.loadFavorites(origin: origin, owner: "owner-1", language: "en") == nil)
  }

  // MARK: - R11 P2s: Unreadable Snapshot Eviction & Retaining Eviction Filter on Cleanup Failure

  @Test func unreadableSnapshotIsDeletedOnEvictionAndFailedCleanupRetainsEvictionFilter()
    async throws
  {
    let dir = tempDir("r11-eviction-resilience")
    defer { try? FileManager.default.removeItem(at: dir) }
    let origin = URL(string: "https://evict-resilience.example.test")!
    let favA = makeMarker(id: 995, title: "Revoked A", isPublic: false, reviewStatus: "PENDING")
    let favB = makeMarker(id: 996, title: "Kept B", isPublic: false, reviewStatus: "PENDING")
    let pubC = makeMarker(id: 997, title: "Revoked Public", isPublic: true, reviewStatus: "APPROVED")

    // 1. Corrupt/unreadable snapshot files are deleted on eviction rather than skipped.
    let cache1 = OfflinePlaceCache(directory: dir)
    let gen1 = await cache1.currentPrivateGeneration()
    await cache1.saveFavorites([favA], origin: origin, owner: "owner-1", language: "en", generation: gen1)
    await cache1.savePublicMarkers([pubC], origin: origin, language: "en")
    let filesBefore = try FileManager.default.contentsOfDirectory(
      at: dir, includingPropertiesForKeys: nil)
    #expect(filesBefore.count == 2)
    for file in filesBefore {
      try Data("corrupt-unreadable".utf8).write(to: file)
    }
    await cache1.removeFavorite(id: 995, origin: origin, owner: "owner-1")
    await cache1.removePublicMarker(id: 997, origin: origin)
    let filesAfter = try FileManager.default.contentsOfDirectory(
      at: dir, includingPropertiesForKeys: nil)
    #expect(filesAfter.isEmpty)

    // 2. When BOTH rewrite and file deletion fail, clearPrivateData() retains privateEvictedIDs
    //    so the surviving file still suppresses the revoked marker ID on subsequent loads.
    let blockIO = Mutex<Bool>(false)
    let cache2 = OfflinePlaceCache(
      directory: dir,
      writeData: { data, url, options in
        if blockIO.withLock({ $0 }) { throw CocoaError(.fileWriteOutOfSpace) }
        try data.write(to: url, options: options)
      },
      removeFile: { url in
        if blockIO.withLock({ $0 }) { throw CocoaError(.fileWriteNoPermission) }
        try FileManager.default.removeItem(at: url)
      })
    let gen2 = await cache2.currentPrivateGeneration()
    await cache2.saveFavorites(
      [favA, favB], origin: origin, owner: "owner-1", language: "en", generation: gen2)

    blockIO.withLock { $0 = true }
    await cache2.removeFavorite(id: 995, origin: origin, owner: "owner-1")
    // Before a full wipe, per-marker eviction filter suppresses 995 while keeping 996.
    let loadedBeforeClear = await cache2.loadFavorites(origin: origin, owner: "owner-1", language: "en")
    #expect(loadedBeforeClear?.map(\.id) == [996])
    // A failed full/other-owner wipe persists a durable wipe watermark, suppressing the entire
    // pre-expiry snapshot (both 995 AND 996) even though removeFile threw!
    await cache2.clearPrivateData()
    await cache2.clearPrivateData(exceptOwner: "other-owner", origin: origin)
    let loadedAfterFailedClear = await cache2.loadFavorites(
      origin: origin, owner: "owner-1", language: "en")
    #expect(loadedAfterFailedClear == nil)

    // Once IO succeeds, clearPrivateData removes the file and clears the filter cleanly.
    blockIO.withLock { $0 = false }
    await cache2.clearPrivateData()
    #expect(await cache2.loadFavorites(origin: origin, owner: "owner-1", language: "en") == nil)
  }

  // MARK: - R12 P2s: Traversal-Denied Cleanup Preserves Filter & Atomic Jar+Identification Commit

  @Test func traversalDeniedCleanupRetainsEvictionFilterAndKnownToLiveOnlyCommitsAtomically()
    async throws
  {
    // 1. Parent directory denying traversal (chmod 000) causes fileExists == false AND
    //    contentsOfDirectory to fail with EACCES -> clearPrivateData MUST retain privateEvictedIDs!
    let parentDir = tempDir("r12-parent-noperm")
    let cacheDir = parentDir.appendingPathComponent("cache", isDirectory: true)
    defer {
      try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: parentDir.path)
      try? FileManager.default.removeItem(at: parentDir)
    }
    let origin = URL(string: "https://traversal-cleanup.example.test")!
    let favA = makeMarker(id: 998, title: "Revoked Private", isPublic: false, reviewStatus: "PENDING")
    let favB = makeMarker(id: 999, title: "Kept Private", isPublic: false, reviewStatus: "PENDING")
    let blockDelete = Mutex<Bool>(false)
    let cache = OfflinePlaceCache(
      directory: cacheDir,
      writeData: { data, url, options in
        if blockDelete.withLock({ $0 }) { throw CocoaError(.fileWriteOutOfSpace) }
        try data.write(to: url, options: options)
      },
      removeFile: { url in
        if blockDelete.withLock({ $0 }) { throw CocoaError(.fileWriteNoPermission) }
        try FileManager.default.removeItem(at: url)
      })
    let gen = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [favA, favB], origin: origin, owner: "owner-1", language: "en", generation: gen)

    blockDelete.withLock { $0 = true }
    await cache.removeFavorite(id: 998, origin: origin, owner: "owner-1")
    // Deny traversal on parent directory so fileExists(atPath: cacheDir.path) returns false!
    try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: parentDir.path)
    // First test preserving owner-1 during traversal-denied prune: 998 stays suppressed, 999 stays readable.
    await cache.clearPrivateData(exceptOwner: "owner-1", origin: origin)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: parentDir.path)
    let loadedPreserved = await cache.loadFavorites(origin: origin, owner: "owner-1", language: "en")
    #expect(loadedPreserved?.map(\.id) == [999])
    let relaunchedPreserved = OfflinePlaceCache(directory: cacheDir)
    let loadedPreservedAfterRelaunch = await relaunchedPreserved.loadFavorites(
      origin: origin, owner: "owner-1", language: "en")
    #expect(loadedPreservedAfterRelaunch?.map(\.id) == [999])

    // Now test full clearPrivateData() under traversal denial: persists wipe watermark so the
    // ENTIRE surviving pre-expiry snapshot is suppressed both immediately AND across relaunch!
    try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: parentDir.path)
    await cache.clearPrivateData()
    await cache.clearPrivateData(exceptOwner: "other-owner", origin: origin)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: parentDir.path)
    let loadedAfterFailedClear = await cache.loadFavorites(
      origin: origin, owner: "owner-1", language: "en")
    #expect(loadedAfterFailedClear == nil)
    let relaunchedAfterFailedClear = OfflinePlaceCache(directory: cacheDir)
    let loadedAfterRelaunch = await relaunchedAfterFailedClear.loadFavorites(
      origin: origin, owner: "owner-1", language: "en")
    #expect(loadedAfterRelaunch == nil)
    // Clean up persisted state after test.
    await relaunchedAfterFailedClear.clearPrivateData()

    // 2. Transition from .known("auth_token") to .liveOnly(["auth_token", "analytics_session"])
    //    writes jar + identification in a SINGLE Keychain item (never split-brain).
    let host = "atomic-id-\(UUID().uuidString).example.invalid"
    let vaultOrigin = URL(string: "https://\(host)")!
    let now = Date()
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    UserDefaults.standard.set(true, forKey: sentinel)
    let writeCount = Mutex<Int>(0)
    let failNextWrite = Mutex<Bool>(false)
    let vault = SessionCookieVault(
      origin: vaultOrigin, service: service, installSentinelKey: sentinel,
      writeKeychain: { query, attributes in
        writeCount.withLock { $0 += 1 }
        if failNextWrite.withLock({ $0 }) { return errSecIO }
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
          var item = query
          item.merge(attributes) { _, new in new }
          return SecItemAdd(item as CFDictionary, nil)
        }
        return status
      })
    defer {
      vault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
    }

    let storage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    let authA = try #require(
      HTTPCookie(properties: [
        .name: "auth_token", .value: "tok-a", .domain: host, .path: "/",
        .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    let authB = try #require(
      HTTPCookie(properties: [
        .name: "auth_token", .value: "tok-b", .domain: host, .path: "/",
        .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    let analytics = try #require(
      HTTPCookie(properties: [
        .name: "analytics_session", .value: "an-b", .domain: host, .path: "/",
        .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(7200),
      ]))

    try vault.applyAcceptedCookies(
      [authA], into: storage, sessionCookie: .known("auth_token"), now: now)
    vault.saveOwner("owner-A", matching: storage, now: now)

    // Failing the single atomic write during transition to .liveOnly rolls back cleanly to authA.
    failNextWrite.withLock { $0 = true }
    #expect(throws: SessionStorageFailure(status: errSecIO)) {
      try vault.applyAcceptedCookies(
        [authB, analytics], into: storage,
        sessionCookie: .liveOnly(["auth_token", "analytics_session"]), now: now)
    }
    #expect(vault.loadOwner(matching: storage, now: now) == "owner-A")

    // Succeeding the single atomic write commits BOTH cookies AND .liveOnly in 1 Keychain write,
    // so saveOwner cannot bind the new cookies for offline access!
    failNextWrite.withLock { $0 = false }
    writeCount.withLock { $0 = 0 }
    try vault.applyAcceptedCookies(
      [authB, analytics], into: storage,
      sessionCookie: .liveOnly(["auth_token", "analytics_session"]), now: now)
    #expect(writeCount.withLock { $0 } == 1)
    vault.saveOwner("owner-B", matching: storage, now: now)
    #expect(vault.loadOwner(matching: storage, now: now) == nil)
    #expect(vault.hasValidWarmSession(matching: storage, owner: "owner-B", now: now))
  }

  // MARK: - R13 P2 #1 & #2: Unreadable Vault Fails Update & Failed Revocation Write Deletes Jar

  @Test func unreadableVaultFailsNonAuthUpdateAndFailedRevocationWriteClearsPersistedJar() throws {
    let host = "r13-vault-hardening-\(UUID().uuidString).example.invalid"
    let origin = URL(string: "https://\(host)")!
    let now = Date()
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    UserDefaults.standard.set(true, forKey: sentinel)
    let failReads = Mutex<Bool>(false)
    let failWrites = Mutex<Bool>(false)

    let vault = SessionCookieVault(
      origin: origin, service: service, installSentinelKey: sentinel,
      writeKeychain: { query, attributes in
        if failWrites.withLock({ $0 }) { return errSecIO }
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
          var item = query
          item.merge(attributes) { _, new in new }
          return SecItemAdd(item as CFDictionary, nil)
        }
        return status
      },
      readKeychain: { query in
        if failReads.withLock({ $0 }) { return (errSecInteractionNotAllowed, nil) }
        var value: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &value)
        return (status, value as? Data)
      })
    defer {
      vault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
    }

    let storage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    let authCookie = try #require(
      HTTPCookie(properties: [
        .name: "auth_token", .value: "short-auth", .domain: host, .path: "/",
        .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(60),
      ]))
    let analyticsCookie = try #require(
      HTTPCookie(properties: [
        .name: "analytics_session", .value: "long-an", .domain: host, .path: "/",
        .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(7200),
      ]))
    let prefsCookie = try #require(
      HTTPCookie(properties: [
        .name: "prefs", .value: "dark", .domain: host, .path: "/",
        .secure: "TRUE", .expires: now.addingTimeInterval(3600),
      ]))

    try vault.applyAcceptedCookies(
      [authCookie, analyticsCookie], into: storage,
      sessionCookie: .liveOnly(["auth_token", "analytics_session"]), now: now)

    // R13 P2 #1: Simulate Keychain read failure during an ordinary non-auth Set-Cookie update
    // after auth_token expired -> update MUST fail (NOT overwrite .liveOnly with nil!).
    failReads.withLock { $0 = true }
    #expect(throws: SessionStorageFailure(status: errSecInteractionNotAllowed)) {
      try vault.applyAcceptedCookies(
        [prefsCookie], into: storage, sessionCookie: nil, now: now.addingTimeInterval(120))
    }
    // Once reads recover, the original 2-cookie .liveOnly requirement is intact -> rejected at +120s!
    failReads.withLock { $0 = false }
    #expect(
      !vault.hasValidWarmSession(
        matching: storage, owner: "owner-1", now: now.addingTimeInterval(120)))

    // R13 P2 #2: Simulate Keychain write failure during applyRevocationsOnly -> Keychain jar
    // MUST be deleted so relaunch cannot reinstall the revoked session cookie!
    let rootSession = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "revokable-tok", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    let revokeSession = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(-10),
      ]))
    try vault.applyAcceptedCookies(
      [rootSession], into: storage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-revoked", matching: storage, now: now)

    failWrites.withLock { $0 = true }
    vault.applyRevocationsOnly(from: [revokeSession], into: storage, now: now)
    failWrites.withLock { $0 = false }

    let relaunched = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    vault.restore(into: relaunched, now: now)
    #expect((relaunched.cookies(for: origin) ?? []).isEmpty)
    #expect(vault.loadOwner(matching: relaunched, now: now) == nil)
  }

  // MARK: - R14 P2s: Durable Revocation Across Keychain Outage, Cross-Language Tombstones, & Public 404 Relaunch

  @Test func revocationSurvivesTotalKeychainOutageAndEmptyLiveJarAndCrossLanguagePublicPrivateTombstonesPersist()
    async throws
  {
    // 1. R14 P2 #1: Revocation arrives while live storage is empty AND both Keychain write + delete
    //    fail -> durable pending wipe MUST erase the revoked cookie on relaunch when Keychain recovers!
    let host = "r14-total-outage-\(UUID().uuidString).example.invalid"
    let origin = URL(string: "https://\(host)")!
    let now = Date()
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    UserDefaults.standard.set(true, forKey: sentinel)
    let blockKeychain = Mutex<Bool>(false)
    let vault = SessionCookieVault(
      origin: origin, service: service, installSentinelKey: sentinel,
      writeKeychain: { query, attributes in
        if blockKeychain.withLock({ $0 }) { return errSecIO }
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
          var item = query
          item.merge(attributes) { _, new in new }
          return SecItemAdd(item as CFDictionary, nil)
        }
        return status
      },
      readKeychain: { query in
        if blockKeychain.withLock({ $0 }) { return (errSecInteractionNotAllowed, nil) }
        var value: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &value)
        return (status, value as? Data)
      },
      deleteKeychain: { query in
        if blockKeychain.withLock({ $0 }) { return errSecIO }
        return SecItemDelete(query as CFDictionary)
      })
    defer {
      blockKeychain.withLock { $0 = false }
      vault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
    }

    let seedStorage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    let sessionCookie = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "live-tok", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    let revokeCookie = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(-10),
      ]))
    try vault.applyAcceptedCookies(
      [sessionCookie], into: seedStorage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-outage", matching: seedStorage, now: now)

    // Total Keychain outage AND empty live jar (as if startup couldn't read Keychain).
    blockKeychain.withLock { $0 = true }
    let emptyLiveJar = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    vault.applyRevocationsOnly(from: [revokeCookie], into: emptyLiveJar, now: now)

    // Keychain recovers on next launch -> restore MUST execute pending wipe and NOT reinstall live-tok!
    blockKeychain.withLock { $0 = false }
    let relaunchedJar = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    vault.restore(into: relaunchedJar, now: now)
    #expect((relaunchedJar.cookies(for: origin) ?? []).isEmpty)
    #expect(vault.loadOwner(matching: relaunchedJar, now: now) == nil)

    // 2. R14 P2 #2 & #3: Single-language private refresh MUST NOT un-suppress stale sibling language
    //    snapshot, AND public 404 eviction under traversal denial MUST persist across relaunch!
    let parentDir = tempDir("r14-tombstones")
    let cacheDir = parentDir.appendingPathComponent("cache", isDirectory: true)
    defer {
      try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: parentDir.path)
      try? FileManager.default.removeItem(at: parentDir)
    }
    let favEnOld = makeMarker(id: 1001, title: "Old EN Private", isPublic: false, reviewStatus: "PENDING")
    let favZhOld = makeMarker(id: 1001, title: "Old ZH Private", isPublic: false, reviewStatus: "PENDING")
    let favEnNew = makeMarker(id: 1001, title: "Restored EN", isPublic: false, reviewStatus: "PENDING")
    let pubMarker = makeMarker(id: 1002, title: "Soon Private", isPublic: true, reviewStatus: "APPROVED")

    let cache1 = OfflinePlaceCache(directory: cacheDir)
    let gen1 = await cache1.currentPrivateGeneration()
    await cache1.saveFavorites([favEnOld], origin: origin, owner: "owner-1", language: "en", generation: gen1)
    await cache1.saveFavorites([favZhOld], origin: origin, owner: "owner-1", language: "zh", generation: gen1)
    await cache1.savePublicMarkers([pubMarker], origin: origin, language: "en")

    // Deny traversal on parent -> BOTH private 404 eviction and public 404 eviction cannot touch disk!
    try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: parentDir.path)
    await cache1.removeFavorite(id: 1001, origin: origin, owner: "owner-1")
    await cache1.removePublicMarker(id: 1002, origin: origin)

    // Restore traversal & refresh ONLY "en" with restored marker 1001.
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: parentDir.path)
    let gen2 = await cache1.currentPrivateGeneration()
    await cache1.saveFavorites([favEnNew], origin: origin, owner: "owner-1", language: "en", generation: gen2)

    // Relaunch fresh cache instance on the same directory:
    // - Fresh "en" snapshot (savedSeq > evictedSeq) IS readable with Restored EN.
    // - Stale "zh" snapshot (savedSeq <= evictedSeq) STILL suppresses Old ZH Private!
    // - Public marker 1002 (savedSeq <= evictedSeq) STILL suppressed across relaunch!
    let cache2 = OfflinePlaceCache(directory: cacheDir)
    let enLoaded = await cache2.loadFavorites(origin: origin, owner: "owner-1", language: "en")
    let zhLoaded = await cache2.loadFavorites(origin: origin, owner: "owner-1", language: "zh")
    let pubLoaded = await cache2.loadPublicMarker(id: 1002, origin: origin, language: "en")
    #expect(enLoaded?.map(\.title) == ["Restored EN"])
    #expect(zhLoaded?.isEmpty == true)
    #expect(pubLoaded == nil)
    await cache2.clearPrivateData()
  }

  // MARK: - R15 P2s: Owner-Delete Retry, Container Relocation, Accepted Revocation Rollback, & Reinstall Wipe Retry

  @Test func ownerDeleteFailureAcceptedRevocationFailureReinstallRetryAndContainerRelocation()
    async throws
  {
    let host = "r15-hardening-\(UUID().uuidString).example.invalid"
    let origin = URL(string: "https://\(host)")!
    let now = Date()
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    let failWrites = Mutex<Bool>(false)
    let failDeletes = Mutex<Bool>(false)

    let vault = SessionCookieVault(
      origin: origin, service: service, installSentinelKey: sentinel,
      writeKeychain: { query, attributes in
        if failWrites.withLock({ $0 }) { return errSecIO }
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
          var item = query
          item.merge(attributes) { _, new in new }
          return SecItemAdd(item as CFDictionary, nil)
        }
        return status
      },
      deleteKeychain: { query in
        if failDeletes.withLock({ $0 }) { return errSecIO }
        return SecItemDelete(query as CFDictionary)
      })
    defer {
      failWrites.withLock { $0 = false }
      failDeletes.withLock { $0 = false }
      vault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
    }

    let sessionCookie = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "tok-1", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    let revokeCookie = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(-10),
      ]))

    // 1. R15 P2 #4: Failed reinstall wipe MUST NOT mark installSentinelKey complete; next launch retries.
    UserDefaults.standard.set(true, forKey: sentinel)
    let seedStorage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    try vault.applyAcceptedCookies(
      [sessionCookie], into: seedStorage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("prev-install-owner", matching: seedStorage, now: now)

    UserDefaults.standard.removeObject(forKey: sentinel)
    failDeletes.withLock { $0 = true }
    let firstLaunchJar = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    vault.restore(into: firstLaunchJar, now: now)
    #expect((firstLaunchJar.cookies(for: origin) ?? []).isEmpty)
    #expect(!UserDefaults.standard.bool(forKey: sentinel))

    // Next launch when Keychain recovers completes the wipe and does NOT restore prev-install-owner!
    failDeletes.withLock { $0 = false }
    let secondLaunchJar = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    vault.restore(into: secondLaunchJar, now: now)
    #expect(UserDefaults.standard.bool(forKey: sentinel))
    #expect((secondLaunchJar.cookies(for: origin) ?? []).isEmpty)
    #expect(vault.loadOwner(matching: secondLaunchJar, now: now) == nil)

    // 1b. R16 P2 #2: Failed reinstall wipe at startup -> Keychain recovers -> same-launch login
    //     completes the reinstall wipe BEFORE persisting, so next launch keeps the new session!
    try vault.applyAcceptedCookies(
      [sessionCookie], into: secondLaunchJar,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("stale-install", matching: secondLaunchJar, now: now)
    UserDefaults.standard.removeObject(forKey: sentinel)
    failDeletes.withLock { $0 = true }
    let sameLaunchJar = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    vault.restore(into: sameLaunchJar, now: now)
    #expect(!UserDefaults.standard.bool(forKey: sentinel))

    failDeletes.withLock { $0 = false }
    let freshLoginCookie = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "fresh-same-launch",
        .domain: host, .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    try vault.applyAcceptedCookies(
      [freshLoginCookie], into: sameLaunchJar,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("same-launch-owner", matching: sameLaunchJar, now: now)
    #expect(UserDefaults.standard.bool(forKey: sentinel))
    let nextLaunchJar = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    vault.restore(into: nextLaunchJar, now: now)
    #expect(vault.loadOwner(matching: nextLaunchJar, now: now) == "same-launch-owner")

    // 2. R15/R16 P2 #1: Single atomic Keychain payload clears boundOwner on BOTH revocation and
    //    fresh login even when deleteKeychain fails (zero multi-item split-brain).
    failDeletes.withLock { $0 = true }
    vault.applyRevocationsOnly(from: [revokeCookie], into: nextLaunchJar, now: now)
    failDeletes.withLock { $0 = false }
    let afterOwnerDeleteRetry = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    vault.restore(into: afterOwnerDeleteRetry, now: now)
    #expect(vault.loadOwner(matching: afterOwnerDeleteRetry, now: now) == nil)

    try vault.applyAcceptedCookies(
      [sessionCookie], into: afterOwnerDeleteRetry,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-before-switch", matching: afterOwnerDeleteRetry, now: now)
    failDeletes.withLock { $0 = true }
    try vault.applyAcceptedCookies(
      [freshLoginCookie], into: afterOwnerDeleteRetry,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    failDeletes.withLock { $0 = false }
    let afterSwitchRelaunch = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    vault.restore(into: afterSwitchRelaunch, now: now)
    #expect(vault.loadOwner(matching: afterSwitchRelaunch, now: now) == nil)

    // 3. R15 P2 #3: Accepted 2xx revocation whose Keychain write fails MUST NOT roll back the revoked cookie.
    try vault.applyAcceptedCookies(
      [sessionCookie], into: afterOwnerDeleteRetry,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-2xx-rev", matching: afterOwnerDeleteRetry, now: now)
    failWrites.withLock { $0 = true }
    failDeletes.withLock { $0 = true }
    #expect(throws: SessionStorageFailure(status: errSecIO)) {
      try vault.applyAcceptedCookies([revokeCookie], into: afterOwnerDeleteRetry, now: now)
    }
    // Live jar MUST NOT have reinstalled tok-1, and relaunch after recovery MUST wipe old jar!
    #expect((afterOwnerDeleteRetry.cookies(for: origin) ?? []).isEmpty)
    #expect(vault.loadOwner(matching: afterOwnerDeleteRetry, now: now) == nil)
    failWrites.withLock { $0 = false }
    failDeletes.withLock { $0 = false }
    let relaunchedAfter2xxRev = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    vault.restore(into: relaunchedAfter2xxRev, now: now)
    #expect((relaunchedAfter2xxRev.cookies(for: origin) ?? []).isEmpty)
    #expect(vault.loadOwner(matching: relaunchedAfter2xxRev, now: now) == nil)

    // 4. R15 P2 #2: Container relocation (cache directory moved to a new UUID path) preserves both
    //    private and public eviction maps when using a fixed path-independent defaults key.
    let container1 = tempDir("r15-container-old")
    let container2 = tempDir("r15-container-new")
    let cacheDir1 = container1.appendingPathComponent("LycorisOfflineCache", isDirectory: true)
    let cacheDir2 = container2.appendingPathComponent("LycorisOfflineCache", isDirectory: true)
    let fixedKey = "com.lycoris.maps.test.fixed-eviction.\(UUID().uuidString)"
    defer {
      try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: container1.path)
      try? FileManager.default.removeItem(at: container1)
      try? FileManager.default.removeItem(at: container2)
      UserDefaults.standard.removeObject(forKey: fixedKey)
    }
    let fav = makeMarker(id: 1011, title: "Relocated Private", isPublic: false, reviewStatus: "PENDING")
    let pub = makeMarker(id: 1012, title: "Relocated Public", isPublic: true, reviewStatus: "APPROVED")
    let oldCache = OfflinePlaceCache(directory: cacheDir1, evictionDefaultsKey: fixedKey)
    let gen = await oldCache.currentPrivateGeneration()
    await oldCache.saveFavorites([fav], origin: origin, owner: "owner-1", language: "en", generation: gen)
    await oldCache.savePublicMarkers([pub], origin: origin, language: "en")

    try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: container1.path)
    await oldCache.removeFavorite(id: 1011, origin: origin, owner: "owner-1")
    await oldCache.removePublicMarker(id: 1012, origin: origin)

    // Simulate iOS app update relocating the container directory to a brand-new path.
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: container1.path)
    try FileManager.default.createDirectory(at: container2, withIntermediateDirectories: true)
    try FileManager.default.moveItem(at: cacheDir1, to: cacheDir2)

    let relocatedCache = OfflinePlaceCache(directory: cacheDir2, evictionDefaultsKey: fixedKey)
    let loadedFav = await relocatedCache.loadFavorites(origin: origin, owner: "owner-1", language: "en")
    let loadedPub = await relocatedCache.loadPublicMarker(id: 1012, origin: origin, language: "en")
    #expect(loadedFav?.isEmpty == true)
    #expect(loadedPub == nil)
  }

  // MARK: - R17 P2s: Account Switch Without Session Cookie & Transient Keychain Read Outage

  @Test func accountSwitchWithoutSessionCookieClearsPriorSessionAndTransientReadFailurePreservesLogin()
    async throws
  {
    let host = "r17-switch-transient-\(UUID().uuidString).example.invalid"
    let origin = URL(string: "https://\(host)")!
    let now = Date()
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    UserDefaults.standard.set(true, forKey: sentinel)
    let failReads = Mutex<Bool>(false)

    let vault = SessionCookieVault(
      origin: origin, service: service, installSentinelKey: sentinel,
      readKeychain: { query in
        if failReads.withLock({ $0 }) { return (errSecInteractionNotAllowed, nil) }
        var value: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &value)
        return (status, value as? Data)
      })
    defer {
      failReads.withLock { $0 = false }
      vault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
    }

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [R17SwitchAndTransientProtocol.self]
    let storage = try #require(config.httpCookieStorage)
    let cookieA = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "tok-A", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    try vault.applyAcceptedCookies(
      [cookieA], into: storage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-A", matching: storage, now: now)

    R17SwitchAndTransientProtocol.configure(host: host, mode: .validMeA)
    defer { R17SwitchAndTransientProtocol.clear(host: host) }

    let api = AccountAPI(baseURL: origin, session: URLSession(configuration: config), cookieVault: vault)
    let store = AccountStore(api: api, initialLanguage: "en")
    await store.restore()
    #expect(store.user?.publicId == "owner-A")

    // R17 P2 #2: Transient Keychain read failure closes open detail and denies private actions,
    // WITHOUT signing out or wiping credentials — recovering cleanly once Keychain is readable.
    let privateMarker = makeMarker(
      id: 1020, title: "Private Detail", isPublic: false, reviewStatus: "PENDING")
    store.select(privateMarker)
    #expect(store.selectedMarker?.id == 1020)
    failReads.withLock { $0 = true }
    #expect(!store.revalidateActiveSession())
    #expect(store.selectedMarker == nil)
    #expect(store.user?.publicId == "owner-A")
    failReads.withLock { $0 = false }
    #expect(store.revalidateActiveSession())
    #expect(store.user?.publicId == "owner-A")

    // R17 P2 #1a: Login returning B with NO Set-Cookie MUST wipe prior cookie A & owner A and fail.
    R17SwitchAndTransientProtocol.configure(host: host, mode: .loginBNoCookie)
    let switchedNoCookie = await store.authenticate(
      username: "userB", email: "", password: "pw", register: false)
    #expect(!switchedNoCookie)
    #expect(store.user == nil)
    let liveStorage = try #require(api.session.configuration.httpCookieStorage)
    #expect((liveStorage.cookies(for: origin) ?? []).isEmpty)

    // R17 P2 #1b: Login returning B with only a non-HttpOnly cookie (even if /api/me erroneously
    // returns A on BOTH initial verification and reconcile!) MUST wipe prior cookie A, reject
    // identity mismatch, and leave store.user == nil with empty cookies/bookmarks.
    try vault.applyAcceptedCookies(
      [cookieA], into: liveStorage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-A", matching: liveStorage, now: now)
    R17SwitchAndTransientProtocol.configure(host: host, mode: .loginBNonHttpOnlyAndMeReturnsA)
    let switchedMismatch = await store.authenticate(
      username: "userB", email: "", password: "pw", register: false)
    #expect(!switchedMismatch)
    #expect(store.user == nil)
    #expect(store.bookmarks.isEmpty)
    #expect((liveStorage.cookies(for: origin) ?? []).isEmpty)
    #expect(vault.loadOwner(matching: liveStorage) == nil)
  }

  // MARK: - R18 P2 #2 & #3: Offline Revalidation, Offline Restore & Library Fallback Under Transient Keychain Outage

  @Test func offlineRevalidationRestoreAndLibraryFallbackSurviveTransientKeychainOutageAndClosePrivateDetail()
    async throws
  {
    let dir = tempDir("r18-transient-keychain")
    defer { try? FileManager.default.removeItem(at: dir) }
    let host = "r18-transient-\(UUID().uuidString.lowercased()).example.test"
    let origin = URL(string: "https://\(host)")!
    let now = Date()
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    UserDefaults.standard.set(true, forKey: sentinel)
    let failReads = Mutex<Bool>(false)
    let failOnNextFavoritesRead = Mutex<Bool>(false)
    let vault = SessionCookieVault(
      origin: origin, service: service, installSentinelKey: sentinel,
      readKeychain: { query in
        if failReads.withLock({ $0 }) {
          return (errSecInteractionNotAllowed, nil)
        }
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        return (status, item as? Data)
      })
    defer {
      failReads.withLock { $0 = false }
      vault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
    }

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [R17SwitchAndTransientProtocol.self]
    let storage = try #require(config.httpCookieStorage)
    let cookieA = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "tok-A", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    try vault.applyAcceptedCookies(
      [cookieA], into: storage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-A", matching: storage, now: now)

    let favMarker = makeMarker(
      id: 1030, title: "Private Offline Fav", isPublic: false, reviewStatus: "PENDING")
    let cache = OfflinePlaceCache(
      directory: dir,
      beforeFavoritesReadHook: {
        let shouldFail = failOnNextFavoritesRead.withLock { flag -> Bool in
          let current = flag
          flag = false
          return current
        }
        if shouldFail {
          failReads.withLock { $0 = true }
        }
      })
    let gen = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [favMarker], origin: origin, owner: "owner-A", language: "en", generation: gen,
      isAuthorized: { true })

    defer { R17SwitchAndTransientProtocol.clear(host: host) }
    let api = AccountAPI(baseURL: origin, session: URLSession(configuration: config), cookieVault: vault)
    let liveStorage = try #require(api.session.configuration.httpCookieStorage)
    let store = AccountStore(api: api, offlineCache: cache, initialLanguage: "en")

    // Part A: Offline mode (user == nil, offline favorites loaded + offline detail open).
    R17SwitchAndTransientProtocol.configure(host: host, mode: .offline)
    await store.restore()
    #expect(store.user == nil)
    #expect(store.offlineCachedOwner == "owner-A")
    #expect(store.bookmarks.map(\.id) == [1030])
    #expect(store.selectOfflineFavorite(favMarker, owner: "owner-A", token: store.epoch))
    #expect(store.selectedMarker?.id == 1030)
    #expect(store.selectedOfflineOwner == "owner-A")

    // Transient Keychain read outage in offline mode: foreground revalidation AND offline restore
    // retry MUST close open detail, withhold in-memory offline rows, & deny access WITHOUT calling
    // expire() or wiping credentials/disk cache.
    failReads.withLock { $0 = true }
    #expect(!store.revalidateActiveSession())
    #expect(store.selectedMarker == nil)
    #expect(store.selectedOfflineOwner == nil)
    #expect(store.bookmarks.isEmpty)
    #expect(store.offlineCachedOwner == nil)
    #expect(!(liveStorage.cookies(for: origin) ?? []).isEmpty)

    await store.restore()
    #expect(store.selectedMarker == nil)
    #expect(store.bookmarks.isEmpty)
    #expect(store.offlineCachedOwner == nil)
    #expect(!(liveStorage.cookies(for: origin) ?? []).isEmpty)

    // Keychain recovers: session + disk cache are completely intact and reload cleanly offline.
    failReads.withLock { $0 = false }
    #expect(store.revalidateOfflineOwner() == "owner-A")
    #expect(store.revalidateActiveSession())
    await store.restore()
    #expect(store.offlineCachedOwner == "owner-A")
    #expect(store.bookmarks.map(\.id) == [1030])

    // Part B: Signed-in library fallback when Keychain outage starts BEFORE catch block
    // (both when bookmarks are already loaded AND when bookmarks are empty).
    R17SwitchAndTransientProtocol.configure(host: host, mode: .validMeAFavoritesOffline)
    await store.restore()
    #expect(store.user?.publicId == "owner-A")
    store.select(favMarker)
    #expect(store.selectedMarker?.id == 1030)
    failReads.withLock { $0 = true }
    await store.loadLibrary()
    #expect(store.selectedMarker == nil)
    #expect(store.bookmarks.isEmpty)
    #expect(store.user?.publicId == "owner-A")
    #expect(!(liveStorage.cookies(for: origin) ?? []).isEmpty)

    // Empty bookmarks + Keychain outage BEFORE catch block:
    // 1) select() refuses to open a new private detail while Keychain is unreadable.
    // 2) an already-open detail is closed and cache is withheld when loadLibrary() runs under outage.
    let freshMidStore = AccountStore(api: api, offlineCache: cache, initialLanguage: "en")
    R17SwitchAndTransientProtocol.configure(host: host, mode: .validMeAFavoritesOffline)
    await freshMidStore.restore()
    await freshMidStore.loadLibrary()
    #expect(freshMidStore.user?.publicId == "owner-A")
    #expect(freshMidStore.bookmarks.isEmpty)
    freshMidStore.select(favMarker)
    #expect(freshMidStore.selectedMarker == nil)
    failReads.withLock { $0 = false }
    freshMidStore.select(favMarker)
    #expect(freshMidStore.selectedMarker?.id == 1030)
    failReads.withLock { $0 = true }
    await freshMidStore.loadLibrary()
    #expect(freshMidStore.selectedMarker == nil)
    #expect(freshMidStore.bookmarks.isEmpty)
    #expect(freshMidStore.user?.publicId == "owner-A")

    // Part C: Signed-in library fallback when Keychain outage starts MID-READ inside loadFavorites.
    failReads.withLock { $0 = false }
    freshMidStore.select(favMarker)
    #expect(freshMidStore.selectedMarker?.id == 1030)
    failOnNextFavoritesRead.withLock { $0 = true }
    await freshMidStore.loadLibrary()
    #expect(freshMidStore.selectedMarker == nil)
    #expect(freshMidStore.bookmarks.isEmpty)
    #expect(freshMidStore.user?.publicId == "owner-A")
    #expect(!(liveStorage.cookies(for: origin) ?? []).isEmpty)

    // Keychain recovers again -> retry succeeds and serves cached favorites without re-login.
    failReads.withLock { $0 = false }
    await freshMidStore.loadLibrary()
    #expect(freshMidStore.user?.publicId == "owner-A")
    #expect(freshMidStore.bookmarks.map(\.id) == [1030])
  }

  // MARK: - R19 P2 #2: Cold-Start Transient Keychain Outage Retries Restore Without Bogus 401 Wipe

  @Test func coldStartTransientKeychainFailureRetriesRestoreBeforeMeAndPreservesSession()
    async throws
  {
    let dir = tempDir("r19-cold-start-keychain")
    defer { try? FileManager.default.removeItem(at: dir) }
    let host = "r19-cold-start-\(UUID().uuidString.lowercased()).example.test"
    let origin = URL(string: "https://\(host)")!
    let now = Date()
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    UserDefaults.standard.set(true, forKey: sentinel)

    // Seed a valid persisted Keychain session + cached offline favorite from an earlier launch.
    let failReads = Mutex<Bool>(false)
    let makeVault: () -> SessionCookieVault = {
      SessionCookieVault(
        origin: origin, service: service, installSentinelKey: sentinel,
        readKeychain: { query in
          if failReads.withLock({ $0 }) {
            return (errSecInteractionNotAllowed, nil)
          }
          var item: CFTypeRef?
          let status = SecItemCopyMatching(query as CFDictionary, &item)
          return (status, item as? Data)
        })
    }
    let seedVault = makeVault()
    defer {
      failReads.withLock { $0 = false }
      seedVault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
      R17SwitchAndTransientProtocol.clear(host: host)
    }

    let seedStorage = try #require(URLSessionConfiguration.ephemeral.httpCookieStorage)
    let cookieA = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "tok-A", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    try seedVault.applyAcceptedCookies(
      [cookieA], into: seedStorage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    seedVault.saveOwner("owner-A", matching: seedStorage, now: now)

    let favMarker = makeMarker(
      id: 1031, title: "Cold Start Private Fav", isPublic: false, reviewStatus: "PENDING")
    let cache = OfflinePlaceCache(directory: dir)
    let gen = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [favMarker], origin: origin, owner: "owner-A", language: "en", generation: gen,
      isAuthorized: { true })

    // Simulate cold start #1 (online recovery): Keychain is transiently unreadable at init AND
    // during the first restore() attempt. The empty ephemeral jar MUST NOT trigger a cookieless
    // /api/me -> 401 -> expire() wipe of the valid persisted session.
    failReads.withLock { $0 = true }
    R17SwitchAndTransientProtocol.configure(host: host, mode: .validMeA)
    let coldConfig1 = URLSessionConfiguration.ephemeral
    coldConfig1.protocolClasses = [R17SwitchAndTransientProtocol.self]
    let coldVault1 = makeVault()
    let coldAPI1 = AccountAPI(
      baseURL: origin, session: URLSession(configuration: coldConfig1), cookieVault: coldVault1,
      restoreFromVault: true)
    let coldStore1 = AccountStore(api: coldAPI1, offlineCache: cache, initialLanguage: "en")

    await coldStore1.restore()
    #expect(coldStore1.user == nil)
    #expect(coldStore1.bookmarks.isEmpty)

    // Keychain recovers -> next restore() retries cookie restoration BEFORE sending /api/me,
    // attaches LYCORIS_SESSION=tok-A, and signs owner-A in seamlessly.
    failReads.withLock { $0 = false }
    await coldStore1.restore()
    #expect(coldStore1.user?.publicId == "owner-A")

    // Simulate cold start #2 (offline recovery): Keychain unreadable at init, then recovers offline.
    failReads.withLock { $0 = true }
    R17SwitchAndTransientProtocol.configure(host: host, mode: .offline)
    let coldConfig2 = URLSessionConfiguration.ephemeral
    coldConfig2.protocolClasses = [R17SwitchAndTransientProtocol.self]
    let coldVault2 = makeVault()
    let coldAPI2 = AccountAPI(
      baseURL: origin, session: URLSession(configuration: coldConfig2), cookieVault: coldVault2,
      restoreFromVault: true)
    let coldStore2 = AccountStore(api: coldAPI2, offlineCache: cache, initialLanguage: "en")

    await coldStore2.restore()
    #expect(coldStore2.user == nil)
    #expect(coldStore2.bookmarks.isEmpty)

    // Keychain recovers while device stays offline -> lazy restore populates cookies and serves
    // the preserved offline favorites snapshot cleanly.
    failReads.withLock { $0 = false }
    #expect(coldStore2.revalidateOfflineOwner() == "owner-A")
    await coldStore2.restore()
    #expect(coldStore2.offlineCachedOwner == "owner-A")
    #expect(coldStore2.bookmarks.map(\.id) == [1031])
  }

  // MARK: - R20 P2 #1 & #2: Suspended View Blocks Bookmark Rollback & Expiry After Suspension Wipes Disk

  @Test func suspendedViewBlocksInFlightBookmarkRollbackAndSubsequentOfflineExpiryWipesDiskCache()
    async throws
  {
    let dir = tempDir("r20-suspend-rollback-and-expiry")
    defer { try? FileManager.default.removeItem(at: dir) }
    let host = "r20-suspend-\(UUID().uuidString.lowercased()).example.test"
    let origin = URL(string: "https://\(host)")!
    let now = Date()
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    UserDefaults.standard.set(true, forKey: sentinel)
    let failReads = Mutex<Bool>(false)
    let vault = SessionCookieVault(
      origin: origin, service: service, installSentinelKey: sentinel,
      readKeychain: { query in
        if failReads.withLock({ $0 }) { return (errSecInteractionNotAllowed, nil) }
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        return (status, item as? Data)
      })
    defer {
      failReads.withLock { $0 = false }
      vault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
      R17SwitchAndTransientProtocol.clear(host: host)
    }

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [R17SwitchAndTransientProtocol.self]
    let storage = try #require(config.httpCookieStorage)
    let cookieA = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "tok-A", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    try vault.applyAcceptedCookies(
      [cookieA], into: storage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-A", matching: storage, now: now)

    let fav1 = makeMarker(id: 1032, title: "Pending Toggle Private Fav", isPublic: false, reviewStatus: "PENDING")
    let favPayload = try JSONEncoder().encode([fav1])
    let favoriteGate = DeferredFetchGate()
    let cache = OfflinePlaceCache(directory: dir)
    let api = AccountAPI(baseURL: origin, session: URLSession(configuration: config), cookieVault: vault)
    let liveStorage = try #require(api.session.configuration.httpCookieStorage)
    let store = AccountStore(api: api, offlineCache: cache, initialLanguage: "en")

    // Part 1: In-flight bookmark removal fails AFTER Keychain suspension -> rollback MUST NOT
    // put the private row back into store.bookmarks or bookmarkOverrides while suspended.
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload, favoriteGate: favoriteGate)
    await store.restore()
    await store.loadLibrary()
    #expect(store.user?.publicId == "owner-A")
    #expect(store.bookmarks.map(\.id) == [1032])

    let toggleTask = Task { await store.toggleBookmark(1032) }
    await favoriteGate.waitUntilEntered()

    failReads.withLock { $0 = true }
    #expect(!store.revalidateActiveSession())
    #expect(store.bookmarks.isEmpty)
    #expect(store.user?.publicId == "owner-A")

    await favoriteGate.resume(with: .failure(URLError(.notConnectedToInternet)))
    await toggleTask.value
    #expect(store.bookmarks.isEmpty)
    #expect(!store.isBookmarked(1032))
    #expect(store.user?.publicId == "owner-A")

    // Part 2: Offline favorites loaded -> Keychain outage suspends view -> cookie expires before
    // Keychain recovers -> subsequent offline revalidation MUST call expire() & wipe private disk!
    failReads.withLock { $0 = false }
    let gen = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [fav1], origin: origin, owner: "owner-A", language: "en", generation: gen,
      isAuthorized: { true })
    let offlineStore = AccountStore(api: api, offlineCache: cache, initialLanguage: "en")
    R17SwitchAndTransientProtocol.configure(host: host, mode: .offline)
    await offlineStore.restore()
    #expect(offlineStore.user == nil)
    #expect(offlineStore.offlineCachedOwner == "owner-A")
    #expect(offlineStore.bookmarks.map(\.id) == [1032])

    // Transient Keychain outage suspends in-memory rows WITHOUT wiping disk cache yet.
    failReads.withLock { $0 = true }
    #expect(!offlineStore.revalidateActiveSession())
    #expect(offlineStore.bookmarks.isEmpty)
    #expect(offlineStore.offlineCachedOwner == nil)
    await offlineStore.flushPendingCacheOperations()
    let preservedDuringOutage = await cache.loadFavorites(
      origin: origin, owner: "owner-A", language: "en", isAuthorized: { true })
    #expect(preservedDuringOutage?.map(\.id) == [1032])

    // Cookie genuinely expires locally before Keychain becomes readable again.
    for cookie in liveStorage.cookies(for: origin) ?? [] {
      liveStorage.deleteCookie(cookie)
    }
    failReads.withLock { $0 = false }

    // Confirmed `.expired` after suspension MUST still revoke and wipe the expired owner's disk snapshot!
    #expect(!offlineStore.revalidateActiveSession())
    await offlineStore.flushPendingCacheOperations()
    let wipedAfterExpiry = await cache.loadFavorites(
      origin: origin, owner: "owner-A", language: "en", isAuthorized: { true })
    #expect(wipedAfterExpiry == nil)
  }

  // MARK: - R21 P2 #1–#3: Late 404 Reload Guard, First-Read Suspension Switch, & Durable Wipe Watermark

  @Test func late404DoesNotReloadSuspendedLibraryFirstReadSuspensionWipesOnSwitchAndFailedClearSuppressesStaleDisk()
    async throws
  {
    let dir = tempDir("r21-three-p2s")
    defer { try? FileManager.default.removeItem(at: dir) }
    let host = "r21-p2-\(UUID().uuidString.lowercased()).example.test"
    let origin = URL(string: "https://\(host)")!
    let now = Date()
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    let evictionKey = "com.lycoris.maps.offline-cache.evictions.test.\(id)"
    UserDefaults.standard.set(true, forKey: sentinel)
    let failReads = Mutex<Bool>(false)
    let failOnFirstFavoritesRead = Mutex<Bool>(false)
    let vault = SessionCookieVault(
      origin: origin, service: service, installSentinelKey: sentinel,
      readKeychain: { query in
        if failReads.withLock({ $0 }) { return (errSecInteractionNotAllowed, nil) }
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        return (status, item as? Data)
      })
    defer {
      failReads.withLock { $0 = false }
      vault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
      UserDefaults.standard.removeObject(forKey: evictionKey)
      R17SwitchAndTransientProtocol.clear(host: host)
    }

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [R17SwitchAndTransientProtocol.self]
    let storage = try #require(config.httpCookieStorage)
    let cookieA = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "tok-A", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    try vault.applyAcceptedCookies(
      [cookieA], into: storage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-A", matching: storage, now: now)

    let favA = makeMarker(id: 1034, title: "Private Fav A", isPublic: false, reviewStatus: "PENDING")
    let favPayload = try JSONEncoder().encode([favA])
    let marker404Gate = DeferredFetchGate()
    let cache = OfflinePlaceCache(
      directory: dir,
      evictionDefaultsKey: evictionKey,
      beforeFavoritesReadHook: {
        let shouldFail = failOnFirstFavoritesRead.withLock { flag -> Bool in
          let current = flag
          flag = false
          return current
        }
        if shouldFail { failReads.withLock { $0 = true } }
      })
    let api = AccountAPI(baseURL: origin, session: URLSession(configuration: config), cookieVault: vault)
    let liveStorage = try #require(api.session.configuration.httpCookieStorage)

    // 1. R21 P2 #1: Authenticated place-link lookup gets suspended mid-flight, then returns 404.
    // Late 404 MUST evict marker 1035 WITHOUT calling reloadLibrary() to repopulate withheld rows.
    let store1 = AccountStore(api: api, offlineCache: cache, initialLanguage: "en")
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload, marker404Gate: marker404Gate)
    await store1.restore()
    await store1.loadLibrary()
    #expect(store1.user?.publicId == "owner-A")
    #expect(store1.bookmarks.map(\.id) == [1034])

    let public404API = StubMarkerService(baseURL: origin, outcome: .failure(PlaceFailure.unavailable))
    let link = try #require(PlaceLink(url: URL(string: "https://lycoris-map.com/maps?markerId=1035")!))
    let linkTask = Task {
      await PlaceLinkResolver.resolve(
        link: link, account: store1, markerAPI: public404API, offlineCache: cache)
    }
    await marker404Gate.waitUntilEntered()

    failReads.withLock { $0 = true }
    #expect(!store1.revalidateActiveSession())
    #expect(store1.bookmarks.isEmpty)

    await marker404Gate.resume(with: .success(Data()))
    let resolution = await linkTask.value
    #expect(resolution == .failed(.unavailable))
    try await Task.sleep(for: .milliseconds(40))
    #expect(store1.bookmarks.isEmpty)

    // 2. R21 P2 #2: Suspension during FIRST cold-start offline loadOfflineFavorites preserves
    // owner A even before offlineCachedOwner is assigned; subsequent switch to B wipes A on disk.
    failReads.withLock { $0 = false }
    let genA = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [favA], origin: origin, owner: "owner-A", language: "en", generation: genA,
      isAuthorized: { true })
    let offlineStore = AccountStore(api: api, offlineCache: cache, initialLanguage: "en")
    R17SwitchAndTransientProtocol.configure(host: host, mode: .offline)
    failOnFirstFavoritesRead.withLock { $0 = true }
    await offlineStore.restore()
    #expect(offlineStore.offlineCachedOwner == nil)
    #expect(offlineStore.bookmarks.isEmpty)

    // Keychain recovers under owner B -> owner-switch check MUST detect A != B and wipe A's snapshot!
    failReads.withLock { $0 = false }
    let cookieB = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "tok-B", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    try vault.applyAcceptedCookies(
      [cookieB], into: liveStorage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName),
      replacingSession: true, now: now)
    vault.saveOwner("owner-B", matching: liveStorage, now: now)
    #expect(offlineStore.revalidateOfflineOwner() == nil)
    await offlineStore.flushPendingCacheOperations()
    let wipedAOnSwitch = await cache.loadFavorites(
      origin: origin, owner: "owner-A", language: "en", isAuthorized: { true })
    #expect(wipedAOnSwitch == nil)

    // 3. R21 P2 #3: Failed clearPrivateData() deletion persists durable wipe watermark BEFORE I/O,
    // suppressing pre-expiry snapshots even after filesystem recovery, relaunch, and same-owner re-login.
    let failingClearDir = tempDir("r21-failed-clear")
    defer { try? FileManager.default.removeItem(at: failingClearDir) }
    let failingClearKey = "com.lycoris.maps.offline-cache.evictions.test.failclear.\(id)"
    defer { UserDefaults.standard.removeObject(forKey: failingClearKey) }
    let failingCache = OfflinePlaceCache(
      directory: failingClearDir,
      evictionDefaultsKey: failingClearKey,
      removeFile: { _ in throw NSError(domain: NSPOSIXErrorDomain, code: Int(EACCES)) })
    let preExpiryGen = await failingCache.currentPrivateGeneration()
    await failingCache.saveFavorites(
      [favA], origin: origin, owner: "owner-A", language: "en", generation: preExpiryGen,
      isAuthorized: { true })
    // Expiry triggers clearPrivateData(), but file deletion fails with EACCES.
    await failingCache.clearPrivateData()

    // Simulate relaunch + recovered filesystem + new valid session for the SAME owner-A.
    let recoveredCache = OfflinePlaceCache(
      directory: failingClearDir, evictionDefaultsKey: failingClearKey)
    let staleAfterRelogin = await recoveredCache.loadFavorites(
      origin: origin, owner: "owner-A", language: "en", isAuthorized: { true })
    #expect(staleAfterRelogin == nil)

    // A fresh post-relogin snapshot receives a strictly higher savedSeq and loads normally.
    let freshFav = makeMarker(
      id: 1036, title: "Fresh Post-Relogin Fav", isPublic: false, reviewStatus: "PENDING")
    let postReloginGen = await recoveredCache.currentPrivateGeneration()
    await recoveredCache.saveFavorites(
      [freshFav], origin: origin, owner: "owner-A", language: "en", generation: postReloginGen,
      isAuthorized: { true })
    let loadedFresh = await recoveredCache.loadFavorites(
      origin: origin, owner: "owner-A", language: "en", isAuthorized: { true })
    #expect(loadedFresh?.map(\.id) == [1036])
  }

  // MARK: - R22 P2 #1–#3: Cold-Start Offline Expiry Wipe, Suspended Language Switch, & Share Scope Invalidation

  @Test func coldStartOfflineExpiryWipesDiskLanguageSwitchRespectsSuspensionAndScopeInvalidatesShare()
    async throws
  {
    let dir = tempDir("r22-three-p2s")
    defer { try? FileManager.default.removeItem(at: dir) }
    let host = "r22-p2-\(UUID().uuidString.lowercased()).example.test"
    let origin = URL(string: "https://\(host)")!
    let now = Date()
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    let evictionKey = "com.lycoris.maps.offline-cache.evictions.test.\(id)"
    UserDefaults.standard.set(true, forKey: sentinel)
    let failReads = Mutex<Bool>(false)
    let vault = SessionCookieVault(
      origin: origin, service: service, installSentinelKey: sentinel,
      readKeychain: { query in
        if failReads.withLock({ $0 }) { return (errSecInteractionNotAllowed, nil) }
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        return (status, item as? Data)
      })
    defer {
      failReads.withLock { $0 = false }
      vault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
      UserDefaults.standard.removeObject(forKey: evictionKey)
      R17SwitchAndTransientProtocol.clear(host: host)
    }

    let favA = makeMarker(id: 1037, title: "Private R22 Fav", isPublic: false, reviewStatus: "PENDING")
    let favPayload = try JSONEncoder().encode([favA])

    // 1. R22 P2 #1: Cookie expired while app was terminated, next launch is cold-start offline.
    // Even with zero in-memory state (offlineCachedOwner == nil), restore() MUST wipe A's disk snapshot!
    let cache = OfflinePlaceCache(directory: dir, evictionDefaultsKey: evictionKey)
    let seedGen = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [favA], origin: origin, owner: "owner-A", language: "en", generation: seedGen,
      isAuthorized: { true })
    let coldConfig = URLSessionConfiguration.ephemeral
    coldConfig.protocolClasses = [R17SwitchAndTransientProtocol.self]
    R17SwitchAndTransientProtocol.configure(host: host, mode: .offline)
    let coldAPI = AccountAPI(
      baseURL: origin, session: URLSession(configuration: coldConfig), cookieVault: vault,
      restoreFromVault: true)
    let coldStore = AccountStore(api: coldAPI, offlineCache: cache, initialLanguage: "en")
    await coldStore.restore()
    await coldStore.flushPendingCacheOperations()
    let leftoverAfterColdOfflineExpiry = await cache.loadFavorites(
      origin: origin, owner: "owner-A", language: "en", isAuthorized: { true })
    #expect(leftoverAfterColdOfflineExpiry == nil)

    // 2. R22 P2 #2 & #3: Signed-in user hits transient Keychain outage ->
    //    - privateViewGeneration bumps so AccountPresentationScope invalidates open Share/Navigate sheets
    //    - changing language (or calling loadLibrary / select) while suspended MUST NOT repopulate rows!
    let activeConfig = URLSessionConfiguration.ephemeral
    activeConfig.protocolClasses = [R17SwitchAndTransientProtocol.self]
    let storage = try #require(activeConfig.httpCookieStorage)
    let cookieA = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "tok-A", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    try vault.applyAcceptedCookies(
      [cookieA], into: storage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-A", matching: storage, now: now)

    R17SwitchAndTransientProtocol.configure(host: host, mode: .validMeA, favoritesData: favPayload)
    let activeAPI = AccountAPI(
      baseURL: origin, session: URLSession(configuration: activeConfig), cookieVault: vault)
    let activeStore = AccountStore(api: activeAPI, offlineCache: cache, initialLanguage: "en")
    await activeStore.restore()
    await activeStore.loadLibrary()
    #expect(activeStore.user?.publicId == "owner-A")
    #expect(activeStore.bookmarks.map(\.id) == [1037])

    // Capture Share / Navigate presentation scope while private view is active.
    let genBefore = activeStore.privateViewGeneration
    let shareScope = AccountPresentationScope(
      owner: "owner-A", epoch: activeStore.epoch, privateViewGeneration: genBefore)
    #expect(
      shareScope.matches(
        owner: activeStore.user?.publicId, epoch: activeStore.epoch,
        privateViewGeneration: activeStore.privateViewGeneration))

    // Keychain becomes unreadable -> suspension bumps observable privateViewGeneration,
    // invalidating Share/Navigate scope even while user & epoch survive!
    failReads.withLock { $0 = true }
    #expect(!activeStore.revalidateActiveSession())
    #expect(activeStore.bookmarks.isEmpty)
    #expect(activeStore.privateViewGeneration != genBefore)
    #expect(
      !shareScope.matches(
        owner: activeStore.user?.publicId, epoch: activeStore.epoch,
        privateViewGeneration: activeStore.privateViewGeneration))

    // Changing language while Keychain is STILL unreadable MUST NOT repopulate suspended library!
    activeStore.updateLanguage("zh")
    await activeStore.loadLibrary()
    activeStore.select(favA)
    try await Task.sleep(for: .milliseconds(40))
    #expect(activeStore.bookmarks.isEmpty)
    #expect(activeStore.selectedMarker == nil)
    #expect(activeStore.user?.publicId == "owner-A")

    // Once Keychain recovers, library reloads normally without re-login.
    failReads.withLock { $0 = false }
    await activeStore.loadLibrary()
    #expect(activeStore.bookmarks.map(\.id) == [1037])
  }

  // MARK: - R23 P2 #1–#3: Post-Await Revalidation on Bookmark Rollback, Detail/Photo Timeout, & Gallery Photo

  @Test func postAwaitRevalidationBlocksUnobservedRollbackClosesFailedDetailAndRejectsGalleryPhoto()
    async throws
  {
    let host = "r23-p2-\(UUID().uuidString.lowercased()).example.test"
    let origin = URL(string: "https://\(host)")!
    let now = Date()
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    UserDefaults.standard.set(true, forKey: sentinel)
    let failReads = Mutex<Bool>(false)
    let vault = SessionCookieVault(
      origin: origin, service: service, installSentinelKey: sentinel,
      readKeychain: { query in
        if failReads.withLock({ $0 }) { return (errSecInteractionNotAllowed, nil) }
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        return (status, item as? Data)
      })
    defer {
      failReads.withLock { $0 = false }
      vault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
      R17SwitchAndTransientProtocol.clear(host: host)
    }

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [R17SwitchAndTransientProtocol.self]
    let storage = try #require(config.httpCookieStorage)
    let cookieA = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "tok-A", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    try vault.applyAcceptedCookies(
      [cookieA], into: storage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-A", matching: storage, now: now)

    var markerWithGallery = makeMarker(
      id: 1038, title: "Private Gallery Marker", isPublic: false, reviewStatus: "PENDING")
    markerWithGallery.photos = [
      MarkerPhoto(id: 1, url: "/uploads/markers/p1.jpg", sortOrder: 0),
      MarkerPhoto(id: 2, url: "/uploads/markers/p2.jpg", sortOrder: 1),
    ]
    let markerData = try JSONEncoder().encode(markerWithGallery)
    let favPayload = try JSONEncoder().encode([markerWithGallery])
    let api = AccountAPI(baseURL: origin, session: URLSession(configuration: config), cookieVault: vault)
    let store = AccountStore(api: api, initialLanguage: "en")

    // 1. R23 P2 #1: Unfavorite times out AFTER Keychain goes unreadable with NO intervening revalidation.
    // Rollback MUST revalidate, suspend the view, and NEVER put removedMarker back into store.bookmarks!
    let favGate = DeferredFetchGate()
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload, favoriteGate: favGate)
    await store.restore()
    await store.loadLibrary()
    #expect(store.bookmarks.map(\.id) == [1038])

    let toggleTask = Task { await store.toggleBookmark(1038) }
    await favGate.waitUntilEntered()
    // Flip Keychain unreadable directly — do NOT call revalidateActiveSession() first!
    failReads.withLock { $0 = true }
    await favGate.resume(with: .failure(URLError(.timedOut)))
    await toggleTask.value
    #expect(store.bookmarks.isEmpty)
    #expect(!store.isBookmarked(1038))
    #expect(store.user?.publicId == "owner-A")

    // 2. R23 P2 #2: Detail fetch times out AFTER Keychain goes unreadable mid-flight ->
    // catch path MUST revalidate, suspend, and close selectedMarker (NOT leave it open with .failed).
    failReads.withLock { $0 = false }
    let detailGate = DeferredFetchGate()
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload, detailGate: detailGate)
    store.select(markerWithGallery)
    #expect(store.selectedMarker?.id == 1038)
    await detailGate.waitUntilEntered()
    failReads.withLock { $0 = true }
    await detailGate.resume(with: .failure(URLError(.timedOut)))
    try await Task.sleep(for: .milliseconds(40))
    #expect(store.selectedMarker == nil)
    #expect(store.detailState == .idle)
    #expect(store.user?.publicId == "owner-A")

    // 3. R23 P2 #3: Secondary gallery photo request completes AFTER Keychain goes unreadable mid-flight ->
    // placePhoto() MUST revalidate, close detail, and throw CancellationError instead of returning bytes!
    failReads.withLock { $0 = false }
    let detailGate2 = DeferredFetchGate()
    let photoGate = DeferredFetchGate()
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload,
      detailGate: detailGate2, photoGate: photoGate)
    store.select(markerWithGallery)
    await detailGate2.waitUntilEntered()
    await detailGate2.resume(with: .success(markerData))
    for _ in 0..<50 where store.detailState != .loaded {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(store.detailState == .loaded)
    #expect(store.selectedMarker?.id == 1038)

    let secondaryURL = origin.appendingPathComponent("uploads/markers/p2.jpg")
    let photoTask = Task { try await store.placePhoto(secondaryURL) }
    await photoGate.waitUntilEntered()
    failReads.withLock { $0 = true }
    await photoGate.resume(with: .success(Data([0xFF, 0xD8, 0xFF, 0xD9])))
    await #expect(throws: CancellationError.self) {
      _ = try await photoTask.value
    }
    #expect(store.selectedMarker == nil)
    #expect(store.user?.publicId == "owner-A")
  }

  // MARK: - R24 P2 #1–#4: Delete 409 Reconcile, Photo Timeout Cancellation, Edit Outage, & Multi-Lang Unfavorite

  @Test func delete409ReconcilePhotoTimeoutEditOutageAndCrossLanguageUnfavoriteAllStayConsistent()
    async throws
  {
    let dir = tempDir("r24-four-p2s")
    let journalDir = tempDir("r24-journal")
    defer {
      try? FileManager.default.removeItem(at: dir)
      try? FileManager.default.removeItem(at: journalDir)
    }
    let host = "r24-p2-\(UUID().uuidString.lowercased()).example.test"
    let origin = URL(string: "https://\(host)")!
    let now = Date()
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    let evictionKey = "com.lycoris.maps.offline-cache.evictions.test.\(id)"
    UserDefaults.standard.set(true, forKey: sentinel)
    let failReads = Mutex<Bool>(false)
    let vault = SessionCookieVault(
      origin: origin, service: service, installSentinelKey: sentinel,
      readKeychain: { query in
        if failReads.withLock({ $0 }) { return (errSecInteractionNotAllowed, nil) }
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        return (status, item as? Data)
      })
    defer {
      failReads.withLock { $0 = false }
      vault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
      UserDefaults.standard.removeObject(forKey: evictionKey)
      R17SwitchAndTransientProtocol.clear(host: host)
    }

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [R17SwitchAndTransientProtocol.self]
    let storage = try #require(config.httpCookieStorage)
    let cookieA = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "tok-A", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    try vault.applyAcceptedCookies(
      [cookieA], into: storage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-A", matching: storage, now: now)

    var privateMarker = makeMarker(
      id: 1038, title: "Private R24 Marker", isPublic: false, reviewStatus: "PENDING")
    privateMarker.photos = [
      MarkerPhoto(id: 1, url: "/uploads/markers/p1.jpg", sortOrder: 0),
      MarkerPhoto(id: 2, url: "/uploads/markers/p2.jpg", sortOrder: 1),
    ]
    let markerData = try JSONEncoder().encode(privateMarker)
    let favPayload = try JSONEncoder().encode([privateMarker])
    let cache = OfflinePlaceCache(directory: dir, evictionDefaultsKey: evictionKey)
    let api = AccountAPI(baseURL: origin, session: URLSession(configuration: config), cookieVault: vault)
    let store = AccountStore(api: api, offlineCache: cache, initialLanguage: "en")

    // 1. R24 #1: DELETE returns 409, reconcile()'s /api/me fails offline while Keychain is unreadable ->
    // reconcile() MUST revalidate and close the open private selectedMarker!
    let delete409Gate = DeferredFetchGate()
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload,
      detailData: markerData, delete409Gate: delete409Gate)
    await store.restore()
    await store.loadLibrary()
    store.select(privateMarker)
    for _ in 0..<50 where store.detailState != .loaded {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(store.selectedMarker?.id == 1038)

    let deleteTask = Task { await store.deleteMarker(1038) }
    await delete409Gate.waitUntilEntered()
    // Switch /api/me to offline AND Keychain to unreadable before releasing DELETE 409.
    R17SwitchAndTransientProtocol.configure(host: host, mode: .offline)
    failReads.withLock { $0 = true }
    await delete409Gate.resume(with: .success(Data()))
    let deleted = await deleteTask.value
    #expect(!deleted)
    #expect(store.selectedMarker == nil)
    #expect(store.user?.publicId == "owner-A")

    // 2. R24 #2: Secondary photo download TIMES OUT after Keychain becomes unreadable ->
    // placePhoto() MUST close detail AND throw CancellationError (not URLError.timedOut)!
    failReads.withLock { $0 = false }
    let photoGate = DeferredFetchGate()
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload,
      detailData: markerData, photoGate: photoGate)
    store.select(privateMarker)
    for _ in 0..<50 where store.detailState != .loaded {
      try await Task.sleep(for: .milliseconds(5))
    }
    let secondaryURL = origin.appendingPathComponent("uploads/markers/p2.jpg")
    let photoTask = Task { try await store.placePhoto(secondaryURL) }
    await photoGate.waitUntilEntered()
    failReads.withLock { $0 = true }
    await photoGate.resume(with: .failure(URLError(.timedOut)))
    await #expect(throws: CancellationError.self) {
      _ = try await photoTask.value
    }
    #expect(store.selectedMarker == nil)

    // 3. R24 #3: Private edit GET succeeds AFTER Keychain goes unreadable mid-flight ->
    // contributionRequest / ContributionStore.edit MUST throw CancellationError & persist NO draft!
    failReads.withLock { $0 = false }
    let editDetailGate = DeferredFetchGate()
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload, detailGate: editDetailGate)
    await store.restore()
    let contribution = ContributionStore(journal: ContributionJournal(directory: journalDir))
    contribution.connect(store, monitorNetwork: false)
    contribution.synchronize()
    let editTask = Task { try await contribution.edit(1038) }
    await editDetailGate.waitUntilEntered()
    failReads.withLock { $0 = true }
    await editDetailGate.resume(with: .success(markerData))
    await #expect(throws: CancellationError.self) {
      try await editTask.value
    }
    #expect(contribution.draft == nil)
    #expect(contribution.drafts.isEmpty)

    // 4. R24 #4: Confirmed unfavorite online in "en" MUST evict the favorite across ALL cached
    // languages ("en" AND "zh") so relaunching offline in "zh" never resurrects or reopens it!
    failReads.withLock { $0 = false }
    let seedGen = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [privateMarker], origin: origin, owner: "owner-A", language: "en", generation: seedGen,
      isAuthorized: { true })
    await cache.saveFavorites(
      [privateMarker], origin: origin, owner: "owner-A", language: "zh", generation: seedGen,
      isAuthorized: { true })
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload)
    await store.loadLibrary()
    #expect(store.bookmarks.map(\.id) == [1038])
    // Now unfavorite 1038 online in "en" (favorites refresh returns []).
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: Data("[]".utf8))
    await store.toggleBookmark(1038)
    await store.flushPendingCacheOperations()

    // Relaunch offline in "zh": removed favorite 1038 MUST NOT reappear!
    let offlineZhStore = AccountStore(api: api, offlineCache: cache, initialLanguage: "zh")
    R17SwitchAndTransientProtocol.configure(host: host, mode: .offline)
    await offlineZhStore.restore()
    #expect(offlineZhStore.bookmarks.isEmpty)
    let cachedZh = await cache.loadFavorites(
      origin: origin, owner: "owner-A", language: "zh", isAuthorized: { true })
    #expect(cachedZh == nil || cachedZh?.isEmpty == true)
  }

  // MARK: - R25 P2 #1 & #2: Stale Photo Timeout After Prior Expiry & Saved Draft Suspension

  @Test func stalePhotoTimeoutAfterExpiryThrowsCancellationAndSavedPrivateDraftsSuspendCleanly()
    async throws
  {
    let journalDir = tempDir("r25-journal")
    defer { try? FileManager.default.removeItem(at: journalDir) }
    let host = "r25-p2-\(UUID().uuidString.lowercased()).example.test"
    let origin = URL(string: "https://\(host)")!
    let now = Date()
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    UserDefaults.standard.set(true, forKey: sentinel)
    let failReads = Mutex<Bool>(false)
    let failAfterReads = Mutex<Int?>(nil)
    let keychainFailureCount = Mutex<Int>(0)
    let vault = SessionCookieVault(
      origin: origin, service: service, installSentinelKey: sentinel,
      readKeychain: { query in
        let shouldFail = failAfterReads.withLock { remaining -> Bool in
          if let count = remaining {
            if count <= 0 { return true }
            remaining = count - 1
            return false
          }
          return false
        }
        if shouldFail || failReads.withLock({ $0 }) {
          keychainFailureCount.withLock { $0 += 1 }
          return (errSecInteractionNotAllowed, nil)
        }
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        return (status, item as? Data)
      })
    defer {
      failAfterReads.withLock { $0 = nil }
      failReads.withLock { $0 = false }
      vault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
      R17SwitchAndTransientProtocol.clear(host: host)
    }

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [R17SwitchAndTransientProtocol.self]
    let storage = try #require(config.httpCookieStorage)
    let cookieA = try #require(
      HTTPCookie(properties: [
        .name: SessionCookieVault.defaultSessionCookieName, .value: "tok-A", .domain: host,
        .path: "/", .secure: "TRUE", HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .expires: now.addingTimeInterval(3600),
      ]))
    try vault.applyAcceptedCookies(
      [cookieA], into: storage,
      sessionCookie: .known(SessionCookieVault.defaultSessionCookieName), now: now)
    vault.saveOwner("owner-A", matching: storage, now: now)

    var privateMarker = makeMarker(
      id: 1038, title: "Private R25 Marker", isPublic: false, reviewStatus: "PENDING")
    privateMarker.photos = [
      MarkerPhoto(id: 1, url: "/uploads/markers/p1.jpg", sortOrder: 0),
      MarkerPhoto(id: 2, url: "/uploads/markers/p2.jpg", sortOrder: 1),
    ]
    let markerData = try JSONEncoder().encode(privateMarker)
    let favPayload = try JSONEncoder().encode([privateMarker])
    let api = AccountAPI(baseURL: origin, session: URLSession(configuration: config), cookieVault: vault)
    let liveStorage = try #require(api.session.configuration.httpCookieStorage)
    let store = AccountStore(api: api, initialLanguage: "en")

    // 1. R25 P2 #2 & R26 P2 #1–#2: Saved private edit draft MUST be withheld on Keychain suspension,
    // blocked in openDraft()/refreshDrafts()/removeQueuedPhoto() during outage, and recover via
    // refreshDrafts() (My Places .onAppear / .refreshable) without requiring a separate synchronize().
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload, detailData: markerData)
    await store.restore()
    let contribution = ContributionStore(journal: ContributionJournal(directory: journalDir))
    contribution.connect(store, monitorNetwork: false)
    contribution.synchronize()
    try await contribution.edit(1038)
    let savedDraftID = try #require(contribution.draft?.id)
    #expect(contribution.drafts.map(\.id) == [savedDraftID])

    // R26 P2 #1: Mid-operation Keychain outage inside removeQueuedPhoto's checkpoint() MUST throw
    // CancellationError and NEVER republish the replacement photo into photoPreview or draft!
    try contribution.choosePhoto(Data([0xFF, 0xD8, 0x01, 0xFF, 0xD9]))
    try contribution.addPhoto(Data([0xFF, 0xD8, 0x02, 0xFF, 0xD9]))
    let primaryPhotoID = try #require(contribution.draft?.photoID)
    failAfterReads.withLock { $0 = 1 }  // Entry check passes; checkpoint()'s check fails!
    #expect(throws: CancellationError.self) {
      try contribution.removeQueuedPhoto(primaryPhotoID)
    }
    #expect(contribution.photoPreview == nil)
    #expect(contribution.draft == nil)
    #expect(contribution.drafts.isEmpty)
    failAfterReads.withLock { $0 = nil }

    // While Keychain remains unreadable, refreshDrafts() / openDraft() / synchronize() stay withheld.
    failReads.withLock { $0 = true }
    contribution.refreshDrafts()
    #expect(contribution.drafts.isEmpty)
    #expect(throws: CancellationError.self) {
      try contribution.openDraft(savedDraftID)
    }
    #expect(contribution.draft == nil)
    contribution.synchronize()
    #expect(contribution.drafts.isEmpty)

    // R26 P2 #2: Keychain recovers while app stays active -> My Places refreshDrafts() alone
    // re-synchronizes from the preserved disk journal and makes drafts & openDraft() work again!
    failReads.withLock { $0 = false }
    contribution.refreshDrafts()
    #expect(contribution.drafts.map(\.id) == [savedDraftID])
    try contribution.openDraft(savedDraftID)
    #expect(contribution.draft?.id == savedDraftID)

    // R27 P2 #1: addPhoto() mid-operation suspension MUST preserve the committed JPEG on disk!
    let journal = ContributionJournal(directory: journalDir)
    failAfterReads.withLock { $0 = 1 }  // Entry check passes; checkpoint()'s check fails!
    #expect(throws: CancellationError.self) {
      try contribution.addPhoto(Data([0xFF, 0xD8, 0x03, 0xFF, 0xD9]))
    }
    failAfterReads.withLock { $0 = nil }
    contribution.refreshDrafts()
    try contribution.openDraft(savedDraftID)
    let queuedID = try #require(contribution.draft?.queuedPhotos?.first?.id)
    #expect(FileManager.default.fileExists(atPath: journal.photoURL(queuedID).path))

    // R27 P2 #2: removeQueuedPhoto() on a non-primary photo under mid-operation suspension MUST
    // delete the unreferenced JPEG right after committing the updated draft (zero orphaned bytes)!
    failAfterReads.withLock { $0 = 1 }  // Entry check passes; checkpoint()'s check fails!
    #expect(throws: CancellationError.self) {
      try contribution.removeQueuedPhoto(queuedID)
    }
    #expect(!FileManager.default.fileExists(atPath: journal.photoURL(queuedID).path))
    failAfterReads.withLock { $0 = nil }

    // R28 P2 #2: Mid-beforeSend Keychain outage MUST roll an unsent edit back to `.draft`
    // (with `requestBody == nil`) and NEVER send `PATCH` or recover as `.uncertainEdit`!
    // Exercise both checkpoint failure points: (a) before `draft = .editing` (read #1 passes, #2 fails)
    // and (b) inside `refreshDrafts()` after `draft = .editing` (reads #1 & #2 pass, #3 fails).
    contribution.refreshDrafts()
    try contribution.openDraft(savedDraftID)
    var editedFields = try #require(contribution.draft?.fields)
    editedFields.title = "Updated Private R27 Title"
    contribution.update(editedFields)
    let updatedMarker = makeMarker(
      id: 1038, title: "Updated Private R27 Title", isPublic: false, reviewStatus: "PENDING")
    let updatedMarkerData = try JSONEncoder().encode(updatedMarker)
    for allowedBeforeSendReads in [1, 2] {
      let meCount = Mutex<Int>(0)
      let patchAttempts = Mutex<Int>(0)
      keychainFailureCount.withLock { $0 = 0 }
      R17SwitchAndTransientProtocol.configure(
        host: host, mode: .validMeA, favoritesData: favPayload, detailData: updatedMarkerData,
        onMeSuccess: {
          meCount.withLock { $0 += 1 }
          failAfterReads.withLock { $0 = allowedBeforeSendReads }
        },
        onPatchAttempt: {
          patchAttempts.withLock { $0 += 1 }
        })
      contribution.submit()
      for _ in 0..<200 where meCount.withLock({ $0 }) == 0 || contribution.isWorking || contribution.draft != nil {
        try await Task.sleep(for: .milliseconds(5))
      }
      #expect(meCount.withLock { $0 } == 1)
      #expect(keychainFailureCount.withLock { $0 } >= 1)
      #expect(contribution.draft == nil)
      #expect(!contribution.isWorking)
      #expect(patchAttempts.withLock { $0 } == 0)
      failAfterReads.withLock { $0 = nil }
      let afterCancelDrafts = try journal.list(owner: "owner-A", origin: origin.absoluteString)
      let rolledBack = try #require(afterCancelDrafts.first(where: { $0.id == savedDraftID }))
      #expect(rolledBack.phase == .draft)
      #expect(rolledBack.requestBody == nil)
      // Recover cleanly after Keychain returns so the next sub-test reopens the same `.draft`.
      R17SwitchAndTransientProtocol.configure(
        host: host, mode: .validMeA, favoritesData: favPayload, detailData: updatedMarkerData)
      contribution.refreshDrafts()
      try contribution.openDraft(savedDraftID)
      #expect(contribution.draft?.phase == .draft)
    }

    // R29 P2 #1: Cancelling `resendEdit()` at the FIRST `beforeSend` guard (0 allowed reads after
    // `/api/me`) MUST send 0 PATCH requests AND leave `.draft` on disk with `requestBody == nil`!
    var uncertainDraft = try #require(contribution.draft)
    uncertainDraft.phase = .uncertainEdit
    uncertainDraft.requestBody = try uncertainDraft.encodedRequest()
    try journal.save(uncertainDraft)
    contribution.refreshDrafts()
    try contribution.openDraft(savedDraftID)
    #expect(contribution.draft?.phase == .uncertainEdit)
    let resendMeCount = Mutex<Int>(0)
    let resendPatchAttempts = Mutex<Int>(0)
    keychainFailureCount.withLock { $0 = 0 }
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload, detailData: updatedMarkerData,
      onMeSuccess: {
        resendMeCount.withLock { $0 += 1 }
        failAfterReads.withLock { $0 = 0 }
      },
      onPatchAttempt: {
        resendPatchAttempts.withLock { $0 += 1 }
      })
    try contribution.resendEdit()
    for _ in 0..<200
      where resendMeCount.withLock({ $0 }) == 0 || contribution.isWorking || contribution.draft != nil
    {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(resendMeCount.withLock { $0 } == 1)
    #expect(keychainFailureCount.withLock { $0 } >= 1)
    #expect(contribution.draft == nil)
    #expect(!contribution.isWorking)
    #expect(resendPatchAttempts.withLock { $0 } == 0)
    failAfterReads.withLock { $0 = nil }
    let afterResendCancel = try journal.list(owner: "owner-A", origin: origin.absoluteString)
    let resentRolledBack = try #require(afterResendCancel.first(where: { $0.id == savedDraftID }))
    #expect(resentRolledBack.phase == .draft)
    #expect(resentRolledBack.requestBody == nil)
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload, detailData: updatedMarkerData)
    contribution.refreshDrafts()
    try contribution.openDraft(savedDraftID)
    #expect(contribution.draft?.phase == .draft)

    // R27 P2 #3: Confirmed PATCH receipt whose post-save checkpoint hits Keychain outage MUST NOT
    // let invalidate()->stop() overwrite `.uploading` on disk with `.uncertainEdit`!
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload, detailData: updatedMarkerData,
      onPatchSuccess: {
        // Let contributionRequest's post-send revalidate pass (read #1), then fail checkpoint()'s
        // revalidate (read #2) right after `.uploading` is written to disk!
        failAfterReads.withLock { $0 = 1 }
      })
    contribution.submit()
    for _ in 0..<200 where contribution.isWorking || contribution.draft != nil {
      try await Task.sleep(for: .milliseconds(5))
    }
    failAfterReads.withLock { $0 = nil }
    let diskDrafts = try journal.list(owner: "owner-A", origin: origin.absoluteString)
    let persistedAfterPatch = try #require(diskDrafts.first(where: { $0.id == savedDraftID }))
    #expect(persistedAfterPatch.phase == .uploading)
    #expect(persistedAfterPatch.markerID == 1038)

    // R28 P2 #1: Keychain suspension right at final photo completion (`phase == .complete`) MUST
    // still delete BOTH the draft JSON and final uploaded JPEG from disk (zero stranded files)!
    let finalPhotoID = try #require(persistedAfterPatch.photoID)
    let finalPhotoSize = try #require(persistedAfterPatch.photoSize)
    #expect(FileManager.default.fileExists(atPath: journal.photoURL(finalPhotoID).path))
    let completedReceipt = try JSONEncoder().encode(
      UploadReceipt(
        uploadId: UUID().uuidString, markerId: 1038, totalBytes: finalPhotoSize,
        receivedBytes: finalPhotoSize, chunkSize: 262_144, status: "COMPLETED"))
    let uploadInitCount = Mutex<Int>(0)
    keychainFailureCount.withLock { $0 = 0 }
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload, detailData: updatedMarkerData,
      uploadInitData: completedReceipt,
      onUploadInitSuccess: {
        uploadInitCount.withLock { $0 += 1 }
        // Let contributionRequest post-send revalidate (#1) and receipt checkpoint (#2 + #3)
        // pass, then fail `ensureAuthorizedDraftAccess()` inside `if value.phase == .complete` (#4).
        failAfterReads.withLock { $0 = 3 }
      })
    // Reopening the `.uploading` draft triggers `resume()` automatically.
    contribution.refreshDrafts()
    for _ in 0..<200 where uploadInitCount.withLock({ $0 }) == 0 || contribution.isWorking || contribution.draft != nil {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(uploadInitCount.withLock { $0 } == 1)
    #expect(keychainFailureCount.withLock { $0 } >= 1)
    #expect(contribution.draft == nil)
    #expect(!contribution.isWorking)
    failAfterReads.withLock { $0 = nil }
    #expect(try journal.list(owner: "owner-A", origin: origin.absoluteString).isEmpty)
    #expect(!FileManager.default.fileExists(atPath: journal.photoURL(finalPhotoID).path))
    let remainingJournalFiles = try FileManager.default.contentsOfDirectory(
      at: journalDir, includingPropertiesForKeys: nil)
    #expect(remainingJournalFiles.isEmpty)

    // R29 P2 #3: Upgrade recovery cleans up any validated `.complete` record and its referenced
    // JPEG stranded by an earlier version for the signed-in owner, while leaving other owners alone.
    let strandedPhotoA = UUID()
    let strandedInfoA = try journal.savePhoto(Data([0xFF, 0xD8, 0x0A, 0xFF, 0xD9]), id: strandedPhotoA)
    var strandedDraftA = ContributionDraft(
      owner: "owner-A", origin: origin.absoluteString,
      point: try #require(privateMarker.point), language: "zh", marker: privateMarker)
    strandedDraftA.phase = .complete
    strandedDraftA.photoID = strandedPhotoA
    strandedDraftA.photoHash = strandedInfoA.hash
    strandedDraftA.photoSize = strandedInfoA.size
    strandedDraftA.upload = UploadReceipt(
      uploadId: UUID().uuidString, markerId: 1038, totalBytes: strandedInfoA.size,
      receivedBytes: strandedInfoA.size, chunkSize: 262_144, status: "COMPLETED")
    try journal.save(strandedDraftA)

    let strandedPhotoB = UUID()
    let strandedInfoB = try journal.savePhoto(Data([0xFF, 0xD8, 0x0B, 0xFF, 0xD9]), id: strandedPhotoB)
    var strandedDraftB = ContributionDraft(
      owner: "owner-B", origin: origin.absoluteString,
      point: try #require(privateMarker.point), language: "zh", marker: privateMarker)
    strandedDraftB.phase = .complete
    strandedDraftB.photoID = strandedPhotoB
    strandedDraftB.photoHash = strandedInfoB.hash
    strandedDraftB.photoSize = strandedInfoB.size
    strandedDraftB.upload = UploadReceipt(
      uploadId: UUID().uuidString, markerId: 1038, totalBytes: strandedInfoB.size,
      receivedBytes: strandedInfoB.size, chunkSize: 262_144, status: "COMPLETED")
    try journal.save(strandedDraftB)

    let strandedDraftAURL = journalDir.appendingPathComponent("draft-\(strandedDraftA.id.uuidString).json")
    let strandedDraftBURL = journalDir.appendingPathComponent("draft-\(strandedDraftB.id.uuidString).json")
    #expect(FileManager.default.fileExists(atPath: strandedDraftAURL.path))
    #expect(FileManager.default.fileExists(atPath: journal.photoURL(strandedPhotoA).path))
    #expect(FileManager.default.fileExists(atPath: strandedDraftBURL.path))
    #expect(FileManager.default.fileExists(atPath: journal.photoURL(strandedPhotoB).path))

    // Opening My Places / refreshDrafts() as owner-A cleans up owner-A's stranded files only.
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload, detailData: updatedMarkerData)
    contribution.refreshDrafts()
    #expect(contribution.drafts.isEmpty)
    #expect(!contribution.hasUnreadableDrafts)
    #expect(!FileManager.default.fileExists(atPath: strandedDraftAURL.path))
    #expect(!FileManager.default.fileExists(atPath: journal.photoURL(strandedPhotoA).path))
    #expect(FileManager.default.fileExists(atPath: strandedDraftBURL.path))
    #expect(FileManager.default.fileExists(atPath: journal.photoURL(strandedPhotoB).path))

    // 2. R25 P2 #1: Secondary photo download times out AFTER another session check ALREADY expired
    // the account (so matches(owner, token) is already false!) -> MUST throw CancellationError.
    let photoGate = DeferredFetchGate()
    R17SwitchAndTransientProtocol.configure(
      host: host, mode: .validMeA, favoritesData: favPayload,
      detailData: markerData, photoGate: photoGate)
    store.select(privateMarker)
    for _ in 0..<50 where store.detailState != .loaded {
      try await Task.sleep(for: .milliseconds(5))
    }
    let secondaryURL = origin.appendingPathComponent("uploads/markers/p2.jpg")
    let photoTask = Task { try await store.placePhoto(secondaryURL) }
    await photoGate.waitUntilEntered()

    // Expire account BEFORE the photo request finishes timing out.
    for cookie in liveStorage.cookies(for: origin) ?? [] {
      liveStorage.deleteCookie(cookie)
    }
    #expect(!store.revalidateActiveSession())
    #expect(store.user == nil)

    await photoGate.resume(with: .failure(URLError(.timedOut)))
    await #expect(throws: CancellationError.self) {
      _ = try await photoTask.value
    }
  }

  // MARK: - R3 P1-1: Already-Open Private Detail Revoked Before Action on Continuous Local Expiry

  @Test func activeSessionRevalidationClosesOpenPrivateDetailWhenCookieExpiresContinuously()
    async throws
  {
    let origin = URL(string: "https://continuous-expiry.example.test")!
    let privateMarker = makeMarker(
      id: 880, title: "Private Active Detail", isPublic: false, reviewStatus: "PENDING")
    let accountAPI = StubLinkAccountService(
      baseURL: origin, identity: "owner-1", privateMarkers: [880: privateMarker],
      favoriteList: [privateMarker], tracksPersistentSession: true)
    accountAPI.recordSessionOwner("owner-1")
    let account = AccountStore(api: accountAPI, initialLanguage: "en")
    await account.restore()
    account.select(privateMarker)
    #expect(account.selectedMarker?.id == 880)

    // Cookie expires locally while app stays continuously active in foreground.
    accountAPI.clearSession()
    #expect(!account.revalidateActiveSession())
    #expect(account.user == nil)
    #expect(account.selectedMarker == nil)
    #expect(account.bookmarks.isEmpty)
  }

  // MARK: - P2-2 & P2-3: Deterministic Superseded Cache Read Guard & Resolved Public Cache Handoff

  @Test func closingDetailDuringOfflineCacheReadNeverPublishesOrphanedFailure() async throws {
    let dir = tempDir("p2-2-cache-close")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cacheReadGate = SignalGate()
    let cache = OfflinePlaceCache(
      directory: dir,
      beforePublicReadHook: { await cacheReadGate.enterAndWait() })
    let origin = URL(string: "https://close-cache.example.test")!
    let marker = makeMarker(id: 700, title: "Station", isPublic: true, reviewStatus: "APPROVED")
    await cache.savePublicMarkers([marker], origin: origin, language: "en")

    let api = OriginDeferredMarkers(baseURL: origin)
    let store = PlaceStore(api: api, language: "en", offlineCache: cache)
    store.select(store.presentation(marker))
    for _ in 0..<200 where await api.count() < 1 {
      try await Task.sleep(for: .milliseconds(5))
    }
    await api.finish(0, .failure(PlaceFailure.network))
    // Deterministically wait until the catch block has ACTUALLY entered `loadPublicMarker`.
    await cacheReadGate.waitUntilEntered()
    store.closeDetail()
    await cacheReadGate.release()
    try await Task.sleep(for: .milliseconds(30))
    #expect(store.selectedPlace == nil)
    #expect(store.detailState == .idle)
    store.stop()
  }

  @Test func resolvedPublicOfflineLinkPopulatesPlaceStoreWithoutSecondNetworkFetch() async throws {
    let dir = tempDir("p2-3-no-second-get")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://cached-public.example.test")!
    let marker = makeMarker(id: 701, title: "Cached Public", isPublic: true, reviewStatus: "APPROVED")
    await cache.savePublicMarkers([marker], origin: origin, language: "en")

    let offlineAPI = StubMarkerService(baseURL: origin, outcome: .failure(PlaceFailure.network))
    let account = AccountStore(
      api: StubLinkAccountService(baseURL: origin, identity: nil),
      offlineCache: cache, initialLanguage: "en")
    let link = try #require(PlaceLink(url: URL(string: "https://lycoris-map.com/maps?markerId=701")!))
    let resolved = await PlaceLinkResolver.resolve(
      link: link, account: account, markerAPI: offlineAPI, offlineCache: cache)

    guard case .opened(let cachedMarker, access: .publicPlace(cachedFailure: .network, _)) = resolved
    else {
      Issue.record("Expected offline public cache hit with .network, got \(resolved)")
      return
    }

    let deferred = OriginDeferredMarkers(baseURL: origin)
    let store = PlaceStore(api: deferred, language: "en", offlineCache: cache)
    store.selectResolvedPublic(cachedMarker, cachedFailure: .network)
    #expect(store.selectedPlace?.id == "701")
    #expect(store.detailState == .failed(.network))
    #expect(await deferred.count() == 0)
    store.stop()
  }

  // MARK: - P2-1: Dismissing One Banner Reveals Independent Viewport Failure & Prunes Per-Source

  @Test func dismissingResultsBannerRevealsIndependentViewportFailureAndPrunesPerSource() {
    let resultsBanner = MapBannerFailure(source: .results, failure: .network)
    let viewportBanner = MapBannerFailure(source: .viewport, failure: .rateLimited)

    // Both results and viewport failed while detail is open -> results surfaces first.
    let first = MapErrorPresentation.bannerFailure(
      accountDetail: .idle, storeDetail: .loaded,
      results: .failed(.network), viewport: .failed(.rateLimited),
      hasSelectedPlace: true, usingAccountDetail: false, hasBrowse: true,
      showingBookmarks: false, selectingLocation: false,
      usesSidebar: true, sidebarContentVisible: true, detent: .expanded,
      dismissed: []
    )
    #expect(first == resultsBanner)

    // Dismissing results MUST immediately reveal the independent viewport failure!
    let second = MapErrorPresentation.bannerFailure(
      accountDetail: .idle, storeDetail: .loaded,
      results: .failed(.network), viewport: .failed(.rateLimited),
      hasSelectedPlace: true, usingAccountDetail: false, hasBrowse: true,
      showingBookmarks: false, selectingLocation: false,
      usesSidebar: true, sidebarContentVisible: true, detent: .expanded,
      dismissed: [resultsBanner]
    )
    #expect(second == viewportBanner)

    // Unrelated viewport recovery MUST NOT bring back the dismissed results banner.
    let prunedAfterViewportLoads = MapErrorPresentation.pruneDismissed(
      [resultsBanner],
      accountDetail: .idle, storeDetail: .loaded,
      results: .failed(.network), viewport: .loaded)
    #expect(prunedAfterViewportLoads == [resultsBanner])

    // Retrying results (.loading) prunes the dismissed entry so a later failure reappears.
    let prunedAfterResultsRetry = MapErrorPresentation.pruneDismissed(
      [resultsBanner],
      accountDetail: .idle, storeDetail: .loaded,
      results: .loading, viewport: .loaded)
    #expect(prunedAfterResultsRetry.isEmpty)
  }

  // MARK: - P1-1, P1-2, P1-3: Scope Invalidation, Two-Links Before Presentation, Guest/Expired 401

  @Test func incomingDeepLinkReplacesUnpresentedModalInPlaceAndProtectsTransitions() throws {
    let urlA = try #require(URL(string: "https://lycoris-map.com/maps?markerId=42"))
    let urlB = try #require(URL(string: "https://lycoris-map.com/maps?markerId=99"))
    let linkA = try #require(PlaceLink(url: urlA))
    let linkB = try #require(PlaceLink(url: urlB))

    // Link B arrives after Link A set modal = .link(A), BEFORE SwiftUI presented A -> replaces in-place!
    #expect(
      MapLinkDisposition.evaluate(
        url: urlB,
        modal: .link(QueuedPlaceLink(link: linkA, ownerPublicId: nil)),
        selectingLocation: false,
        isModalPresented: false,
        isDismissingModal: false
      ) == .openNow(linkB))

    // Once A IS onscreen, Link B dismisses & queues; Link C during dismissal queues cleanly.
    #expect(
      MapLinkDisposition.evaluate(
        url: urlB,
        modal: .link(QueuedPlaceLink(link: linkA, ownerPublicId: nil)),
        selectingLocation: false,
        isModalPresented: true,
        isDismissingModal: false
      ) == .dismissAndQueue(linkB))
    #expect(
      MapLinkDisposition.evaluate(
        url: urlB,
        modal: nil,
        selectingLocation: false,
        isModalPresented: false,
        isDismissingModal: true
      ) == .queueWhileDismissing(linkB))

    // Protected range / SettingsHome / account / contribution / protected transitions return .error.
    for protected: MapModal in [
      .settings(.range), .settingsHome, .account(.profile), .contribution(editID: nil),
    ] {
      #expect(
        MapLinkDisposition.evaluate(
          url: urlA, modal: protected, selectingLocation: false, isModalPresented: true) == .error)
    }

    // External active link survives A -> nil 401; account-scoped submission link does not.
    let externalLink = QueuedPlaceLink(link: linkA, ownerPublicId: nil)
    #expect(externalLink.survivesIdentityChange(currentOwner: nil))
    let submissionLink = QueuedPlaceLink(link: linkA, ownerPublicId: "owner-1")
    #expect(!submissionLink.survivesIdentityChange(currentOwner: nil))

    // AccountPresentationScope invalidates Share & Navigate on owner or epoch change.
    let epoch1 = UUID()
    let epoch2 = UUID()
    let scope = AccountPresentationScope(owner: "owner-1", epoch: epoch1)
    #expect(scope.matches(owner: "owner-1", epoch: epoch1))
    #expect(!scope.matches(owner: "owner-1", epoch: epoch2))
    #expect(!scope.matches(owner: nil, epoch: epoch1))
    #expect(!scope.matches(owner: "owner-2", epoch: epoch1))
  }

  // MARK: - Map Pin Display, Buffered Viewport Caching & Background Preload

  @Test func mapPinsDisableClusteringAndCollisionHidingForAllPins() throws {
    let shanghai = try #require(GeoPoint(latitude: 31.2304, longitude: 121.4737))
    let markerA = makeMarker(id: 901, title: "Place A", isPublic: true, reviewStatus: "APPROVED")
    let markerB = makeMarker(id: 902, title: "Place B", isPublic: true, reviewStatus: "APPROVED")
    let placeA = PlacePresentation(marker: markerA, origin: nil, located: false, baseURL: nil)
    let placeB = PlacePresentation(marker: markerB, origin: nil, located: false, baseURL: nil)

    let viewModel = NativeMapView(
      topInset: 0, bottomInset: 0,
      places: [placeA, placeB],
      selectedPlaceID: placeB.id)
    let coordinator = viewModel.makeCoordinator()

    let unselectedView = MKAnnotationView(annotation: nil, reuseIdentifier: "place")
    let unselectedPin = NativeMapView.PlaceAnnotation(place: placeA, coordinate: shanghai.coordinate)
    coordinator.configure(unselectedView, for: unselectedPin)
    #expect(unselectedView.clusteringIdentifier == nil)
    #expect(unselectedView.displayPriority == .required)

    let selectedView = MKAnnotationView(annotation: nil, reuseIdentifier: "place")
    let selectedPin = NativeMapView.PlaceAnnotation(place: placeB, coordinate: shanghai.coordinate)
    coordinator.configure(selectedView, for: selectedPin)
    #expect(selectedView.clusteringIdentifier == nil)
    #expect(selectedView.displayPriority == .required)
  }

  @Test func bufferedViewportReusesCoveredWindowsMergesAcrossCitiesAndPreloadsFromCache()
    async throws
  {
    let dir = tempDir("ios-map-perf-viewport")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://map-perf.example.test")!

    let shanghaiMarker = Marker(
      id: 101, version: 1, lat: 31.2304, lng: 121.4737, category: .toilet,
      title: "Shanghai Station", description: nil, openTimeStart: "08:00", openTimeEnd: "22:00",
      markImage: nil, contentLanguage: "zh", isPublic: true, reviewStatus: "APPROVED")
    let beijingMarkerA = Marker(
      id: 201, version: 1, lat: 39.9042, lng: 116.4074, category: .nursing,
      title: "Beijing Station A", description: nil, openTimeStart: "08:00", openTimeEnd: "22:00",
      markImage: nil, contentLanguage: "zh", isPublic: true, reviewStatus: "APPROVED")
    let beijingMarkerB = Marker(
      id: 202, version: 1, lat: 39.9142, lng: 116.4174, category: .medical,
      title: "Beijing Station B", description: nil, openTimeStart: "08:00", openTimeEnd: "22:00",
      markImage: nil, contentLanguage: "zh", isPublic: true, reviewStatus: "APPROVED")

    func makeViewport(lat: Double, lng: Double, spanMeters: Double) throws -> MapViewport {
      let region = MKCoordinateRegion(
        center: CLLocationCoordinate2D(latitude: lat, longitude: lng),
        latitudinalMeters: spanMeters, longitudinalMeters: spanMeters)
      let topLeft = MKMapPoint(
        CLLocationCoordinate2D(
          latitude: region.center.latitude + region.span.latitudeDelta / 2,
          longitude: region.center.longitude - region.span.longitudeDelta / 2))
      let bottomRight = MKMapPoint(
        CLLocationCoordinate2D(
          latitude: region.center.latitude - region.span.latitudeDelta / 2,
          longitude: region.center.longitude + region.span.longitudeDelta / 2))
      let rect = MKMapRect(
        x: min(topLeft.x, bottomRight.x), y: min(topLeft.y, bottomRight.y),
        width: abs(bottomRight.x - topLeft.x), height: abs(bottomRight.y - topLeft.y))
      return try #require(MapViewport(rect: rect, center: region.center, space: .wgs84))
    }

    let shanghaiVP = try makeViewport(lat: 31.2304, lng: 121.4737, spanMeters: 10_000)
    let shanghaiNearbyVP = try makeViewport(lat: 31.2500, lng: 121.4900, spanMeters: 6_000)
    let beijingVP = try makeViewport(lat: 39.9042, lng: 116.4074, spanMeters: 10_000)

    // 1. Buffered viewport request + covered window skip + incremental cross-city merge.
    let api = OriginDeferredMarkers(baseURL: origin)
    let store = PlaceStore(api: api, language: "zh", offlineCache: cache)
    defer { store.stop() }

    store.viewportChanged(shanghaiVP, debounce: false)
    for _ in 0..<200 where await api.count() < 1 {
      try await Task.sleep(for: .milliseconds(5))
    }
    let firstQuery = await api.queries.first
    #expect(firstQuery == .viewport(shanghaiVP.bufferedBounds()[0]))
    await api.finish(0, .success([shanghaiMarker]))
    for _ in 0..<200 where store.viewportState != .loaded {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(store.viewportMarkers.map(\.id) == [101])

    // Pan/zoom inside the 55% Shanghai buffer -> ZERO network requests!
    store.viewportChanged(shanghaiNearbyVP, debounce: true)
    try await Task.sleep(for: .milliseconds(220))
    #expect(await api.count() == 1)
    #expect(store.viewportState == .loaded)
    #expect(store.viewportMarkers.map(\.id) == [101])

    // Pan to Beijing -> fetches Beijing and INCREMENTALLY keeps Shanghai #101 + Beijing #201!
    store.viewportChanged(beijingVP, debounce: false)
    for _ in 0..<200 where await api.count() < 2 {
      try await Task.sleep(for: .milliseconds(5))
    }
    await api.finish(1, .success([beijingMarkerA]))
    for _ in 0..<200 where store.viewportState != .loaded {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(store.viewportMarkers.map(\.id) == [101, 201])

    // Panning back to Shanghai hits the cached window with ZERO network calls!
    store.viewportChanged(shanghaiVP, debounce: true)
    try await Task.sleep(for: .milliseconds(220))
    #expect(await api.count() == 2)

    // Forced refresh of Beijing where #201 was removed and #202 added -> removes #201, preserves Shanghai #101!
    store.viewportChanged(beijingVP, debounce: false)
    for _ in 0..<200 where await api.count() < 3 {
      try await Task.sleep(for: .milliseconds(5))
    }
    await api.finish(2, .success([beijingMarkerB]))
    for _ in 0..<200 where store.viewportState != .loaded {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(store.viewportMarkers.map(\.id) == [101, 202])

    // 2. Cold-launch preload hydrates disk cache immediately BEFORE network returns, then covers world.
    let api2 = OriginDeferredMarkers(baseURL: origin)
    let coldStore = PlaceStore(api: api2, language: "zh", offlineCache: cache)
    defer { coldStore.stop() }
    coldStore.preloadPublicMarkersIfNeeded()
    for _ in 0..<200 {
      let apiCount = await api2.count()
      if coldStore.viewportMarkers.count >= 2 && apiCount >= 1 { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    // Disk cache hydrated BOTH Shanghai #101 and Beijing #202 BEFORE network even returned!
    #expect(coldStore.viewportMarkers.map(\.id) == [101, 202])
    #expect(await api2.queries.first == .viewport(.world))

    await api2.finish(0, .success([shanghaiMarker, beijingMarkerA, beijingMarkerB]))
    for _ in 0..<200 where coldStore.viewportMarkers.count < 3 {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(coldStore.viewportMarkers.map(\.id) == [101, 201, 202])

    // After world preload, panning to Beijing or Shanghai triggers ZERO additional network requests!
    coldStore.viewportChanged(beijingVP, debounce: true)
    coldStore.viewportChanged(shanghaiVP, debounce: true)
    try await Task.sleep(for: .milliseconds(220))
    #expect(await api2.count() == 1)
    #expect(coldStore.viewportState == .loaded)

    // 404 eviction removes marker immediately and clears covered windows without resurrecting it.
    coldStore.removeUnavailable(201)
    #expect(!coldStore.viewportMarkers.contains(where: { $0.id == 201 }))
  }

  // MARK: - Localization

  @Test func mapSourceFooterHasChineseLocalization() {
    let key: String.LocalizationValue =
      "The map uses Apple Maps, with attribution shown on the map. Walking directions can open Apple Maps or other installed map apps."
    let zh = String(appLocalized: key, language: .chinese)
    #expect(zh.contains("Apple 地图"))
    #expect(zh.contains("步行导航"))
  }

  // MARK: - Helpers

  private func isolatedVault(origin: URL) -> (vault: SessionCookieVault, cleanup: () -> Void) {
    let id = UUID().uuidString
    let service = "com.lycoris.maps.session-cookies.test.\(id)"
    let sentinel = "com.lycoris.maps.session-cookies.installed.test.\(id)"
    UserDefaults.standard.set(true, forKey: sentinel)
    let vault = SessionCookieVault(origin: origin, service: service, installSentinelKey: sentinel)
    return (vault, {
      vault.clear()
      UserDefaults.standard.removeObject(forKey: sentinel)
    })
  }

  private func tempDir(_ prefix: String) -> URL {
    FileManager.default.temporaryDirectory.appendingPathComponent(
      "lycoris-r120-\(prefix)-\(UUID().uuidString)", isDirectory: true)
  }

  private func makeMarker(
    id: Int64, title: String, isPublic: Bool, reviewStatus: String,
    contentLanguage: String = "en"
  ) -> Marker {
    Marker(
      id: id, version: 1, lat: 31.2397, lng: 121.4998, category: .toilet,
      title: title, description: nil, openTimeStart: "08:00", openTimeEnd: "22:00",
      markImage: nil, contentLanguage: contentLanguage, isPublic: isPublic,
      reviewStatus: reviewStatus)
  }
}

private final class Login200EnvelopeFailProtocol: URLProtocol, @unchecked Sendable {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func startLoading() {
    let url = request.url!
    let headers = [
      "Content-Type": "application/json",
      "Set-Cookie": "analytics_session=track-id; HttpOnly; Secure; Path=/; Max-Age=7200",
    ]
    let response = HTTPURLResponse(
      url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(#"{"code":4001,"data":null}"#.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
  override func stopLoading() {}
}

private final class FailedAuthExtendingCookieProtocol: URLProtocol, @unchecked Sendable {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func startLoading() {
    let url = request.url!
    let isRegister = url.path.hasSuffix("api/register")
    let status = isRegister ? 401 : 200
    let body = isRegister ? #"{"code":401,"data":null}"# : #"{"code":4001,"data":null}"#
    let headers = [
      "Content-Type": "application/json",
      "Set-Cookie":
        "\(SessionCookieVault.defaultSessionCookieName)=forged-extended; HttpOnly; Secure; Path=/; Max-Age=86400",
    ]
    let response = HTTPURLResponse(
      url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(body.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
  override func stopLoading() {}
}

private final class R17SwitchAndTransientProtocol: URLProtocol, @unchecked Sendable {
  enum Mode: Sendable {
    case validMeA
    case loginBNoCookie
    case loginBNonHttpOnlyAndMeReturnsA
    case offline
    case validMeAFavoritesOffline
  }
  private struct Config: Sendable {
    let mode: Mode
    let favoritesData: Data?
    let favoriteGate: DeferredFetchGate?
    let marker404Gate: DeferredFetchGate?
    let detailData: Data?
    let detailGate: DeferredFetchGate?
    let photoGate: DeferredFetchGate?
    let delete409Gate: DeferredFetchGate?
    let onMeSuccess: (@Sendable () -> Void)?
    let onPatchAttempt: (@Sendable () -> Void)?
    let onPatchSuccess: (@Sendable () -> Void)?
    let uploadInitData: Data?
    let onUploadInitSuccess: (@Sendable () -> Void)?
  }
  private static let configs = Mutex<[String: Config]>([:])

  static func configure(
    host: String,
    mode: Mode,
    favoritesData: Data? = nil,
    favoriteGate: DeferredFetchGate? = nil,
    marker404Gate: DeferredFetchGate? = nil,
    detailData: Data? = nil,
    detailGate: DeferredFetchGate? = nil,
    photoGate: DeferredFetchGate? = nil,
    delete409Gate: DeferredFetchGate? = nil,
    onMeSuccess: (@Sendable () -> Void)? = nil,
    onPatchAttempt: (@Sendable () -> Void)? = nil,
    onPatchSuccess: (@Sendable () -> Void)? = nil,
    uploadInitData: Data? = nil,
    onUploadInitSuccess: (@Sendable () -> Void)? = nil
  ) {
    configs.withLock {
      $0[host] = Config(
        mode: mode, favoritesData: favoritesData, favoriteGate: favoriteGate,
        marker404Gate: marker404Gate, detailData: detailData, detailGate: detailGate,
        photoGate: photoGate, delete409Gate: delete409Gate, onMeSuccess: onMeSuccess,
        onPatchAttempt: onPatchAttempt, onPatchSuccess: onPatchSuccess,
        uploadInitData: uploadInitData, onUploadInitSuccess: onUploadInitSuccess)
    }
  }

  static func clear(host: String) {
    configs.withLock { _ = $0.removeValue(forKey: host) }
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let url = request.url!
    let config = Self.configs.withLock { $0[url.host ?? ""] }
    let mode = config?.mode ?? .validMeA
    let cookieHeader = request.value(forHTTPHeaderField: "Cookie") ?? ""

    if mode == .offline {
      client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
      return
    }

    if url.path.hasSuffix("/favorite"), let gate = config?.favoriteGate {
      nonisolated(unsafe) let proto = self
      Task {
        do {
          let data = try await gate.enter()
          let response = HTTPURLResponse(
            url: url, statusCode: 200, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"])!
          proto.client?.urlProtocol(proto, didReceive: response, cacheStoragePolicy: .notAllowed)
          proto.client?.urlProtocol(proto, didLoad: data)
          proto.client?.urlProtocolDidFinishLoading(proto)
        } catch {
          proto.client?.urlProtocol(proto, didFailWithError: error)
        }
      }
      return
    }

    if url.path.contains("api/markers/1035"), let gate = config?.marker404Gate {
      nonisolated(unsafe) let proto = self
      Task {
        _ = try? await gate.enter()
        let response = HTTPURLResponse(
          url: url, statusCode: 404, httpVersion: "HTTP/1.1",
          headerFields: ["Content-Type": "application/json"])!
        proto.client?.urlProtocol(proto, didReceive: response, cacheStoragePolicy: .notAllowed)
        proto.client?.urlProtocol(proto, didLoad: Data(#"{"code":404}"#.utf8))
        proto.client?.urlProtocolDidFinishLoading(proto)
      }
      return
    }

    if request.httpMethod == "DELETE", url.path.contains("api/markers/1038"),
      let gate = config?.delete409Gate
    {
      nonisolated(unsafe) let proto = self
      Task {
        _ = try? await gate.enter()
        let response = HTTPURLResponse(
          url: url, statusCode: 409, httpVersion: "HTTP/1.1",
          headerFields: ["Content-Type": "application/json"])!
        proto.client?.urlProtocol(proto, didReceive: response, cacheStoragePolicy: .notAllowed)
        proto.client?.urlProtocol(proto, didLoad: Data(#"{"code":409}"#.utf8))
        proto.client?.urlProtocolDidFinishLoading(proto)
      }
      return
    }

    if url.path.contains("api/markers/1038"), let gate = config?.detailGate {
      nonisolated(unsafe) let proto = self
      Task {
        do {
          let data = try await gate.enter()
          let response = HTTPURLResponse(
            url: url, statusCode: 200, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"])!
          proto.client?.urlProtocol(proto, didReceive: response, cacheStoragePolicy: .notAllowed)
          proto.client?.urlProtocol(proto, didLoad: data)
          proto.client?.urlProtocolDidFinishLoading(proto)
        } catch {
          proto.client?.urlProtocol(proto, didFailWithError: error)
        }
      }
      return
    }

    if url.path.hasSuffix("/image-uploads"), let payload = config?.uploadInitData {
      config?.onUploadInitSuccess?()
      let response = HTTPURLResponse(
        url: url, statusCode: 200, httpVersion: "HTTP/1.1",
        headerFields: ["Content-Type": "application/json"])!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: payload)
      client?.urlProtocolDidFinishLoading(self)
      return
    }

    if url.path.contains("api/markers/1038"), let payload = config?.detailData {
      if request.httpMethod == "PATCH" {
        config?.onPatchAttempt?()
        config?.onPatchSuccess?()
      }
      let response = HTTPURLResponse(
        url: url, statusCode: 200, httpVersion: "HTTP/1.1",
        headerFields: ["Content-Type": "application/json"])!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: payload)
      client?.urlProtocolDidFinishLoading(self)
      return
    }

    if url.path.contains("uploads/"), let gate = config?.photoGate {
      nonisolated(unsafe) let proto = self
      Task {
        do {
          let data = try await gate.enter()
          let response = HTTPURLResponse(
            url: url, statusCode: 200, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "image/jpeg"])!
          proto.client?.urlProtocol(proto, didReceive: response, cacheStoragePolicy: .notAllowed)
          proto.client?.urlProtocol(proto, didLoad: data)
          proto.client?.urlProtocolDidFinishLoading(proto)
        } catch {
          proto.client?.urlProtocol(proto, didFailWithError: error)
        }
      }
      return
    }

    if mode == .validMeAFavoritesOffline && url.path.hasSuffix("api/markers/me/favorites/details") {
      client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
      return
    }

    if url.path.hasSuffix("api/markers/me/favorites/details"), let payload = config?.favoritesData {
      let response = HTTPURLResponse(
        url: url, statusCode: 200, httpVersion: "HTTP/1.1",
        headerFields: ["Content-Type": "application/json"])!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: payload)
      client?.urlProtocolDidFinishLoading(self)
      return
    }

    if url.path.hasSuffix("api/login") {
      var headers = ["Content-Type": "application/json"]
      if mode == .loginBNonHttpOnlyAndMeReturnsA {
        headers["Set-Cookie"] = "theme=dark; Path=/; Max-Age=3600"
      }
      let response = HTTPURLResponse(
        url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(
        self, didLoad: Data(#"{"code":0,"data":{"publicId":"owner-B","username":"userB"}}"#.utf8))
      client?.urlProtocolDidFinishLoading(self)
      return
    }

    if url.path.hasSuffix("api/me") {
      if mode == .loginBNonHttpOnlyAndMeReturnsA || cookieHeader.contains("LYCORIS_SESSION=tok-A") {
        config?.onMeSuccess?()
        let response = HTTPURLResponse(
          url: url, statusCode: 200, httpVersion: "HTTP/1.1",
          headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(
          self, didLoad: Data(#"{"code":0,"data":{"publicId":"owner-A","username":"userA"}}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
      } else {
        let response = HTTPURLResponse(
          url: url, statusCode: 401, httpVersion: "HTTP/1.1",
          headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"code":401}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
      }
      return
    }

    let response = HTTPURLResponse(
      url: url, statusCode: 200, httpVersion: "HTTP/1.1",
      headerFields: ["Content-Type": "application/json"])!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data("[]".utf8))
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {}
}

private final class StalledAuthAndPathRevocationProtocol: URLProtocol, @unchecked Sendable {
  private struct Hook: Sendable {
    let stalledBodyGate: SignalGate
    let onMeRequest: @Sendable (String?) -> Void
  }
  private static let hooks = Mutex<[String: Hook]>([:])

  static func configure(
    host: String, stalledBodyGate: SignalGate,
    onMeRequest: @escaping @Sendable (String?) -> Void
  ) {
    hooks.withLock { $0[host] = Hook(stalledBodyGate: stalledBodyGate, onMeRequest: onMeRequest) }
  }

  static func clear(host: String) {
    hooks.withLock { _ = $0.removeValue(forKey: host) }
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let url = request.url!
    let host = url.host ?? ""
    let hook = Self.hooks.withLock { $0[host] }

    if url.path.hasSuffix("api/login"), let hook {
      let headers = [
        "Content-Type": "application/json",
        "Set-Cookie":
          "\(SessionCookieVault.defaultSessionCookieName)=forged-stalled; HttpOnly; Secure; Path=/; Max-Age=86400",
      ]
      let response = HTTPURLResponse(
        url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      nonisolated(unsafe) let proto = self
      Task {
        await hook.stalledBodyGate.enterAndWait()
        proto.client?.urlProtocol(proto, didLoad: Data(#"{"code":4001,"data":null}"#.utf8))
        proto.client?.urlProtocolDidFinishLoading(proto)
      }
      return
    }

    if url.path.hasSuffix("api/me") {
      hook?.onMeRequest(request.value(forHTTPHeaderField: "Cookie"))
      let headers = [
        "Content-Type": "application/json",
        "Set-Cookie": "prefs=dark; Path=/; Max-Age=3600",
      ]
      let response = HTTPURLResponse(
        url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(
        self, didLoad: Data(#"{"code":0,"data":{"publicId":"owner-A","username":"owner"}}"#.utf8))
      client?.urlProtocolDidFinishLoading(self)
      return
    }

    if url.path.hasSuffix("api/revoke-subpath") {
      let headers = [
        "Content-Type": "application/json",
        "Set-Cookie":
          "\(SessionCookieVault.defaultSessionCookieName)=; HttpOnly; Secure; Path=/api/login; Max-Age=0",
      ]
      let response = HTTPURLResponse(
        url: url, statusCode: 401, httpVersion: "HTTP/1.1", headerFields: headers)!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: Data(#"{"code":401}"#.utf8))
      client?.urlProtocolDidFinishLoading(self)
      return
    }

    let headers = [
      "Content-Type": "application/json",
      "Set-Cookie":
        "\(SessionCookieVault.defaultSessionCookieName)=; HttpOnly; Secure; Path=/; Max-Age=0",
    ]
    let response = HTTPURLResponse(
      url: url, statusCode: 401, httpVersion: "HTTP/1.1", headerFields: headers)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(#"{"code":401}"#.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {}
}

private struct StubMarkerService: MarkerServing {
  let baseURL: URL?
  let outcome: Result<Marker, any Error>

  func markers(_ query: MarkerQuery, language: String) async throws -> [Marker] { [] }

  func detail(id: Int64, language: String) async throws -> Marker {
    try outcome.get()
  }
}

private actor OriginDeferredMarkers: MarkerServing {
  nonisolated let baseURL: URL?
  private var requests: [Int] = []
  private(set) var queries: [MarkerQuery] = []
  private var pending: [Int: CheckedContinuation<[Marker], any Error>] = [:]

  init(baseURL: URL) { self.baseURL = baseURL }

  func markers(_ query: MarkerQuery, language: String) async throws -> [Marker] {
    queries.append(query)
    return try await enqueue()
  }
  func detail(id: Int64, language: String) async throws -> Marker {
    try await enqueue()[0]
  }
  private func enqueue() async throws -> [Marker] {
    let index = requests.count
    requests.append(index)
    return try await withCheckedThrowingContinuation { pending[index] = $0 }
  }
  func finish(_ index: Int, _ result: Result<[Marker], any Error>) {
    pending.removeValue(forKey: index)?.resume(with: result)
  }
  func count() -> Int { requests.count }
}

/// Deterministic two-way handshake gate that never drops results or hangs regardless of scheduling order.
private actor DeferredFetchGate {
  private var entered = false
  private var enteredWaiter: CheckedContinuation<Void, Never>?
  private var fetchWaiter: CheckedContinuation<Data, any Error>?
  private var bufferedResult: Result<Data, any Error>?

  func enter() async throws -> Data {
    entered = true
    enteredWaiter?.resume()
    enteredWaiter = nil
    if let buffered = bufferedResult {
      bufferedResult = nil
      return try buffered.get()
    }
    return try await withCheckedThrowingContinuation { continuation in
      fetchWaiter = continuation
    }
  }

  func waitUntilEntered() async {
    if entered { return }
    await withCheckedContinuation { continuation in
      enteredWaiter = continuation
    }
  }

  func resume(with result: Result<Data, any Error>) {
    if let waiter = fetchWaiter {
      fetchWaiter = nil
      waiter.resume(with: result)
    } else {
      bufferedResult = result
    }
  }
}

private actor SignalGate {
  private var entered = false
  private var released = false
  private var enteredWaiter: CheckedContinuation<Void, Never>?
  private var releaseWaiter: CheckedContinuation<Void, Never>?

  func enterAndWait() async {
    entered = true
    enteredWaiter?.resume()
    enteredWaiter = nil
    if released { return }
    await withCheckedContinuation { releaseWaiter = $0 }
  }

  func waitUntilEntered() async {
    if entered { return }
    await withCheckedContinuation { enteredWaiter = $0 }
  }

  func release() {
    released = true
    releaseWaiter?.resume()
    releaseWaiter = nil
  }
}

private actor StubLinkAccountService: AccountServing {
  nonisolated let baseURL: URL?
  nonisolated let tracksPersistentSession: Bool
  nonisolated let offlinePrivateAllowed: Bool
  private nonisolated let ownerBox = Mutex<String?>(nil)
  var identity: String?
  var privateMarkers: [Int64: Marker]
  var favoriteList: [Marker]
  var failMeOffline: Bool
  var failMeError: (any Error)?
  var failFavorites401 = false
  var failFavoritesOffline = false
  var loginSucceedsButMeTimesOut = false
  let markerGate: DeferredFetchGate?
  var favoritesGate: DeferredFetchGate?
  var favoriteMutationGate: DeferredFetchGate?

  init(
    baseURL: URL?,
    identity: String? = "owner-1",
    privateMarkers: [Int64: Marker] = [:],
    favoriteList: [Marker] = [],
    failMeOffline: Bool = false,
    failMeError: (any Error)? = nil,
    markerGate: DeferredFetchGate? = nil,
    tracksPersistentSession: Bool = false,
    offlinePrivateAllowed: Bool = true
  ) {
    self.baseURL = baseURL
    self.identity = identity
    self.privateMarkers = privateMarkers
    self.favoriteList = favoriteList
    self.failMeOffline = failMeOffline
    self.failMeError = failMeError
    self.markerGate = markerGate
    self.tracksPersistentSession = tracksPersistentSession
    self.offlinePrivateAllowed = offlinePrivateAllowed
  }

  func setFailMeOffline(_ value: Bool) { failMeOffline = value }
  func setIdentity(_ value: String?) { identity = value }
  func setFavoriteList(_ value: [Marker]) { favoriteList = value }
  func setFailFavorites401(_ value: Bool) { failFavorites401 = value }
  func setFailFavoritesOffline(_ value: Bool) { failFavoritesOffline = value }
  func setLoginSucceedsButMeTimesOut(_ value: Bool) { loginSucceedsButMeTimesOut = value }
  func setFavoritesGate(_ gate: DeferredFetchGate?) { favoritesGate = gate }
  func setFavoriteMutationGate(_ gate: DeferredFetchGate?) { favoriteMutationGate = gate }

  nonisolated func clearSession() { ownerBox.withLock { $0 = nil } }
  nonisolated func recordSessionOwner(_ publicId: String) { ownerBox.withLock { $0 = publicId } }
  nonisolated func persistedSessionOwner() -> String? { ownerBox.withLock { $0 } }
  nonisolated func canServeOfflinePrivateData(for owner: String) -> Bool {
    guard offlinePrivateAllowed else { return false }
    guard tracksPersistentSession else { return true }
    return persistedSessionOwner() == owner
  }

  func send(_ request: AccountRequest) async throws -> Data {
    if request.method == "POST", request.path == "api/login" {
      if loginSucceedsButMeTimesOut {
        identity = "owner-1"
        failMeError = URLError(.timedOut)
      }
      return Data(#"{"code":0,"data":{"publicId":"owner-1","username":"owner"}}"#.utf8)
    }
    if request.method == "POST", request.path == "api/logout" {
      identity = nil
      clearSession()
      return Data()
    }
    if request.path.hasSuffix("/favorite") {
      if let favoriteMutationGate {
        return try await favoriteMutationGate.enter()
      }
      return Data()
    }
    if request.path == "api/me" {
      if let failMeError { throw failMeError }
      if failMeOffline { throw URLError(.notConnectedToInternet) }
      guard let identity else { throw AccountFailure(status: 401) }
      return Data("{\"code\":0,\"data\":{\"publicId\":\"\(identity)\",\"username\":\"owner\"}}".utf8)
    }
    if request.path == "api/markers/me/favorites/details" {
      if failFavorites401 { throw AccountFailure(status: 401) }
      if failFavoritesOffline { throw URLError(.notConnectedToInternet) }
      if let favoritesGate {
        return try await favoritesGate.enter()
      }
      return try JSONEncoder().encode(favoriteList)
    }
    if request.path == "api/markers/me/created" || request.path == "api/markers/me/submissions" {
      return Data("[]".utf8)
    }
    if request.path.hasPrefix("api/markers/"),
      let id = Int64(request.path.replacingOccurrences(of: "api/markers/", with: ""))
    {
      if let markerGate {
        return try await markerGate.enter()
      }
      if let marker = privateMarkers[id] {
        return try JSONEncoder().encode(marker)
      }
      throw AccountFailure(status: 404)
    }
    throw AccountFailure(status: 404)
  }
}
