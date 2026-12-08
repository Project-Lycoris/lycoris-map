import Foundation
import Observation

@MainActor @Observable
final class PlaceStore {
  enum LoadState: Equatable {
    case idle, loading, loaded
    case failed(PlaceFailure)
  }
  enum Browse: Equatable {
    case search(String)
    case nearby(category: PlaceCategory, center: GeoPoint, located: Bool)
  }

  let isPreview: Bool
  private let api: any MarkerServing
  private let offlineCache: OfflinePlaceCache?
  private(set) var viewport: MapViewport?
  private(set) var viewportMarkers: [Marker] = []
  private var unfilteredResults: [Marker] = []
  private(set) var searchType: SearchType = .all
  private(set) var selectedCategories: Set<PlaceCategory> = []
  private(set) var openNowOnly = false
  var hasActiveMapFilters: Bool { !selectedCategories.isEmpty || openNowOnly }
  var results: [Marker] {
    // Search returns the complete set. Derive from the latest preference so a response
    // already in flight also respects category changes, without another network request.
    guard case .search = browse, let category = searchType.category else {
      return unfilteredResults
    }
    return unfilteredResults.filter { $0.facilityCategories.contains(category) }
  }
  private(set) var browse: Browse?
  private(set) var pendingNearby: PlaceCategory?
  private(set) var viewportState: LoadState = .idle
  private(set) var resultsState: LoadState = .idle
  private(set) var detailState: LoadState = .idle
  private(set) var selectedPlace: PlacePresentation?
  private(set) var userLocation: GeoPoint?
  private(set) var focus: MapFocus?
  private(set) var lastRequestID: String?
  private(set) var language: String
  private(set) var radius = 1000
  private(set) var selectedMarker: Marker?
  private struct CoveredViewportWindow {
    let bounds: [MarkerBounds]
    let fetchedAt: Date
  }

  private var viewportTask: Task<Void, Never>?
  private var browseTask: Task<Void, Never>?
  private var detailTask: Task<Void, Never>?
  private var preloadTask: Task<Void, Never>?
  private var diskHydrateTask: Task<Void, Never>?
  private var viewportGeneration = UUID()
  private var browseGeneration = UUID()
  private var detailGeneration = UUID()
  private var preloadGeneration = UUID()
  private var diskHydrateGeneration = UUID()
  private var locationGeneration = UUID()
  private var networkGeneration = 0
  private var unavailableVersions: [Int64: UInt64] = [:]
  private var cachedPublicMarkers: [Int64: Marker] = [:]
  private var coveredViewportWindows: [CoveredViewportWindow] = []
  private var warmPublicLanguage: String?
  private var hasPreloadRequested = false
  private static let viewportFreshnessTTL: TimeInterval = 300
  private static let maxCoveredWindows = 24
  private static let maxInMemoryMarkers = 2_000

  /// Monotonic per-marker eviction version bumped synchronously whenever a public 404
  /// removes `id`, letting concurrent deep-link lookups reject stale pre-404 responses.
  func evictionVersion(for id: Int64) -> UInt64 {
    unavailableVersions[id] ?? 0
  }

  func updatePreferences(language: String, radius: Int, searchType: SearchType = .all) {
    self.searchType = searchType
    let changedLanguage = self.language != language
    let changedRadius = self.radius != radius
    guard changedLanguage || changedRadius else { return }
    self.language = language
    self.radius = radius
    if changedLanguage {
      resetPublicViewportCache()
      if let selectedMarker { selectedPlace = presentation(selectedMarker) }
      if let viewport { viewportChanged(viewport, debounce: false) }
      if hasPreloadRequested { preloadPublicMarkersIfNeeded() }
      retryDetail()
    }
    if browse != nil { retryResults() }
  }

  func revokeLocation() {
    userLocation = nil
    if focus?.target == .userLocation { focus = nil }
    locationGeneration = UUID()
    if case .nearby(let category, _, true) = browse {
      if let center = viewport?.center {
        browse = .nearby(category: category, center: center, located: false)
        loadResults(.nearby(center, category, radius: radius))
      } else {
        closeResults()
      }
    }
    if let selectedMarker { selectedPlace = presentation(selectedMarker) }
  }

  func focusAccountPlace(_ place: PlacePresentation) {
    locationGeneration = UUID()
    pendingNearby = nil
    closeDetail()
    if let point = place.point { focus = MapFocus(point: point) }
  }

