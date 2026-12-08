import Foundation
import Synchronization
import Testing

@testable import Lycoris

@MainActor
struct Release120Tests {
  // MARK: - PlaceFailure Retryability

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

  // MARK: - PlaceLinkResolver (Online, 404 -> Private, Offline Cache, Epoch Cancellation)

  @Test func placeLinkResolvesPublicOnlineAndSeedsOfflineCache() async throws {
    let dir = tempDir("link-public")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://link.example.test")!
    let marker = makeMarker(id: 101, title: "Public Station", isPublic: true, reviewStatus: "APPROVED")
    let markerAPI = StubMarkerService(baseURL: origin, outcome: .success(marker))
    let account = AccountStore(api: StubLinkAccountService(baseURL: origin), initialLanguage: "en")
    let link = try #require(PlaceLink(url: URL(string: "https://lycoris-map.com/maps?markerId=101")!))

    let result = await PlaceLinkResolver.resolve(
      link: link, account: account, markerAPI: markerAPI, offlineCache: cache)
    #expect(result == .opened(marker, authenticated: false))
    #expect(await cache.loadPublicMarker(id: 101, origin: origin, language: "en")?.id == 101)
  }

  @Test func placeLinkPublic404FallsBackToPrivateAndReturnsNonRetryableUnavailableOnPrivate404()
    async throws
  {
    let origin = URL(string: "https://link-private.example.test")!
    let privateMarker = makeMarker(
      id: 202, title: "Private Draft", isPublic: false, reviewStatus: "PENDING")
    let markerAPI = StubMarkerService(
      baseURL: origin,
      outcome: .failure(MarkerRequestFailure(failure: .unavailable, status: 404, requestID: "req-1")))
    let accountAPI = StubLinkAccountService(baseURL: origin, privateMarkers: [202: privateMarker])
    let account = AccountStore(api: accountAPI, initialLanguage: "en")
    let linkFound = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=202")!))

    let opened = await PlaceLinkResolver.resolve(
      link: linkFound, account: account, markerAPI: markerAPI, offlineCache: nil)
    #expect(opened == .opened(privateMarker, authenticated: true))

    let linkMissing = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=999999")!))
    let missing = await PlaceLinkResolver.resolve(
      link: linkMissing, account: account, markerAPI: markerAPI, offlineCache: nil)
    #expect(missing == .failed(.unavailable))
    if case .failed(let failure) = missing {
      #expect(!failure.isRetryable)
    }
  }

  @Test func placeLinkOfflineFallsBackToPublicCacheAndAccountFavoritesCache() async throws {
    let dir = tempDir("link-offline")
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://link-offline.example.test")!

    let cachedPublic = makeMarker(
      id: 301, title: "Cached Public", isPublic: true, reviewStatus: "APPROVED")
    let cachedPrivate = makeMarker(
      id: 302, title: "Cached Favorite", isPublic: false, reviewStatus: "PENDING")
    await cache.savePublicMarkers([cachedPublic], origin: origin, language: "en")
    let gen = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [cachedPrivate], origin: origin, owner: "owner-1", language: "en", generation: gen)

    let offlineMarkerAPI = StubMarkerService(
      baseURL: origin, outcome: .failure(PlaceFailure.network))
    let accountAPI = StubLinkAccountService(baseURL: origin, failMeOffline: true)
    accountAPI.recordSessionOwner("owner-1")
    let account = AccountStore(api: accountAPI, offlineCache: cache, initialLanguage: "en")

    let publicLink = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=301")!))
    let publicResult = await PlaceLinkResolver.resolve(
      link: publicLink, account: account, markerAPI: offlineMarkerAPI, offlineCache: cache)
    #expect(publicResult == .opened(cachedPublic, authenticated: false))

    let favLink = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=302")!))
    let favResult = await PlaceLinkResolver.resolve(
      link: favLink, account: account, markerAPI: offlineMarkerAPI, offlineCache: cache)
    #expect(favResult == .opened(cachedPrivate, authenticated: false))

