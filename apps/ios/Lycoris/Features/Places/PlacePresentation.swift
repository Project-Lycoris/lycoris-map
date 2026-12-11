import Foundation

struct PlacePresentation: Identifiable, Equatable, Sendable {
  let id: String
  let title: String
  let detailTitle: String
  let distance: String
  let openingHours: String
  let description: String
  let photoAsset: String?
  let latitude: Double
  let longitude: Double
  var category: PlaceCategory = .toilet
  var imageURL: URL? = nil
  var distanceReference: String? = nil
  /// Recognized venue tag for the tag chip; `nil` for missing or unknown values.
  var venue: PlaceVenue? = nil
  /// The raw server venue string, retained so unknown values survive edits
  /// instead of being silently rewritten to `other`.
  var venueRaw: String? = nil
  /// The raw server time zone. Never written back; used only for status.
  var hoursTimezone: String? = nil
  /// The original server `HH:mm` values, echoed into the editor when valid.
  var rawStart: String? = nil
  var rawEnd: String? = nil
  var openingHoursNote: String? = nil
  var categories: [PlaceCategory] = []
  var imageURLs: [URL] = []
  var fallbackImageURLs: [URL: URL] = [:]
  var updatedAt: String? = nil
  var userPublicId: String? = nil
  var isPublic: Bool? = nil
  var reviewStatus: String? = nil
  var deactivated: Bool? = nil

  var point: GeoPoint? { GeoPoint(latitude: latitude, longitude: longitude) }
  var hasPhoto: Bool { photoAsset != nil || imageURL != nil || !imageURLs.isEmpty }
  var isReportable: Bool {
    guard Int64(id) != nil else { return false }
    return isPublic != false
      && (reviewStatus == nil || reviewStatus == "APPROVED")
      && deactivated != true
  }

  /// The real-time status for the given instant, computed from the server zone.
  func openingStatus(at now: Date) -> OpeningStatus {
    if openingHoursNote?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false {
      return .scheduled
    }
    return OpeningStatusEngine.status(
      start: rawStart, end: rawEnd, timeZone: hoursTimezone, now: now)
  }

  func formattedUpdatedDate(language: AppLanguage) -> String? {
    guard let updatedAt, let date = Self.parseISO8601(updatedAt) else { return nil }
    let formatter = DateFormatter()
    formatter.locale = language.locale
    formatter.dateStyle = .medium
    formatter.timeStyle = .none
    return formatter.string(from: date)
  }

  init(marker: Marker, origin: GeoPoint?, located: Bool, baseURL: URL?) {
    id = String(marker.id)
    title = marker.title
    detailTitle = marker.title
    category = marker.category
    latitude = marker.lat
    longitude = marker.lng
    description = marker.description ?? ""
    photoAsset = nil
    let publiclyVisible =
      marker.isPublic != false
      && (marker.reviewStatus == nil || marker.reviewStatus == "APPROVED")
    var fallbacks: [URL: URL] = [:]
    func resolveImage(_ rawPath: String?) -> URL? {
      let preferred = Self.imageURL(
        rawPath, baseURL: baseURL, variant: .detail, isPublic: publiclyVisible)
      let original = Self.imageURL(rawPath, baseURL: baseURL)
      if let preferred, let original, preferred != original {
        fallbacks[preferred] = original
      }
      return preferred ?? original
    }
    imageURL = resolveImage(marker.markImage)
    imageURLs = (marker.photos ?? []).compactMap { resolveImage($0.url) }
    if imageURLs.isEmpty, let imageURL { imageURLs = [imageURL] }
    fallbackImageURLs = fallbacks
    categories = marker.facilityCategories
    openingHoursNote = marker.openingHoursNote
    rawStart = marker.openTimeStart
    rawEnd = marker.openTimeEnd
    updatedAt = marker.updatedAt
    userPublicId = marker.userPublicId
    isPublic = marker.isPublic
    reviewStatus = marker.reviewStatus
    deactivated = marker.deactivated
    openingHours =
      marker.openingHoursNote?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
      ? String(appLocalized: "See opening hours note")
      : Self.hours(start: marker.openTimeStart, end: marker.openTimeEnd)
    venueRaw = marker.venueType
    venue = marker.venue
    hoursTimezone = marker.hoursTimezone
    if let origin, let point = marker.point {
      let meters = origin.distance(to: point)
      let roundedMeters = meters.rounded()
      distance =
        roundedMeters < 1000 ? "\(Int(roundedMeters))m" : String(format: "%.1fkm", meters / 1000)
      distanceReference =
        located
        ? nil
        : String(appLocalized: "Straight-line distance from map center")
    } else {
      distance = ""
      distanceReference = nil
    }
  }

  // Explicit design-only values, also used by SwiftUI previews.
  init(
    id: String, title: String, detailTitle: String, distance: String, openingHours: String,
    description: String, photoAsset: String, latitude: Double, longitude: Double
  ) {
    self.id = id
    self.title = title
    self.detailTitle = detailTitle
    self.distance = distance
    self.openingHours = openingHours
    self.description = description
    self.photoAsset = photoAsset
    self.latitude = latitude
    self.longitude = longitude
  }

  static func hours(start: String?, end: String?) -> String {
    guard let start, let end,
      OpeningStatusEngine.isValidTime(start), OpeningStatusEngine.isValidTime(end)
    else {
      return String(appLocalized: "Hours not provided")
    }
    if start == end { return String(appLocalized: "Open 24 hours") }
    if end < start {
      return String(
        format: String(appLocalized: "%@–%@ (next day)", table: "OpeningHours"), start, end)
    }
    return "\(start)–\(end)"
  }

  static func imageURL(_ path: String?, baseURL: URL?) -> URL? {
    guard let path, let baseURL,
      path.range(of: #"^/uploads/markers/[A-Za-z0-9_.-]+$"#, options: .regularExpression) != nil,
      ![".", ".."].contains(String(path.split(separator: "/").last ?? ""))
    else { return nil }
    return URL(string: path, relativeTo: baseURL)?.absoluteURL
  }

  /// Resolves an upload path with CDN variant routing for approved public photos.
  /// Production public photos route through `https://lycoris-map.com` with `?variant=thumb|detail`;
  /// private or non-production photos stay on `baseURL`.
  static func imageURL(
    _ path: String?, baseURL: URL?, variant: PlaceImageVariant, isPublic: Bool
  ) -> URL? {
    guard let original = imageURL(path, baseURL: baseURL), let baseURL else { return nil }
    guard isPublic else { return original }
    let isProductionAPI =
      baseURL.scheme?.lowercased() == "https"
      && baseURL.port == nil
      && ["api.lycoris-map.com", "lycoris-map.com"].contains(baseURL.host?.lowercased() ?? "")
    let targetOrigin = isProductionAPI ? URL(string: "https://lycoris-map.com")! : baseURL
    guard var components = URLComponents(url: targetOrigin, resolvingAgainstBaseURL: false) else {
      return original
    }
    components.path = original.path
    if variant != .original {
      components.queryItems = [URLQueryItem(name: "variant", value: variant.rawValue)]
    }
    return components.url ?? original
  }

  static func parseISO8601(_ raw: String) -> Date? {
    let withFraction = ISO8601DateFormatter()
    withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let parsed = withFraction.date(from: raw) { return parsed }
    let standard = ISO8601DateFormatter()
    standard.formatOptions = [.withInternetDateTime]
    return standard.date(from: raw)
  }

  /// Share only the identifier. The receiving app rechecks access to the place.
  var shareURL: URL? { Int64(id).flatMap(PlaceLink.url(id:)) }
}
