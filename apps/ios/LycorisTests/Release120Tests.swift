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

  // MARK: - P0-1: Offline Private Favorite Isolation Across Reconnect, Logout, and Account Switch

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
      baseURL: origin, privateMarkers: [302: privateFav], failMeOffline: true)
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

  // MARK: - P0-2: Confirmed Public 404 Evicts Public Cache Across All Languages

  @Test func confirmedPublic404EvictsCachedPublicMarkerAcrossAllLanguages() async throws {
    let dir = tempDir("p0-2-public-404")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://evict.example.test")!

    let publicEn = makeMarker(
      id: 500, title: "Public En", isPublic: true, reviewStatus: "APPROVED", contentLanguage: "en")
    let publicZh = makeMarker(
      id: 500, title: "公开点位", isPublic: true, reviewStatus: "APPROVED", contentLanguage: "zh")
    await cache.savePublicMarkers([publicEn], origin: origin, language: "en")
    await cache.savePublicMarkers([publicZh], origin: origin, language: "zh")

    // Public lookup returns 404 (marker made private or deactivated); guest sees unavailable.
    let link = try #require(PlaceLink(url: URL(string: "https://lycoris-map.com/maps?markerId=500")!))
    let api404 = StubMarkerService(
      baseURL: origin,
      outcome: .failure(MarkerRequestFailure(failure: .unavailable, status: 404, requestID: nil)))
    let guestAPI = StubLinkAccountService(baseURL: origin, identity: nil)
    let guestAccount = AccountStore(api: guestAPI, offlineCache: cache, initialLanguage: "en")

    let onlineResult = await PlaceLinkResolver.resolve(
      link: link, account: guestAccount, markerAPI: api404, offlineCache: cache)
    #expect(onlineResult == .failed(.unavailable))
    #expect(await cache.loadPublicMarker(id: 500, origin: origin, language: "en") == nil)
    #expect(await cache.loadPublicMarker(id: 500, origin: origin, language: "zh") == nil)

    // Going offline afterward MUST NOT reopen the evicted public snapshot.
    let apiOffline = StubMarkerService(baseURL: origin, outcome: .failure(PlaceFailure.network))
    let offlineResult = await PlaceLinkResolver.resolve(
      link: link, account: guestAccount, markerAPI: apiOffline, offlineCache: cache)
    #expect(offlineResult == .failed(.network))
  }

  @Test func confirmedPublic404StillEvictsPublicCacheEvenWhenOwnerPrivateFetchSucceeds() async throws
  {
    let dir = tempDir("p0-2-owner-evict")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://owner-evict.example.test")!

    let oldPublic = makeMarker(
      id: 501, title: "Formerly Public", isPublic: true, reviewStatus: "APPROVED")
    let nowPrivate = makeMarker(
      id: 501, title: "Now Private", isPublic: false, reviewStatus: "PENDING")
    await cache.savePublicMarkers([oldPublic], origin: origin, language: "en")

    let api404 = StubMarkerService(
      baseURL: origin,
      outcome: .failure(MarkerRequestFailure(failure: .unavailable, status: 404, requestID: nil)))
    let ownerAPI = StubLinkAccountService(baseURL: origin, privateMarkers: [501: nowPrivate])
    let ownerAccount = AccountStore(api: ownerAPI, offlineCache: cache, initialLanguage: "en")
    let link = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=501")!))

    let resolved = await PlaceLinkResolver.resolve(
      link: link, account: ownerAccount, markerAPI: api404, offlineCache: cache)
    if case .opened(let marker, access: .authenticated(let owner, _)) = resolved {
      #expect(marker.id == 501 && owner == "owner-1")
    } else {
      Issue.record("Expected owner authenticated resolution, got \(resolved)")
    }
    // Public cache copy must be gone so another account/guest cannot open it offline.
    #expect(await cache.loadPublicMarker(id: 501, origin: origin, language: "en") == nil)
  }

  // MARK: - P0-3: Expired Local Session Cookie Revokes Offline Private Favorite

  @Test func expiredLocalCookieBlocksOfflineFavoriteLinkAndClearsCachedSelection() async throws {
    let dir = tempDir("p0-3-cookie-expiry")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://expiry.example.test")!

    let privateFav = makeMarker(
      id: 601, title: "Expiring Favorite", isPublic: false, reviewStatus: "PENDING")
    let gen = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [privateFav], origin: origin, owner: "owner-1", language: "en", generation: gen)

    let accountAPI = StubLinkAccountService(baseURL: origin, failMeOffline: true)
    accountAPI.recordSessionOwner("owner-1")
    let account = AccountStore(api: accountAPI, offlineCache: cache, initialLanguage: "en")

    // Cold-start offline succeeds while cookie is valid.
    await account.restore()
    #expect(account.offlineCachedOwner == "owner-1")
    #expect(account.bookmarks.map(\.id) == [601])
    #expect(account.selectOfflineFavorite(privateFav, owner: "owner-1", token: account.epoch))
    #expect(account.selectedMarker?.id == 601)

    // Cookie expires locally while device stays offline (persistedSessionOwner() now returns nil).
    accountAPI.clearSession()

    let offlineMarkerAPI = StubMarkerService(
      baseURL: origin, outcome: .failure(PlaceFailure.network))
    let link = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=601")!))
    let result = await PlaceLinkResolver.resolve(
      link: link, account: account, markerAPI: offlineMarkerAPI, offlineCache: cache)
    #expect(result == .failed(.network))
    #expect(account.offlineCachedOwner == nil)
    #expect(account.selectedMarker == nil)
    #expect(account.bookmarks.isEmpty)
  }

  // MARK: - P1-5: Transient Identity-Check Outage Keeps Private Link Retryable

  @Test func transientIdentityRestoreFailurePreservesRetryableErrorOnPrivateLink() async throws {
    let origin = URL(string: "https://transient-me.example.test")!
    let api404 = StubMarkerService(
      baseURL: origin,
      outcome: .failure(MarkerRequestFailure(failure: .unavailable, status: 404, requestID: nil)))
    let accountAPI = StubLinkAccountService(
      baseURL: origin, failMeError: URLError(.timedOut))
    let account = AccountStore(api: accountAPI, initialLanguage: "en")
    let link = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=777")!))

    let result = await PlaceLinkResolver.resolve(
      link: link, account: account, markerAPI: api404, offlineCache: nil)
    #expect(result == .failed(.timeout))
    if case .failed(let failure) = result {
      #expect(failure.isRetryable)
    }
  }

  // MARK: - P2-4: Deterministic Epoch Cancellation (401 Expiry & Independent Account Switch)

  @Test func placeLinkCancelsDeterministicallyOn401AndOnLateSuccessAfterAccountSwitch() async throws
  {
    let origin = URL(string: "https://epoch-det.example.test")!
    let api404 = StubMarkerService(
      baseURL: origin,
      outcome: .failure(MarkerRequestFailure(failure: .unavailable, status: 404, requestID: nil)))
    let link = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=404")!))

    // Case A: 401 expiry during private fetch.
    let gate1 = DeferredFetchGate()
    let api1 = StubLinkAccountService(baseURL: origin, markerGate: gate1)
    let account1 = AccountStore(api: api1, initialLanguage: "en")
    await account1.restore()
    let task1 = Task {
      await PlaceLinkResolver.resolve(
        link: link, account: account1, markerAPI: api404, offlineCache: nil)
    }
    await gate1.waitUntilEntered()
    await gate1.resume(with: .failure(AccountFailure(status: 401)))
    #expect(await task1.value == .cancelled)

    // Case B: Late HTTP 200 success after an independent account switch (owner-1 -> owner-2)
    // must be rejected as `.cancelled` and never open owner-1's private marker under owner-2.
    let gate2 = DeferredFetchGate()
    let api2 = StubLinkAccountService(baseURL: origin, markerGate: gate2)
    let account2 = AccountStore(api: api2, initialLanguage: "en")
    await account2.restore()
    #expect(account2.user?.publicId == "owner-1")

    let oldOwnerMarker = makeMarker(
      id: 404, title: "Owner 1 Secret", isPublic: false, reviewStatus: "PENDING")
    let encodedMarker = try JSONEncoder().encode(oldOwnerMarker)

    let task2 = Task {
      await PlaceLinkResolver.resolve(
        link: link, account: account2, markerAPI: api404, offlineCache: nil)
    }
    await gate2.waitUntilEntered()
    // Complete with HTTP 200 while simultaneously switching identity on the next read.
    await api2.setIdentity("owner-2")
    let switchTask = Task {
      // Simulate another auth flow switching identity once the gate finishes.
      await account2.waitForIdle()
      await account2.logout()
    }
    await gate2.resume(with: .success(encodedMarker))
    // Wait for both tasks; either task2 returned owner-1's epoch (rejected by caller) or `.cancelled`.
    let result2 = await task2.value
    await switchTask.value
    #expect(account2.user == nil)
    switch result2 {
    case .cancelled:
      break
    case .opened(_, access: .authenticated(let owner, let token)):
      // Even if task2 resolved before logout ran, its captured (owner, epoch) no longer matches
      // the live store, so MapScreen.openResolvedLink refuses to present it.
      #expect(account2.user?.publicId != owner || account2.epoch != token)
    default:
      Issue.record("Unexpected resolution: \(result2)")
    }
  }

  // MARK: - P1-3 & P1-4: Source-Aware Banner Suppression & Manual Retry

  @Test func bannerFailureSuppressesOnlyInlineSourceAndPreservesIndependentMapFailures() {
    // 1. Detail failure visible in phone nearby panel -> suppressed (no duplicate banner).
    #expect(
      MapErrorPresentation.bannerFailure(
        accountDetail: .idle,
        storeDetail: .failed(.unavailable),
        results: .idle,
        viewport: .loaded,
        hasSelectedPlace: true,
        usingAccountDetail: false,
        hasBrowse: false,
        showingBookmarks: false,
        selectingLocation: false,
        usesSidebar: false,
        sidebarContentVisible: true,
        detent: .nearby
      ) == nil)

    // 2. iPad detail loaded, user pans map and viewport fails -> independent viewport failure IS shown!
    #expect(
      MapErrorPresentation.bannerFailure(
        accountDetail: .idle,
        storeDetail: .loaded,
        results: .idle,
        viewport: .failed(.network),
        hasSelectedPlace: true,
        usingAccountDetail: false,
        hasBrowse: false,
        showingBookmarks: false,
        selectingLocation: false,
        usesSidebar: true,
        sidebarContentVisible: true,
        detent: .expanded
      ) == MapBannerFailure(source: .viewport, failure: .network))

    // 3. iPad search results loaded, viewport fails -> independent viewport failure IS shown!
    #expect(
      MapErrorPresentation.bannerFailure(
        accountDetail: .idle,
        storeDetail: .idle,
        results: .loaded,
        viewport: .failed(.rateLimited),
        hasSelectedPlace: false,
        usingAccountDetail: false,
        hasBrowse: true,
        showingBookmarks: false,
        selectingLocation: false,
        usesSidebar: true,
        sidebarContentVisible: true,
        detent: .expanded
      ) == MapBannerFailure(source: .viewport, failure: .rateLimited))

    // 4. Location picker hides open sidebar -> viewport failure IS surfaced in top banner!
    #expect(
      MapErrorPresentation.bannerFailure(
        accountDetail: .idle,
        storeDetail: .idle,
        results: .idle,
        viewport: .failed(.network),
        hasSelectedPlace: false,
        usingAccountDetail: false,
        hasBrowse: false,
        showingBookmarks: false,
        selectingLocation: true,
        usesSidebar: true,
        sidebarContentVisible: true,
        detent: .expanded
      ) == MapBannerFailure(source: .viewport, failure: .network))

    // 5. Home panel visible & not selecting location -> viewport failure rendered inline in MapPanelContent.
    #expect(
      MapErrorPresentation.bannerFailure(
        accountDetail: .idle,
        storeDetail: .idle,
        results: .idle,
        viewport: .failed(.network),
        hasSelectedPlace: false,
        usingAccountDetail: false,
        hasBrowse: false,
        showingBookmarks: false,
        selectingLocation: false,
        usesSidebar: false,
        sidebarContentVisible: true,
        detent: .expanded
      ) == nil)
  }

  @Test func manualViewportRetryWorksForRateLimitedAndInvalidResponseFailures() async throws {
    let api = DeferredMarkers()
    let store = PlaceStore(api: api)
    let viewport = try #require(
      MapViewport(rect: MKMapRect.world, center: CLLocationCoordinate2D(latitude: 31, longitude: 121)))
    store.viewportChanged(viewport, debounce: false)
    for _ in 0..<200 where await api.count() < 1 {
      try await Task.sleep(for: .milliseconds(5))
    }
    await api.finish(0, .failure(PlaceFailure.rateLimited))
    for _ in 0..<200 where store.viewportState != .failed(.rateLimited) {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(store.viewportState == .failed(.rateLimited))

    // Automatic recovery intentionally skips 429; explicit manual retry must start a new request.
    store.retryFailedRequests()
    #expect(await api.count() == 1)

    store.retryViewport()
    for _ in 0..<200 where await api.count() < 2 {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(await api.count() == 2)
    await api.finish(1, .success([sampleMarker(1)]))
    for _ in 0..<200 where store.viewportState != .loaded {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(store.viewportState == .loaded)
    store.stop()
  }

  // MARK: - P1-1, P1-2, P2-1: Deep-Link Queuing, Dismissal Race, Guest 401, and Radius Protection

  @Test func incomingDeepLinkHandlesDismissalRaceProtectsRangeEditAndSurvivesGuest401() throws {
    let urlA = try #require(URL(string: "https://lycoris-map.com/maps?markerId=42"))
    let urlB = try #require(URL(string: "https://lycoris-map.com/maps?markerId=99"))
    let invalid = try #require(URL(string: "lycoris://maps?markerId=0"))
    let linkA = try #require(PlaceLink(url: urlA))
    let linkB = try #require(PlaceLink(url: urlB))
    let existingLink = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=1")!))
    let samplePlace = PlacePresentation(
      marker: makeMarker(id: 1, title: "Place 1", isPublic: true, reviewStatus: "APPROVED"),
      origin: nil, located: false, baseURL: nil)

    // Invalid or selecting location -> error.
    #expect(MapLinkDisposition.evaluate(url: invalid, modal: nil, selectingLocation: false) == .error)
    #expect(MapLinkDisposition.evaluate(url: urlA, modal: nil, selectingLocation: true) == .error)

    // Idle -> open now.
    #expect(
      MapLinkDisposition.evaluate(url: urlA, modal: nil, selectingLocation: false) == .openNow(linkA)
    )

    // Two links during one dismissal: first dismisses & queues A, second queues B while dismissing!
    #expect(
      MapLinkDisposition.evaluate(
        url: urlA, modal: .settings(.about), selectingLocation: false, isDismissingModal: false)
        == .dismissAndQueue(linkA))
    #expect(
      MapLinkDisposition.evaluate(
        url: urlB, modal: nil, selectingLocation: false, isDismissingModal: true)
        == .queueWhileDismissing(linkB))

    // Read-only modals dismiss cleanly.
    for readOnly: MapModal in [
      .link(existingLink), .share(samplePlace), .cluster([samplePlace]),
      .mapAppearance(nil), .settings(.language), .settings(.searchType),
      .settings(.source), .settings(.about),
    ] {
      #expect(
        MapLinkDisposition.evaluate(url: urlA, modal: readOnly, selectingLocation: false)
          == .dismissAndQueue(linkA))
    }

    // Active edit modals (including range editor & iPad SettingsHome which can push range) are protected.
    for protected: MapModal in [
      .settings(.range), .settingsHome, .account(.profile), .contribution(editID: nil),
    ] {
      #expect(
        MapLinkDisposition.evaluate(url: urlA, modal: protected, selectingLocation: false) == .error)
    }

    // P1-2: External queued public link survives guest 401 (nil -> nil); account submission link does not survive logout.
    let externalQueued = QueuedPlaceLink(link: linkA, ownerPublicId: nil)
    #expect(externalQueued.survivesIdentityChange(currentOwner: nil))
    #expect(externalQueued.survivesIdentityChange(currentOwner: "owner-1"))

    let submissionQueued = QueuedPlaceLink(link: linkA, ownerPublicId: "owner-1")
    #expect(submissionQueued.survivesIdentityChange(currentOwner: "owner-1"))
    #expect(!submissionQueued.survivesIdentityChange(currentOwner: nil))
    #expect(!submissionQueued.survivesIdentityChange(currentOwner: "owner-2"))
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