  init(
    api: any MarkerServing = MarkerAPI(), isPreview: Bool = false,
    initialPlace: PlacePresentation? = nil, language: String? = nil,
    offlineCache: OfflinePlaceCache? = nil
  ) {
    self.api = api
    self.offlineCache = offlineCache
    self.isPreview = isPreview
    self.selectedPlace = initialPlace
    self.language =
      language ?? AppLanguage.current().rawValue
  }

  func toggleCategory(_ category: PlaceCategory) {
    if selectedCategories.contains(category) {
      selectedCategories.remove(category)
    } else {
      selectedCategories.insert(category)
    }
  }

  func toggleOpenNow() {
    openNowOnly.toggle()
  }

  func clearFilters() {
    selectedCategories.removeAll()
    openNowOnly = false
  }

  func filteredMapPlaces(at now: Date, preserving preservedID: String? = nil) -> [PlacePresentation]
  {
    let base = mapPlaces
    guard hasActiveMapFilters else { return base }
    let keepID = preservedID ?? selectedPlace?.id
    return base.filter { place in
      if let keepID, place.id == keepID { return true }
      if !selectedCategories.isEmpty {
        let placeCategories = place.categories.isEmpty ? [place.category] : place.categories
        guard placeCategories.contains(where: selectedCategories.contains) else { return false }
      }
      if openNowOnly {
        let status = place.openingStatus(at: now)
        guard status == .open || status == .closingSoon else { return false }
      }
      return true
    }
  }

  var mapPlaces: [PlacePresentation] {
    var markers = viewportMarkers
    if browse != nil { markers += results }
    var seen = Set<String>()
    var places = markers.map(presentation).filter { seen.insert($0.id).inserted }
    if let selectedPlace, detailState != .failed(.unavailable) {
      places.removeAll { $0.id == selectedPlace.id }
      places.append(selectedPlace)
    }
    return places
  }

  var resultPlaces: [PlacePresentation] { results.map(presentation) }

  func presentation(_ marker: Marker) -> PlacePresentation {
    let origin: GeoPoint?
    let located: Bool
    if case .nearby(_, let center, let fromLocation) = browse {
      origin = center
      located = fromLocation
    } else {
      origin = userLocation ?? viewport?.center
      located = userLocation != nil
    }
    return PlacePresentation(marker: marker, origin: origin, located: located, baseURL: api.baseURL)
  }

  /// Hydrates cached public markers from disk immediately and silently warms the
  /// full public dataset once in the background (~44 KB gzipped) so cross-city pans
  /// (e.g., Shanghai -> Beijing) render in 0ms without repeated round trips.
  func preloadPublicMarkersIfNeeded() {
    guard !isPreview else { return }
    hasPreloadRequested = true
    let language = language
    if warmPublicLanguage == language, isCoveredByFreshWindow([.world]) {
      return
    }
    if preloadTask != nil { return }
    let generation = UUID()
    preloadGeneration = generation
    let cache = offlineCache
    let origin = api.baseURL
    let startEvictions = unavailableVersions
    preloadTask = Task { [weak self, api] in
      defer {
        if let self, generation == self.preloadGeneration {
          self.preloadTask = nil
        }
      }
      if let cache, let origin {
        let cached = await cache.loadPublicMarkers(in: [], origin: origin, language: language)
        guard !Task.isCancelled, let self, generation == self.preloadGeneration,
          self.language == language
        else { return }
        self.mergeHydratedDiskMarkers(cached)
      }
      let cacheGeneration = await cache?.currentPublicGeneration()
      do {
        let fetched = try await api.markers(.viewport(.world), language: language)
        try Task.checkCancellation()
        guard let self, generation == self.preloadGeneration, self.language == language else {
          return
        }
        let fresh = fetched.filter { marker in
          self.unavailableVersions[marker.id] == startEvictions[marker.id]
        }
        if fresh.count < Self.maxInMemoryMarkers {
          self.mergeFetchedPublicMarkers(fresh, coveringBounds: [.world])
          self.warmPublicLanguage = language
          if self.viewportTask != nil {
            self.viewportTask?.cancel()
            self.viewportTask = nil
            self.viewportGeneration = UUID()
          }
          if self.viewport != nil {
            self.viewportState = .loaded
          }
          if let cache, let origin {
            await cache.savePublicMarkers(
              fresh, replacingBounds: [.world], origin: origin, language: language,
              generation: cacheGeneration)
          }
        } else {
          // If the global dataset grows past the in-memory cap, keep per-viewport buffering active.
          self.mergeFetchedPublicMarkers(fresh, coveringBounds: [])
          if let cache, let origin {
            await cache.savePublicMarkers(
              fresh, origin: origin, language: language, generation: cacheGeneration)
          }
        }
      } catch {
        // Silent background warmup: never surface a preload failure as a viewport error banner.
      }
    }
  }

