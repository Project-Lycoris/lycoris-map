import Foundation
import MapKit
import Synchronization
import Testing

@testable import Lycoris

@MainActor
struct MobileOverhaulTests {
  // MARK: - 42933 Sign-In Lockout & Retry-After Body Fallback

  @Test func login42933SetsLockoutDeadlineAndClearsOnSuccess() async throws {
    let api = OverhaulAccountFixture()
    await api.setLoginLockout(seconds: 120)
    let store = AccountStore(api: api)
    let before = Date()
    let failed = await store.authenticate(
      username: "user", email: "", password: "wrong", register: false)
    #expect(!failed)
    #expect(store.loginLockedUntil.timeIntervalSince(before) >= 115)
    #expect(
      store.message == String(appLocalized: "Too many sign-in attempts. Try again later."))

    await api.clearLoginLockout()
    let succeeded = await store.authenticate(
      username: "user", email: "", password: "correct", register: false)
    #expect(succeeded)
    #expect(store.loginLockedUntil == .distantPast)
  }

  @Test func accountAPIParsesRetryAfterFromJsonBodyWhenHeaderMissing() async {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [OverhaulHTTPStub.self]
    let api = AccountAPI(
      baseURL: URL(string: "https://lock42933.example.test"),
      session: URLSession(configuration: config))
    do {
      _ = try await api.send(.json("api/login", fields: ["username": "u", "password": "p"]))
      Issue.record("Expected 42933 AccountFailure")
    } catch let failure as AccountFailure {
      #expect(failure.status == 429)
      #expect(failure.code == 42933)
      #expect(failure.retryAfterSeconds == 45)
    } catch {
      Issue.record("Unexpected error: \(error)")
    }
  }

  // MARK: - Submissions & Delete Owned Marker

  @Test func submissionsDecodeCompositeIDsAndLocalizeShortcutReasons() throws {
    let payload = Data(
      #"""
      [
        {"kind":"marker","id":7,"markerId":7,"markerTitle":"Park Toilet","status":"APPROVED","reviewNote":null,"createdAt":"2026-12-01T08:00:00Z","reviewedAt":"2026-12-02T08:00:00Z"},
        {"kind":"edit","id":7,"markerId":7,"markerTitle":"Park Toilet","status":"REJECTED","reviewNote":"Information is inaccurate · blurry photo","createdAt":"2026-12-03T08:00:00Z","reviewedAt":"2026-12-04T08:00:00Z"}
      ]
      """#.utf8)
    let decoded = try JSONDecoder().decode([Submission].self, from: payload)
    #expect(decoded.count == 2)
    #expect(decoded[0].id == "marker-7")
    #expect(decoded[1].id == "edit-7")
    let zhNote = SubmissionReason.localized(decoded[1].reviewNote!, language: .chinese)
    #expect(zhNote == "信息不准确 · blurry photo")
  }

  @Test func deleteMarkerPrunesLibraryNotifiesPlaceStoreAndClearsCaches() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "lycoris-delete-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let api = OverhaulAccountFixture()
    let store = AccountStore(api: api, offlineCache: cache)
    var deletedIDs: [Int64] = []
    store.onMarkerDeleted = { deletedIDs.append($0) }

    await store.restore()
    await store.loadLibrary()
    #expect(store.created.map(\.id) == [10])
    #expect(store.submissions.count == 1)
    #expect(store.submissionsSupported)

    let removed = await store.deleteMarker(10)
    #expect(removed)
    #expect(deletedIDs == [10])
    #expect(store.created.isEmpty)
    #expect(store.bookmarks.isEmpty)
    #expect(store.submissions.isEmpty)
  }

  // MARK: - Offline Read Cache & Private Isolation

  @Test func offlineCacheServesPublicViewportAndWipesPrivateFavoritesOnLogout() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "lycoris-offline-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let origin = URL(string: "https://cache.example.test")!

    let publicMarker = Marker(
      id: 42, version: 1, lat: 31.23, lng: 121.47, category: .toilet,
      title: "Cached Station", description: nil, openTimeStart: "08:00", openTimeEnd: "22:00",
      markImage: nil, contentLanguage: "en", isPublic: true, reviewStatus: "APPROVED")
    let privateMarker = Marker(
      id: 43, version: 1, lat: 31.23, lng: 121.47, category: .toilet,
      title: "Private Draft", description: nil, openTimeStart: nil, openTimeEnd: nil,
      markImage: nil, contentLanguage: "en", isPublic: false, reviewStatus: "PENDING")

    // Public cache strictly drops private/unapproved markers.
    await cache.savePublicMarkers([publicMarker, privateMarker], origin: origin, language: "en")
    let bounds = [MarkerBounds(south: 31.0, west: 121.0, north: 32.0, east: 122.0)]
    let loadedPublic = await cache.loadPublicMarkers(in: bounds, origin: origin, language: "en")
    #expect(loadedPublic.map(\.id) == [42])

    // Account favorites are isolated per owner and completely wiped on clearPrivateData().
    let gen = await cache.currentPrivateGeneration()
    await cache.saveFavorites(
      [privateMarker], origin: origin, owner: "user-a", language: "en", generation: gen)
    #expect(await cache.loadFavorites(origin: origin, owner: "user-a", language: "en")?.map(\.id) == [43])
    #expect(await cache.loadFavorites(origin: origin, owner: "user-b", language: "en") == nil)

    await cache.clearPrivateData()
    #expect(await cache.loadFavorites(origin: origin, owner: "user-a", language: "en") == nil)
    // Stale generation write after clearPrivateData must be rejected.
    await cache.saveFavorites(
      [privateMarker], origin: origin, owner: "user-a", language: "en", generation: gen)
    #expect(await cache.loadFavorites(origin: origin, owner: "user-a", language: "en") == nil)
    // Public cache remains intact after private wipe.
    #expect(await cache.loadPublicMarkers(in: bounds, origin: origin, language: "en").map(\.id) == [42])
  }

  // MARK: - CDN Image Routing & Cache Fallback

  @Test func imageRoutingUsesCDNVariantForApprovedPublicPhotosOnly() throws {
    let prod = URL(string: "https://api.lycoris-map.com")!
    let publicURL = try #require(
      PlacePresentation.imageURL("/uploads/markers/a.jpg", baseURL: prod, variant: .detail, isPublic: true))
    #expect(publicURL.absoluteString == "https://lycoris-map.com/uploads/markers/a.jpg?variant=detail")

    let privateURL = try #require(
      PlacePresentation.imageURL("/uploads/markers/a.jpg", baseURL: prod, variant: .detail, isPublic: false))
    #expect(privateURL.absoluteString == "https://api.lycoris-map.com/uploads/markers/a.jpg")

    let local = URL(string: "http://127.0.0.1:8080")!
    let localURL = try #require(
      PlacePresentation.imageURL("/uploads/markers/a.jpg", baseURL: local, variant: .thumb, isPublic: true))
    #expect(localURL.absoluteString == "http://127.0.0.1:8080/uploads/markers/a.jpg?variant=thumb")
  }

  @Test func imageCacheFallsBackToOriginalAndReusesDiskCache() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "lycoris-img-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [OverhaulHTTPStub.self]
    let cache = PlaceImageCache(directory: dir, session: URLSession(configuration: config))

    let variantURL = URL(string: "https://imgfail.example.test/uploads/markers/p.png?variant=detail")!
    let fallbackURL = URL(string: "https://imgok.example.test/uploads/markers/p.png")!
    let image = try await PlaceImageLoader.load(variantURL, fallbackURL: fallbackURL, cache: cache)
    #expect(image.size.width == 1 && image.size.height == 1)

    // A fresh cache pointing at the same directory should hit the disk cache even with a failing URL.
    let cache2 = PlaceImageCache(directory: dir, session: URLSession(configuration: config))
    let fromDisk = try await PlaceImageLoader.load(fallbackURL, cache: cache2)
    #expect(fromDisk.size.width == 1 && fromDisk.size.height == 1)

    // The primary variant URL should also be cached on disk so subsequent loads avoid retrying a failing variant.
    let variantFromDisk = try await PlaceImageLoader.load(variantURL, cache: cache2)
    #expect(variantFromDisk.size.width == 1 && variantFromDisk.size.height == 1)
  }

  @Test func coldStartRestorePreservesOwnerFavoritesWhilePruningOtherOwners() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "lycoris-cold-restore-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let api = OverhaulAccountFixture()
    let origin = try #require(api.baseURL)

    let ownerMarker = Marker(
      id: 71, version: 1, lat: 31.23, lng: 121.47, category: .toilet,
      title: "Owner Favorite", description: nil, openTimeStart: nil, openTimeEnd: nil,
      markImage: nil, contentLanguage: "en", isPublic: false, reviewStatus: "PENDING")
    let otherMarker = Marker(
      id: 72, version: 1, lat: 31.23, lng: 121.47, category: .toilet,
      title: "Other Owner Favorite", description: nil, openTimeStart: nil, openTimeEnd: nil,
      markImage: nil, contentLanguage: "en", isPublic: false, reviewStatus: "PENDING")

    let gen = await cache.currentPrivateGeneration()
    await cache.saveFavorites([ownerMarker], origin: origin, owner: "owner-1", language: "en", generation: gen)
    await cache.saveFavorites([otherMarker], origin: origin, owner: "owner-2", language: "en", generation: gen)

    await api.setFailLibrary(true)
    let store = AccountStore(api: api, offlineCache: cache, initialLanguage: "en")
    await store.restore()
    await store.loadLibrary()

    #expect(store.user?.publicId == "owner-1")
    #expect(store.bookmarks.map(\.id) == [71])
    #expect(await cache.loadFavorites(origin: origin, owner: "owner-1", language: "en")?.map(\.id) == [71])
    #expect(await cache.loadFavorites(origin: origin, owner: "owner-2", language: "en") == nil)
  }

  @Test func coldStartOfflineRestoreShowsReadOnlyFavoritesAndWipesOn401OrOwnerChange() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "lycoris-offline-cold-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = OfflinePlaceCache(directory: dir)
    let api = OverhaulAccountFixture()
    let origin = try #require(api.baseURL)

    let savedMarker = Marker(
      id: 81, version: 1, lat: 31.23, lng: 121.47, category: .toilet,
      title: "Offline Subway Favorite", description: nil, openTimeStart: nil, openTimeEnd: nil,
      markImage: nil, contentLanguage: "en", isPublic: false, reviewStatus: "PENDING")
    let gen = await cache.currentPrivateGeneration()
    await cache.saveFavorites([savedMarker], origin: origin, owner: "owner-1", language: "en", generation: gen)
    api.recordSessionOwner("owner-1")

    // 1. Cold start offline: /api/me throws URLError -> read-only favorites load while user remains nil.
    await api.setFailMeOffline(true)
    let store = AccountStore(api: api, offlineCache: cache, initialLanguage: "en")
    var offlineInvalidations = 0
    store.onOfflineFavoritesInvalidated = { offlineInvalidations += 1 }
    await store.restore()
    #expect(store.user == nil)
    #expect(store.offlineCachedOwner == "owner-1")
    #expect(store.bookmarks.map(\.id) == [81])
    #expect(store.libraryMessage != nil)
    #expect(offlineInvalidations == 0)

    // 1b. Rapid language switches while offline retain existing bookmarks synchronously (no empty-state flash)
    // and publish the final language's cached favorites atomically without out-of-order overwrite.
    let zhMarker = Marker(
      id: 82, version: 1, lat: 31.23, lng: 121.47, category: .toilet,
      title: "地铁离线收藏", description: nil, openTimeStart: nil, openTimeEnd: nil,
      markImage: nil, contentLanguage: "zh", isPublic: false, reviewStatus: "PENDING")
    await cache.saveFavorites([zhMarker], origin: origin, owner: "owner-1", language: "zh", generation: gen)
    store.updateLanguage("zh")
    #expect(store.bookmarks.map(\.id) == [81])
    for _ in 0..<100 where store.bookmarks.map(\.id) != [82] {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(store.bookmarks.map(\.id) == [82])
    #expect(store.offlineCachedOwner == "owner-1")

    // Rapid back-and-forth zh -> en -> zh must settle on zh without reverting to en.
    store.updateLanguage("en")
    store.updateLanguage("zh")
    try await Task.sleep(for: .milliseconds(50))
    #expect(store.bookmarks.map(\.id) == [82])
    #expect(store.offlineCachedOwner == "owner-1")

    store.updateLanguage("en")
    for _ in 0..<100 where store.bookmarks.map(\.id) != [81] {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(store.bookmarks.map(\.id) == [81])
    #expect(store.offlineCachedOwner == "owner-1")

    // 2. Network returns with 401 -> wipes read-only favorites, persisted owner, and disk cache.
    await api.setFailMeOffline(false)
    await api.setIdentity(nil)
    await store.restore()
    #expect(store.user == nil)
    #expect(store.offlineCachedOwner == nil)
    #expect(store.bookmarks.isEmpty)
    #expect(api.persistedSessionOwner() == nil)
    #expect(offlineInvalidations == 1)
    try await Task.sleep(for: .milliseconds(30))
    #expect(await cache.loadFavorites(origin: origin, owner: "owner-1", language: "en") == nil)
  }

  @Test func submissionsFailureSetsSubmissionsMessageInsteadOfSilentEmptyState() async throws {
    let api = OverhaulAccountFixture()
    await api.setFailSubmissions(true)
    let store = AccountStore(api: api)
    await store.restore()
    await store.loadLibrary()
    #expect(store.submissions.isEmpty)
    #expect(store.submissionsSupported)
    #expect(store.submissionsMessage != nil)
  }

  @Test func externalNavigationEscapesQueryDelimitersAndSanitizesBaiduSeparators() throws {
    let shanghai = try #require(GeoPoint(latitude: 31.2304, longitude: 121.4737))
    let trickyTitle = "A&B=C+D#E;F|latlng:0,0"

    let amapURL = try #require(ExternalNavigation.url(for: .amap, destination: shanghai, title: trickyTitle))
    let amapComponents = try #require(URLComponents(url: amapURL, resolvingAgainstBaseURL: false))
    let amapItems = Dictionary(
      uniqueKeysWithValues: (amapComponents.queryItems ?? []).map { ($0.name, $0.value ?? "") })
    #expect(amapItems["dname"] == trickyTitle)
    #expect(amapItems["dev"] == "0")
    #expect(amapItems["t"] == "2")
    #expect(amapItems["B"] == nil)

    let baiduURL = try #require(ExternalNavigation.url(for: .baidu, destination: shanghai, title: trickyTitle))
    let baiduComponents = try #require(URLComponents(url: baiduURL, resolvingAgainstBaseURL: false))
    let baiduItems = Dictionary(
      uniqueKeysWithValues: (baiduComponents.queryItems ?? []).map { ($0.name, $0.value ?? "") })
    let dest = try #require(baiduItems["destination"])
    #expect(dest.hasPrefix("name:"))
    #expect(dest.components(separatedBy: "|").count == 2)
    #expect(baiduItems["coord_type"] == "bd09ll")
    #expect(baiduItems["B"] == nil)

    let googleURL = try #require(ExternalNavigation.url(for: .google, destination: shanghai, title: trickyTitle))
    #expect(googleURL.absoluteString.hasPrefix("comgooglemaps://?"))
  }

  @Test func clusterListDetectionHandlesColocatedAndCloseCamera() {
    let colocated = [
      CLLocationCoordinate2D(latitude: 31.23040, longitude: 121.47370),
      CLLocationCoordinate2D(latitude: 31.23045, longitude: 121.47375),
    ]
    let spread = [
      CLLocationCoordinate2D(latitude: 31.230, longitude: 121.470),
      CLLocationCoordinate2D(latitude: 31.250, longitude: 121.490),
    ]
    #expect(NativeMapView.Coordinator.shouldPresentClusterList(coordinates: colocated, cameraDistance: 5000))
    #expect(!NativeMapView.Coordinator.shouldPresentClusterList(coordinates: spread, cameraDistance: 5000))
    #expect(NativeMapView.Coordinator.shouldPresentClusterList(coordinates: spread, cameraDistance: 200))
  }

  // MARK: - External Navigation (No User GPS Leakage + Datum Rules)

  @Test func externalNavigationRespectsRegionOrderAndContainsDestinationOnly() throws {
    let shanghai = try #require(GeoPoint(latitude: 31.2304, longitude: 121.4737))
    let nyc = try #require(GeoPoint(latitude: 40.766, longitude: -74.077))

    #expect(ExternalNavigation.orderedApps(for: shanghai, language: .chinese) == [.amap, .baidu, .apple, .google])
    #expect(ExternalNavigation.orderedApps(for: nyc, language: .english) == [.apple, .google, .amap, .baidu])

    let amapURL = try #require(ExternalNavigation.url(for: .amap, destination: shanghai, title: "Metro Exit"))
    #expect(amapURL.scheme == "iosamap")
    #expect(amapURL.absoluteString.contains("slat=") == false)
    #expect(amapURL.absoluteString.contains("slon=") == false)

    let baiduMainland = try #require(ExternalNavigation.url(for: .baidu, destination: shanghai, title: "Metro"))
    #expect(baiduMainland.absoluteString.contains("coord_type=bd09ll"))
    #expect(baiduMainland.absoluteString.contains("origin=") == false)

    let baiduOverseas = try #require(ExternalNavigation.url(for: .baidu, destination: nyc, title: "Park"))
    #expect(baiduOverseas.absoluteString.contains("coord_type=wgs84"))

    let googleURL = try #require(ExternalNavigation.url(for: .google, destination: nyc, title: "Park"))
    #expect(googleURL.absoluteString.contains("daddr=40.766000,-74.077000"))
    #expect(googleURL.absoluteString.contains("saddr=") == false)
  }

  // MARK: - Map Category & Open Now Filters

  @Test func mapFiltersFilterByCategoryAndOpenNowWhilePreservingSelection() async throws {
    let api = DeferredMarkers()
    let store = PlaceStore(api: api, language: "en")
    let viewport = try #require(
      MapViewport(rect: MKMapRect.world, center: CLLocationCoordinate2D(latitude: 31, longitude: 121)))
    store.viewportChanged(viewport, debounce: false)
    for _ in 0..<100 where await api.count() < 1 {
      try await Task.sleep(for: .milliseconds(5))
    }
    let openToilet = Marker(
      id: 1, version: 1, lat: 31.2, lng: 121.4, category: .toilet, title: "Open Toilet",
      description: nil, openTimeStart: "00:00", openTimeEnd: "00:00", markImage: nil,
      contentLanguage: "en", hoursTimezone: "Asia/Shanghai")
    let closedNursing = Marker(
      id: 2, version: 1, lat: 31.2, lng: 121.4, category: .nursing, title: "Night Nursing",
      description: nil, openTimeStart: "22:00", openTimeEnd: "23:00", markImage: nil,
      contentLanguage: "en", hoursTimezone: "Asia/Shanghai")
    await api.finish(0, .success([openToilet, closedNursing]))
    for _ in 0..<100 where store.viewportState != .loaded {
      try await Task.sleep(for: .milliseconds(5))
    }

    // 10:00 UTC == 18:00 Asia/Shanghai: openToilet is open (24h), closedNursing is closed.
    let fixedNow = try #require(PlacePresentation.parseISO8601("2026-12-06T10:00:00Z"))
    #expect(store.filteredMapPlaces(at: fixedNow).map(\.id) == ["1", "2"])

    store.toggleCategory(.nursing)
    #expect(store.filteredMapPlaces(at: fixedNow).map(\.id) == ["2"])
    #expect(store.filteredMapPlaces(at: fixedNow, preserving: "1").map(\.id) == ["1", "2"])

    store.clearFilters()
    store.toggleOpenNow()
    #expect(store.filteredMapPlaces(at: fixedNow).map(\.id) == ["1"])
    store.stop()
  }
}

private actor OverhaulAccountFixture: AccountServing {
  nonisolated let baseURL = URL(string: "https://overhaul.example.test")
  private nonisolated let persistedOwnerBox = Mutex<String?>(nil)
  var identity: String? = "owner-1"
  var lockoutSeconds: Int?
  var markerDeleted = false
  var failLibrary = false
  var failMeOffline = false
  var failSubmissions = false

  func setLoginLockout(seconds: Int) { lockoutSeconds = seconds }
  func clearLoginLockout() { lockoutSeconds = nil }
  func setFailLibrary(_ value: Bool) { failLibrary = value }
  func setFailMeOffline(_ value: Bool) { failMeOffline = value }
  func setFailSubmissions(_ value: Bool) { failSubmissions = value }
  func setIdentity(_ value: String?) { identity = value }

  nonisolated func clearSession() {
    persistedOwnerBox.withLock { $0 = nil }
  }
  nonisolated func recordSessionOwner(_ publicId: String) {
    persistedOwnerBox.withLock { $0 = publicId }
  }
  nonisolated func persistedSessionOwner() -> String? {
    persistedOwnerBox.withLock { $0 }
  }

  func send(_ request: AccountRequest) async throws -> Data {
    switch (request.method, request.path) {
    case ("POST", "api/login"):
      if let seconds = lockoutSeconds {
        throw AccountFailure(status: 429, code: 42933, retryAfterSeconds: seconds)
      }
      identity = "owner-1"
      return Data(#"{"code":0,"data":{"publicId":"owner-1","username":"owner"}}"#.utf8)
    case ("GET", "api/me"):
      if failMeOffline { throw URLError(.notConnectedToInternet) }
      guard let identity else { throw AccountFailure(status: 401) }
      return Data("{\"code\":0,\"data\":{\"publicId\":\"\(identity)\",\"username\":\"owner\"}}".utf8)
    case ("GET", "api/markers/me/favorites/details"):
      if failLibrary { throw URLError(.notConnectedToInternet) }
      return Data(markerDeleted ? "[]".utf8 : Self.markerList.utf8)
    case ("GET", "api/markers/me/created"):
      return Data(markerDeleted ? "[]".utf8 : Self.markerList.utf8)
    case ("GET", "api/markers/me/submissions"):
      if failSubmissions { throw URLError(.notConnectedToInternet) }
      return Data(markerDeleted ? "[]".utf8 : Self.submissionList.utf8)
    case ("DELETE", "api/markers/10"):
      markerDeleted = true
      return Data()
    default:
      throw AccountFailure(status: 404)
    }
  }

  private static let markerList =
    #"[{"id":10,"version":1,"lat":31.23,"lng":121.47,"category":"accessible_toilet","title":"My Place","contentLanguage":"en","isPublic":true,"reviewStatus":"APPROVED","userPublicId":"owner-1"}]"#
  private static let submissionList =
    #"[{"kind":"marker","id":10,"markerId":10,"markerTitle":"My Place","status":"APPROVED","reviewNote":null,"createdAt":"2026-12-01T08:00:00Z","reviewedAt":"2026-12-01T09:00:00Z"}]"#
}

private final class OverhaulHTTPStub: URLProtocol, @unchecked Sendable {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func startLoading() {
    let url = request.url!
    let host = url.host ?? ""
    if host == "lock42933.example.test" {
      let body = #"{"code":42933,"data":{"retryAfterSeconds":45}}"#
      client?.urlProtocol(
        self,
        didReceive: HTTPURLResponse(
          url: url, statusCode: 429, httpVersion: "HTTP/1.1", headerFields: nil)!,
        cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: Data(body.utf8))
      client?.urlProtocolDidFinishLoading(self)
      return
    }
    if host == "imgok.example.test" {
      let png = Data(
        base64Encoded:
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY9sAAAAASUVORK5CYII="
      )!
      client?.urlProtocol(
        self,
        didReceive: HTTPURLResponse(
          url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!,
        cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: png)
      client?.urlProtocolDidFinishLoading(self)
      return
    }
    client?.urlProtocol(
      self,
      didReceive: HTTPURLResponse(
        url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: nil)!,
      cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data())
    client?.urlProtocolDidFinishLoading(self)
  }
  override func stopLoading() {}
}