    // Uncached marker offline preserves accurate `.network` failure (not generic `.requestFailed`).
    let uncachedLink = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=303")!))
    let uncachedResult = await PlaceLinkResolver.resolve(
      link: uncachedLink, account: account, markerAPI: offlineMarkerAPI, offlineCache: cache)
    #expect(uncachedResult == .failed(.network))
  }

  @Test func placeLinkCancelsCleanlyWhenAccountChangesMidPrivateFetch() async throws {
    let origin = URL(string: "https://link-epoch.example.test")!
    let markerAPI = StubMarkerService(
      baseURL: origin,
      outcome: .failure(MarkerRequestFailure(failure: .unavailable, status: 404, requestID: nil)))
    let accountAPI = StubLinkAccountService(baseURL: origin, deferMarkerFetch: true)
    let account = AccountStore(api: accountAPI, initialLanguage: "en")
    await account.restore()
    #expect(account.user?.publicId == "owner-1")

    let link = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=404")!))
    let task = Task {
      await PlaceLinkResolver.resolve(
        link: link, account: account, markerAPI: markerAPI, offlineCache: nil)
    }

    for _ in 0..<200 where await !accountAPI.isWaitingOnMarkerFetch() {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(await accountAPI.isWaitingOnMarkerFetch())

    // Simulate a 401 session expiry / epoch change while the private marker read is in flight.
    await accountAPI.finishDeferredMarkerFetch(with: .failure(AccountFailure(status: 401)))
    let result = await task.value
    #expect(result == .cancelled)
  }

  // MARK: - Duplicate Top Error Banner Suppression

  @Test func bannerFailureSuppressesInlineErrorsAndShowsWhenPanelHidden() {
    // 1. Detail failure visible in phone nearby panel -> no duplicate top banner.
    #expect(
      MapErrorPresentation.bannerFailure(
        accountDetail: .idle,
        storeDetail: .failed(.unavailable),
        results: .idle,
        viewport: .loaded,
        hasSelectedPlace: true,
        hasBrowse: false,
        showingBookmarks: false,
        usesSidebar: false,
        sidebarContentVisible: true,
        detent: .nearby
      ) == nil)

    // 2. Results failure visible in phone panel -> no duplicate top banner.
    #expect(
      MapErrorPresentation.bannerFailure(
        accountDetail: .idle,
        storeDetail: .idle,
        results: .failed(.network),
        viewport: .loaded,
        hasSelectedPlace: false,
        hasBrowse: true,
        showingBookmarks: false,
        usesSidebar: false,
        sidebarContentVisible: true,
        detent: .nearby
      ) == nil)

    // 3. Viewport failure when phone panel is collapsed -> shown in top banner!
    #expect(
      MapErrorPresentation.bannerFailure(
        accountDetail: .idle,
        storeDetail: .idle,
        results: .idle,
        viewport: .failed(.network),
        hasSelectedPlace: false,
        hasBrowse: false,
        showingBookmarks: false,
        usesSidebar: false,
        sidebarContentVisible: true,
        detent: .collapsed
      ) == .network)

    // 4. Viewport failure when phone panel is expanded -> already shown inline in MapPanelContent.
    #expect(
      MapErrorPresentation.bannerFailure(
        accountDetail: .idle,
        storeDetail: .idle,
        results: .idle,
        viewport: .failed(.network),
        hasSelectedPlace: false,
        hasBrowse: false,
        showingBookmarks: false,
        usesSidebar: false,
        sidebarContentVisible: true,
        detent: .expanded
      ) == nil)

    // 5. iPad sidebar closed -> surfaces viewport failure in top banner.
    #expect(
      MapErrorPresentation.bannerFailure(
        accountDetail: .idle,
        storeDetail: .idle,
        results: .idle,
        viewport: .failed(.timeout),
        hasSelectedPlace: false,
        hasBrowse: false,
        showingBookmarks: false,
        usesSidebar: true,
        sidebarContentVisible: false,
        detent: .collapsed
      ) == .timeout)

    // 6. iPad sidebar open on Bookmarks -> surfaces viewport failure because MapPanelContent is hidden.
    #expect(
      MapErrorPresentation.bannerFailure(
        accountDetail: .idle,
        storeDetail: .idle,
        results: .idle,
        viewport: .failed(.server),
        hasSelectedPlace: false,
        hasBrowse: false,
        showingBookmarks: true,
        usesSidebar: true,
        sidebarContentVisible: true,
        detent: .expanded
      ) == .server)
  }

  // MARK: - Incoming Deep Link Modal Disposition

  @Test func incomingDeepLinkQueuesOverReadOnlyModalsAndProtectsEdits() throws {
    let valid = try #require(URL(string: "https://lycoris-map.com/maps?markerId=42"))
    let invalid = try #require(URL(string: "lycoris://maps?markerId=0"))
    let expected = try #require(PlaceLink(url: valid))
    let existingLink = try #require(PlaceLink(url: URL(string: "lycoris://maps?markerId=1")!))
    let samplePlace = PlacePresentation(
      marker: makeMarker(id: 1, title: "Place 1", isPublic: true, reviewStatus: "APPROVED"),
      origin: nil, located: false, baseURL: nil)

    #expect(MapLinkDisposition.evaluate(url: invalid, modal: nil, selectingLocation: false) == .error)
    #expect(
      MapLinkDisposition.evaluate(url: valid, modal: nil, selectingLocation: false)
        == .openNow(expected))
    #expect(
      MapLinkDisposition.evaluate(url: valid, modal: nil, selectingLocation: true) == .error)

    for readOnlyModal: MapModal in [
      .link(existingLink), .share(samplePlace), .cluster([samplePlace]),
      .settings(.about), .settingsHome, .mapAppearance(nil),
    ] {
      #expect(
        MapLinkDisposition.evaluate(url: valid, modal: readOnlyModal, selectingLocation: false)
          == .dismissAndQueue(expected))
    }

    for protectedModal: MapModal in [.account(.profile), .contribution(editID: nil)] {
      #expect(
        MapLinkDisposition.evaluate(url: valid, modal: protectedModal, selectingLocation: false)
          == .error)
    }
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
    id: Int64, title: String, isPublic: Bool, reviewStatus: String
  ) -> Marker {
    Marker(
      id: id, version: 1, lat: 31.2397, lng: 121.4998, category: .toilet,
      title: title, description: nil, openTimeStart: "08:00", openTimeEnd: "22:00",
      markImage: nil, contentLanguage: "en", isPublic: isPublic, reviewStatus: reviewStatus)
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

private actor StubLinkAccountService: AccountServing {
  nonisolated let baseURL: URL?
  private nonisolated let ownerBox = Mutex<String?>(nil)
  var privateMarkers: [Int64: Marker]
  var failMeOffline: Bool
  var deferMarkerFetch: Bool
  private var markerContinuation: CheckedContinuation<Data, any Error>?

  init(
    baseURL: URL?,
    privateMarkers: [Int64: Marker] = [:],
    failMeOffline: Bool = false,
    deferMarkerFetch: Bool = false
  ) {
    self.baseURL = baseURL
    self.privateMarkers = privateMarkers
    self.failMeOffline = failMeOffline
    self.deferMarkerFetch = deferMarkerFetch
  }

  nonisolated func clearSession() { ownerBox.withLock { $0 = nil } }
  nonisolated func recordSessionOwner(_ publicId: String) { ownerBox.withLock { $0 = publicId } }
  nonisolated func persistedSessionOwner() -> String? { ownerBox.withLock { $0 } }

  func isWaitingOnMarkerFetch() -> Bool { markerContinuation != nil }

  func finishDeferredMarkerFetch(with result: Result<Data, any Error>) {
    markerContinuation?.resume(with: result)
    markerContinuation = nil
  }

  func send(_ request: AccountRequest) async throws -> Data {
    if request.path == "api/me" {
      if failMeOffline { throw URLError(.notConnectedToInternet) }
      return Data(#"{"code":0,"data":{"publicId":"owner-1","username":"owner"}}"#.utf8)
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
      if deferMarkerFetch {
        return try await withCheckedThrowingContinuation { markerContinuation = $0 }
      }
      if let marker = privateMarkers[id] {
        return try JSONEncoder().encode(marker)
      }
      throw AccountFailure(status: 404)
    }
    throw AccountFailure(status: 404)
  }
}