  func viewportChanged(_ viewport: MapViewport, debounce: Bool = true) {
    self.viewport = viewport
    guard !isPreview else { return }
    if let category = pendingNearby {
      pendingNearby = nil
      browse = .nearby(category: category, center: viewport.center, located: false)
      loadResults(.nearby(viewport.center, category, radius: radius))
    }
    if debounce, !isFailedState(viewportState), isCoveredByFreshWindow(viewport.bounds) {
      viewportTask?.cancel()
      viewportTask = nil
      viewportGeneration = UUID()
      viewportState = .loaded
      return
    }
    let fetchBounds = viewport.bufferedBounds()
    hydrateFromOfflineCacheIfNeeded(for: fetchBounds, language: language)
    viewportTask?.cancel()
    let generation = UUID()
    viewportGeneration = generation
    viewportState = .loading
    let language = language
    let network = networkGeneration
    let cache = offlineCache
    let origin = api.baseURL
    let startEvictions = unavailableVersions
    viewportTask = Task { [weak self, api] in
      let cacheGeneration = await cache?.currentPublicGeneration()
      do {
        if debounce { try await Task.sleep(for: .milliseconds(150)) }
        var markers: [Marker] = []
        for bounds in fetchBounds {
          markers += try await api.markers(.viewport(bounds), language: language)
        }
        try Task.checkCancellation()
        guard let self, generation == self.viewportGeneration, self.language == language else {
          return
        }
        var seen = Set<Int64>()
        let unique = markers.filter { marker in
          seen.insert(marker.id).inserted
            && self.unavailableVersions[marker.id] == startEvictions[marker.id]
        }
        self.mergeFetchedPublicMarkers(unique, coveringBounds: fetchBounds)
        self.viewportState = .loaded
        if let cache, let origin {
          await cache.savePublicMarkers(
            unique, replacingBounds: fetchBounds, origin: origin, language: language,
            generation: cacheGeneration)
        }
      } catch {
        guard !Task.isCancelled, let self, generation == self.viewportGeneration else { return }
        if self.isAutoRetryableError(error), network != self.networkGeneration {
          self.viewportChanged(viewport, debounce: false)
          return
        }
        let reason = self.failureReason(error)
        if (reason == .network || reason == .timeout),
          let cache, let origin
        {
          let cached = await cache.loadPublicMarkers(
            in: fetchBounds, origin: origin, language: language)
          guard !Task.isCancelled, generation == self.viewportGeneration, self.language == language
          else { return }
          self.mergeHydratedDiskMarkers(cached)
        }
        guard !Task.isCancelled, generation == self.viewportGeneration else { return }
        self.viewportState = .failed(reason)
      }
    }
  }

  func search(_ text: String, debounce: Bool = true) {
    guard !isPreview else { return }
    let term = text.trimmingCharacters(in: .whitespacesAndNewlines)
    locationGeneration = UUID()
    pendingNearby = nil
    closeDetail()
    guard !term.isEmpty else {
      closeResults()
      return
    }
    browse = .search(term)
    loadResults(.search(term), debounce: debounce)
  }

  /// A Nearby origin is captured once, so dragging the map cannot move its results.
  @discardableResult
  func nearby(_ category: PlaceCategory) -> UUID {
    closeDetail()
    closeResults()
    let token = UUID()
    locationGeneration = token
    guard !isPreview else { return token }
    pendingNearby = category
    resultsState = .loading
    guard let center = viewport?.center else { return token }
    pendingNearby = nil
    browse = .nearby(category: category, center: center, located: false)
    loadResults(.nearby(center, category, radius: radius))
    return token
  }

  func resolveNearbyLocation(_ point: GeoPoint, token: UUID) {
    guard token == locationGeneration else { return }
    let category: PlaceCategory
    if case .nearby(let current, _, _) = browse {
      category = current
    } else if let pendingNearby {
      category = pendingNearby
    } else {
      return
    }
    pendingNearby = nil
    userLocation = point
    browse = .nearby(category: category, center: point, located: true)
    focus = MapFocus(target: .userLocation)
    loadResults(.nearby(point, category, radius: radius))
  }

  func beginLocationRequest() -> UUID {
    locationGeneration = UUID()
    return locationGeneration
  }

