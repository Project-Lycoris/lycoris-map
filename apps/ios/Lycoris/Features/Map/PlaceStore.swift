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
  private var viewportTask: Task<Void, Never>?
  private var browseTask: Task<Void, Never>?
  private var detailTask: Task<Void, Never>?
  private var viewportGeneration = UUID()
  private var browseGeneration = UUID()
  private var detailGeneration = UUID()
  private var locationGeneration = UUID()
  private var networkGeneration = 0
  private var unavailableVersions: [Int64: UInt64] = [:]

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
      if let selectedMarker { selectedPlace = presentation(selectedMarker) }
      if let viewport { viewportChanged(viewport, debounce: false) }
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

  func viewportChanged(_ viewport: MapViewport, debounce: Bool = true) {
    self.viewport = viewport
    guard !isPreview else { return }
    if let category = pendingNearby {
      pendingNearby = nil
      browse = .nearby(category: category, center: viewport.center, located: false)
      loadResults(.nearby(viewport.center, category, radius: radius))
    }
    viewportTask?.cancel()
    let generation = UUID()
    viewportGeneration = generation
    viewportState = .loading
    let language = language
    let network = networkGeneration
    let cache = offlineCache
    let origin = api.baseURL
    viewportTask = Task { [weak self, api] in
      let cacheGeneration = await cache?.currentPublicGeneration()
      do {
        if debounce { try await Task.sleep(for: .milliseconds(250)) }
        var markers: [Marker] = []
        for bounds in viewport.bounds {
          markers += try await api.markers(.viewport(bounds), language: language)
        }
        try Task.checkCancellation()
        guard let self, generation == self.viewportGeneration else { return }
        var seen = Set<Int64>()
        let unique = markers.filter { seen.insert($0.id).inserted }
        self.viewportMarkers = unique
        self.viewportState = .loaded
        if let cache, let origin {
          await cache.savePublicMarkers(
            unique, origin: origin, language: language, generation: cacheGeneration)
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
            in: viewport.bounds, origin: origin, language: language)
          guard !Task.isCancelled, generation == self.viewportGeneration else { return }
          if !cached.isEmpty {
            self.viewportMarkers = cached
          }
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
    browseTask?.cancel()
    viewportGeneration = UUID()
    browseGeneration = UUID()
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
  }

  func retryFailedRequests() {
    if isRetryableState(viewportState), let viewport {
      viewportChanged(viewport, debounce: false)
    }
    if isRetryableState(resultsState) { retryResults() }
    if isRetryableState(detailState) { retryDetail() }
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
    browseTask?.cancel()
    detailTask?.cancel()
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