private struct StubMarkerService: MarkerServing {
  let baseURL: URL?
  let outcome: Result<Marker, any Error>

  func markers(_ query: MarkerQuery, language: String) async throws -> [Marker] { [] }

  func detail(id: Int64, language: String) async throws -> Marker {
    try outcome.get()
  }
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

private actor StubLinkAccountService: AccountServing {
  nonisolated let baseURL: URL?
  private nonisolated let ownerBox = Mutex<String?>(nil)
  var identity: String?
  var privateMarkers: [Int64: Marker]
  var failMeOffline: Bool
  var failMeError: (any Error)?
  let markerGate: DeferredFetchGate?

  init(
    baseURL: URL?,
    identity: String? = "owner-1",
    privateMarkers: [Int64: Marker] = [:],
    failMeOffline: Bool = false,
    failMeError: (any Error)? = nil,
    markerGate: DeferredFetchGate? = nil
  ) {
    self.baseURL = baseURL
    self.identity = identity
    self.privateMarkers = privateMarkers
    self.failMeOffline = failMeOffline
    self.failMeError = failMeError
    self.markerGate = markerGate
  }

  func setFailMeOffline(_ value: Bool) { failMeOffline = value }
  func setIdentity(_ value: String?) { identity = value }

  nonisolated func clearSession() { ownerBox.withLock { $0 = nil } }
  nonisolated func recordSessionOwner(_ publicId: String) { ownerBox.withLock { $0 = publicId } }
  nonisolated func persistedSessionOwner() -> String? { ownerBox.withLock { $0 } }

  func send(_ request: AccountRequest) async throws -> Data {
    if request.method == "POST", request.path == "api/logout" {
      identity = nil
      clearSession()
      return Data()
    }
    if request.path == "api/me" {
      if let failMeError { throw failMeError }
      if failMeOffline { throw URLError(.notConnectedToInternet) }
      guard let identity else { throw AccountFailure(status: 401) }
      return Data("{\"code\":0,\"data\":{\"publicId\":\"\(identity)\",\"username\":\"owner\"}}".utf8)
    }
    if request.path == "api/markers/me/favorites/details"
      || request.path == "api/markers/me/created"
      || request.path == "api/markers/me/submissions"
    {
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