  func acceptsLocation(_ token: UUID) -> Bool { token == locationGeneration }

  func focusMap(on point: GeoPoint) {
    focus = MapFocus(point: point)
  }

  func followUserLocation(token: UUID) {
    guard acceptsLocation(token) else { return }
    focus = MapFocus(target: .userLocation)
  }

  func locate(_ point: GeoPoint, token: UUID, focusMap: Bool = true) {
    guard acceptsLocation(token) else { return }
    userLocation = point
    if focusMap { followUserLocation(token: token) }
  }

  func select(_ place: PlacePresentation) {
    // Public PlaceStore must never hold non-public or unapproved markers.
    if place.isPublic == false || (place.reviewStatus != nil && place.reviewStatus != "APPROVED") {
      return
    }
    locationGeneration = UUID()
    pendingNearby = nil
    selectedMarker = nil
    selectedPlace = place
    detailTask?.cancel()
    detailState = .idle
    if let point = place.point { focus = MapFocus(point: point) }
    guard !isPreview, let id = Int64(place.id) else { return }
    loadDetail(id)
  }

  /// Presents a public marker already resolved by `PlaceLinkResolver` without issuing a
  /// redundant connectivity-waiting GET (preventing a 60s loading spinner in airplane mode).
  /// Rejects the handoff synchronously on `@MainActor` if a newer public 404 evicted `marker.id`.
  @discardableResult
  func selectResolvedPublic(
    _ marker: Marker, cachedFailure: PlaceFailure?, expectedEvictionVersion: UInt64? = nil
  ) -> Bool {
    if marker.isPublic == false || (marker.reviewStatus != nil && marker.reviewStatus != "APPROVED")
    {
      return false
    }
    if let expectedEvictionVersion, evictionVersion(for: marker.id) != expectedEvictionVersion {
      return false
    }
    locationGeneration = UUID()
    pendingNearby = nil
    detailTask?.cancel()
    detailGeneration = UUID()
    selectedMarker = marker
    let presented = presentation(marker)
    selectedPlace = presented
    detailState = cachedFailure.map { .failed($0) } ?? .loaded
    if let point = presented.point { focus = MapFocus(point: point) }
    return true
  }

  private func loadDetail(_ id: Int64) {
    detailTask?.cancel()
    let generation = UUID()
    detailGeneration = generation
    detailState = .loading
    let language = language
    let network = networkGeneration
    let cache = offlineCache
    let origin = api.baseURL
    detailTask = Task { [weak self, api] in
      let cacheGeneration = await cache?.currentPublicGeneration()
      do {
        let marker = try await api.detail(id: id, language: language)
        try Task.checkCancellation()
        guard let self, generation == self.detailGeneration else { return }
        self.selectedMarker = marker
        self.selectedPlace = self.presentation(marker)
        self.detailState = .loaded
        if let cache, let origin {
          await cache.savePublicMarkers(
            [marker], origin: origin, language: language, generation: cacheGeneration)
        }
      } catch {
        guard !Task.isCancelled, let self, generation == self.detailGeneration else { return }
        if self.isAutoRetryableError(error), network != self.networkGeneration {
          self.loadDetail(id)
          return
        }
        let failure = self.failureReason(error)
        if (failure == .network || failure == .timeout), self.selectedMarker == nil,
          let cache, let origin
        {
          let cached = await cache.loadPublicMarker(id: id, origin: origin, language: language)
          guard !Task.isCancelled, generation == self.detailGeneration else { return }
          if let cached {
            self.selectedMarker = cached
            self.selectedPlace = self.presentation(cached)
          }
        }
        guard !Task.isCancelled, generation == self.detailGeneration else { return }
        self.detailState = .failed(failure)
        if failure == .unavailable {
          self.removeUnavailable(id)
        }
      }
    }
  }

  func removeUnavailable(_ id: Int64, clearSelected: Bool = false) {
    // Cancel pre-404 reads before removing an inaccessible place from public caches.
    unavailableVersions[id, default: 0] &+= 1
    viewportTask?.cancel()
    viewportTask = nil
    browseTask?.cancel()
    preloadTask?.cancel()
    preloadTask = nil
    diskHydrateTask?.cancel()
    diskHydrateTask = nil
    viewportGeneration = UUID()
    browseGeneration = UUID()
    preloadGeneration = UUID()
    diskHydrateGeneration = UUID()
    cachedPublicMarkers.removeValue(forKey: id)
    coveredViewportWindows.removeAll()
    warmPublicLanguage = nil
    viewportMarkers.removeAll { $0.id == id }
    unfilteredResults.removeAll { $0.id == id }
    if clearSelected, selectedPlace?.id == String(id) {
      closeDetail()
    }
    if let cache = offlineCache, let origin = api.baseURL {
      Task { await cache.removePublicMarker(id: id, origin: origin) }
    }
    viewportState = .idle
    resultsState = .loaded
    if let viewport { viewportChanged(viewport, debounce: false) }
    if browse != nil { retryResults() }
  }

  func closeDetail() {
    detailGeneration = UUID()
    detailTask?.cancel()
    selectedPlace = nil
    selectedMarker = nil
    detailState = .idle
  }

  func closeResults() {
    locationGeneration = UUID()
    browseGeneration = UUID()
    browseTask?.cancel()
    browse = nil
    pendingNearby = nil
    unfilteredResults = []
    resultsState = .idle
  }

  func retryResults() {
    switch browse {
    case .search(let term): loadResults(.search(term))
    case .nearby(let category, let center, _):
      loadResults(.nearby(center, category, radius: radius))
    case nil: if let viewport { viewportChanged(viewport, debounce: false) }
    }
  }

  func retryDetail() {
    if let id = selectedPlace.flatMap({ Int64($0.id) }) { loadDetail(id) }
  }

  func retryViewport() {
    if let viewport { viewportChanged(viewport, debounce: false) }
  }

  /// Retry safe reads after a network grant/reconnection without moving the camera.
  func networkDidRecover() {
    networkGeneration += 1
    retryFailedRequests()
    if hasPreloadRequested {
      preloadPublicMarkersIfNeeded()
    }
  }

  func retryFailedRequests() {
    if isRetryableState(viewportState), let viewport {
      viewportChanged(viewport, debounce: false)
    }
    if isRetryableState(resultsState) { retryResults() }
    if isRetryableState(detailState) { retryDetail() }
  }

  private func isFailedState(_ state: LoadState) -> Bool {
    if case .failed = state { return true }
    return false
  }

  private func isCoveredByFreshWindow(_ bounds: [MarkerBounds], now: Date = Date()) -> Bool {
    guard !bounds.isEmpty else { return false }
    coveredViewportWindows.removeAll {
      now.timeIntervalSince($0.fetchedAt) >= Self.viewportFreshnessTTL
    }
    return bounds.allSatisfy { target in
      coveredViewportWindows.contains { window in
        window.bounds.contains { $0.contains(target) }
      }
    }
  }

  private func hydrateFromOfflineCacheIfNeeded(for bounds: [MarkerBounds], language: String) {
    guard let cache = offlineCache, let origin = api.baseURL else { return }
    diskHydrateTask?.cancel()
    let generation = UUID()
    diskHydrateGeneration = generation
    diskHydrateTask = Task { [weak self] in
      let cached = await cache.loadPublicMarkers(in: bounds, origin: origin, language: language)
      guard !Task.isCancelled, let self, generation == self.diskHydrateGeneration,
        self.language == language
      else { return }
      self.mergeHydratedDiskMarkers(cached)
    }
  }

  private func mergeHydratedDiskMarkers(_ markers: [Marker]) {
    guard !markers.isEmpty else { return }
    var changed = false
    for marker in markers {
      guard marker.id > 0, marker.point != nil else { continue }
      if marker.isPublic == false { continue }
      if let status = marker.reviewStatus, status != "APPROVED" { continue }
      // Never let an asynchronous disk read resurrect a marker evicted by 404 in this session.
      if unavailableVersions[marker.id] != nil { continue }
      if cachedPublicMarkers[marker.id] == nil {
        cachedPublicMarkers[marker.id] = marker
        changed = true
      }
    }
    if changed {
      trimInMemoryCacheIfNeeded(keeping: viewport?.bounds ?? [])
      viewportMarkers = cachedPublicMarkers.values.sorted { $0.id < $1.id }
    }
  }

  private func mergeFetchedPublicMarkers(
    _ markers: [Marker], coveringBounds: [MarkerBounds], now: Date = Date()
  ) {
    let incomingIDs = Set(markers.map(\.id))
    if !coveringBounds.isEmpty {
      for (id, existing) in cachedPublicMarkers where !incomingIDs.contains(id) {
        if coveringBounds.contains(where: {
          $0.contains(latitude: existing.lat, longitude: existing.lng)
        }) {
          cachedPublicMarkers.removeValue(forKey: id)
        }
      }
    }
    for marker in markers {
      guard marker.id > 0, marker.point != nil else { continue }
      if marker.isPublic == false { continue }
      if let status = marker.reviewStatus, status != "APPROVED" { continue }
      cachedPublicMarkers[marker.id] = marker
    }
    let trimmed = trimInMemoryCacheIfNeeded(keeping: coveringBounds)
    viewportMarkers = cachedPublicMarkers.values.sorted { $0.id < $1.id }

    guard !coveringBounds.isEmpty else { return }
    coveredViewportWindows.removeAll {
      now.timeIntervalSince($0.fetchedAt) >= Self.viewportFreshnessTTL
    }
    if trimmed {
      coveredViewportWindows = [CoveredViewportWindow(bounds: coveringBounds, fetchedAt: now)]
    } else {
      coveredViewportWindows.removeAll { existing in
        existing.bounds.allSatisfy { b in coveringBounds.contains { $0.contains(b) } }
      }
      coveredViewportWindows.append(CoveredViewportWindow(bounds: coveringBounds, fetchedAt: now))
      if coveredViewportWindows.count > Self.maxCoveredWindows {
        coveredViewportWindows.removeFirst(coveredViewportWindows.count - Self.maxCoveredWindows)
      }
    }
  }

  @discardableResult
  private func trimInMemoryCacheIfNeeded(keeping priorityBounds: [MarkerBounds]) -> Bool {
    guard cachedPublicMarkers.count > Self.maxInMemoryMarkers else { return false }
    let anchor = viewport?.center
    let sorted = cachedPublicMarkers.values.sorted { a, b in
      let aPriority = priorityBounds.contains { $0.contains(latitude: a.lat, longitude: a.lng) }
      let bPriority = priorityBounds.contains { $0.contains(latitude: b.lat, longitude: b.lng) }
      if aPriority != bPriority { return aPriority }
      if let anchor, let ap = a.point, let bp = b.point {
        let da = ap.distance(to: anchor)
        let db = bp.distance(to: anchor)
        if da != db { return da < db }
      }
      return a.id < b.id
    }
    cachedPublicMarkers = Dictionary(
      uniqueKeysWithValues: sorted.prefix(Self.maxInMemoryMarkers).map { ($0.id, $0) })
    return true
  }

  private func resetPublicViewportCache() {
    preloadTask?.cancel()
    preloadTask = nil
    diskHydrateTask?.cancel()
    diskHydrateTask = nil
    preloadGeneration = UUID()
    diskHydrateGeneration = UUID()
    cachedPublicMarkers.removeAll()
    coveredViewportWindows.removeAll()
    warmPublicLanguage = nil
  }

  private func isRetryableState(_ state: LoadState) -> Bool {
    guard case .failed(let failure) = state else { return false }
    switch failure {
    case .network, .timeout, .server, .requestFailed: return true
    default: return false
    }
  }

  private func isAutoRetryableError(_ error: any Error) -> Bool {
    if error is URLError { return true }
    let failure = (error as? MarkerRequestFailure)?.failure ?? (error as? PlaceFailure)
    switch failure {
    case .network, .timeout, .server, .requestFailed: return true
    default: return false
    }
  }

  func stop() {
    viewportTask?.cancel()
    viewportTask = nil
    browseTask?.cancel()
    detailTask?.cancel()
    preloadTask?.cancel()
    preloadTask = nil
    diskHydrateTask?.cancel()
    diskHydrateTask = nil
    locationGeneration = UUID()
  }

  private func failureReason(_ error: any Error) -> PlaceFailure {
    let response = error as? MarkerRequestFailure
    lastRequestID = response?.requestID
    return response?.failure ?? error as? PlaceFailure ?? .requestFailed
  }

  private func loadResults(_ query: MarkerQuery, debounce: Bool = false) {
    browseTask?.cancel()
    let generation = UUID()
    browseGeneration = generation
    unfilteredResults = []
    resultsState = .loading
    let language = language
    let network = networkGeneration
    browseTask = Task { [weak self, api] in
      do {
        if debounce { try await Task.sleep(for: .milliseconds(300)) }
        let markers = try await api.markers(query, language: language)
        try Task.checkCancellation()
        guard let self, generation == self.browseGeneration else { return }
        self.unfilteredResults = markers
        self.resultsState = .loaded
      } catch {
        guard !Task.isCancelled, let self, generation == self.browseGeneration else { return }
        if self.isAutoRetryableError(error), network != self.networkGeneration {
          self.loadResults(query)
          return
        }
        self.resultsState = .failed(self.failureReason(error))
      }
    }
  }
}
