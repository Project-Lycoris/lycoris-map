import CryptoKit
import Foundation

/// Bounded on-device read cache for public viewport places and account-scoped bookmarks.
/// Public snapshots live in `Caches` (excluded from backup) and never hold private markers.
/// Private favorites are strictly keyed by `(origin, ownerPublicId, language)`, written with
/// `completeFileProtectionUntilFirstUserAuthentication`, and wiped immediately on logout,
/// 401 expiry, or account switch.
actor OfflinePlaceCache {
  static let shared = OfflinePlaceCache()

  private struct CachedSnapshot: Codable {
    let savedAt: Date
    let markers: [Marker]
  }

  private let directory: URL
  private let maxPublicMarkers: Int
  private var publicGeneration = UUID()
  private var publicEvictionClock: UInt64 = 0
  private var publicEvictions: [String: UInt64] = [:]
  private var privateGeneration = UUID()
  private var beforePublicReadHook: (@Sendable () async -> Void)?
  private var beforeFavoritesReadHook: (@Sendable () async -> Void)?
  private var beforeRemoveFavoriteHook: (@Sendable () async -> Void)?

  init(
    directory: URL? = nil,
    maxPublicMarkers: Int = 500,
    beforePublicReadHook: (@Sendable () async -> Void)? = nil,
    beforeFavoritesReadHook: (@Sendable () async -> Void)? = nil,
    beforeRemoveFavoriteHook: (@Sendable () async -> Void)? = nil
  ) {
    self.directory =
      directory
      ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
      .appendingPathComponent("LycorisOfflineCache", isDirectory: true)
    self.maxPublicMarkers = max(1, maxPublicMarkers)
    self.beforePublicReadHook = beforePublicReadHook
    self.beforeFavoritesReadHook = beforeFavoritesReadHook
    self.beforeRemoveFavoriteHook = beforeRemoveFavoriteHook
  }

  // MARK: - Public Viewport Cache

  func currentPublicGeneration() -> UUID { publicGeneration }

  func currentPublicEvictionClock() -> UInt64 { publicEvictionClock }

  func wasPublicMarkerEvicted(id: Int64, origin: URL, since clock: UInt64) -> Bool {
    guard let evictedAt = publicEvictions[evictionKey(id: id, origin: origin)] else {
      return false
    }
    return evictedAt > clock
  }

  func savePublicMarkers(
    _ markers: [Marker], origin: URL, language: String, generation: UUID? = nil
  ) {
    if let generation, generation != publicGeneration { return }
    let publicOnly = markers.filter { marker in
      guard marker.id > 0, marker.point != nil else { return false }
      if marker.isPublic == false { return false }
      if let status = marker.reviewStatus, status != "APPROVED" { return false }
      return true
    }
    guard !publicOnly.isEmpty else { return }
    let file = publicFileURL(origin: origin, language: language)
    var merged: [Marker] = publicOnly
    var seen = Set(publicOnly.map(\.id))
    if let existing = decodeSnapshot(at: file)?.markers {
      for marker in existing where seen.insert(marker.id).inserted {
        merged.append(marker)
      }
    }
    if merged.count > maxPublicMarkers {
      merged = Array(merged.prefix(maxPublicMarkers))
    }
    writeSnapshot(CachedSnapshot(savedAt: Date(), markers: merged), to: file, isPrivate: false)
  }

  func loadPublicMarkers(in bounds: [MarkerBounds], origin: URL, language: String) -> [Marker] {
    let file = publicFileURL(origin: origin, language: language)
    guard let snapshot = decodeSnapshot(at: file) else { return [] }
    guard !bounds.isEmpty else { return snapshot.markers }
    return snapshot.markers.filter { marker in
      bounds.contains { b in
        marker.lat >= b.south && marker.lat <= b.north
          && marker.lng >= b.west && marker.lng <= b.east
      }
    }
  }

  func loadPublicMarker(id: Int64, origin: URL, language: String) async -> Marker? {
    if let beforePublicReadHook {
      await beforePublicReadHook()
    }
    let file = publicFileURL(origin: origin, language: language)
    return decodeSnapshot(at: file)?.markers.first { $0.id == id }
  }

  func removePublicMarker(id: Int64, origin: URL) {
    publicGeneration = UUID()
    publicEvictionClock &+= 1
    publicEvictions[evictionKey(id: id, origin: origin)] = publicEvictionClock
    if publicEvictions.count > 1024 {
      let cutoff = publicEvictionClock > 512 ? publicEvictionClock - 512 : 0
      publicEvictions = publicEvictions.filter { $0.value > cutoff }
    }
    let prefix = "public_viewport_\(Self.hashKey(origin.absoluteString))_"
    guard let files = try? FileManager.default.contentsOfDirectory(
      at: directory, includingPropertiesForKeys: nil)
    else { return }
    for file in files where file.lastPathComponent.hasPrefix(prefix) && file.pathExtension == "json" {
      guard let snapshot = decodeSnapshot(at: file) else { continue }
      let filtered = snapshot.markers.filter { $0.id != id }
      if filtered.count != snapshot.markers.count {
        writeSnapshot(
          CachedSnapshot(savedAt: snapshot.savedAt, markers: filtered), to: file, isPrivate: false)
      }
    }
  }

  // MARK: - Private Account-Scoped Bookmarks Cache

  func currentPrivateGeneration() -> UUID { privateGeneration }

  func saveFavorites(
    _ markers: [Marker], origin: URL, owner: String, language: String, generation: UUID,
    isAuthorized: (@Sendable () -> Bool)? = nil
  ) {
    guard generation == privateGeneration, !owner.isEmpty else { return }
    if let isAuthorized, !isAuthorized() { return }
    let file = favoritesFileURL(origin: origin, owner: owner, language: language)
    writeSnapshot(CachedSnapshot(savedAt: Date(), markers: markers), to: file, isPrivate: true)
  }

  func loadFavorites(
    origin: URL, owner: String, language: String,
    isAuthorized: (@Sendable () -> Bool)? = nil
  ) async -> [Marker]? {
    if let hook = beforeFavoritesReadHook { await hook() }
    guard !owner.isEmpty else { return nil }
    if let isAuthorized, !isAuthorized() { return nil }
    let file = favoritesFileURL(origin: origin, owner: owner, language: language)
    return decodeSnapshot(at: file)?.markers
  }

  func removeFavorite(
    id: Int64, origin: URL, owner: String,
    isAuthorized: (@Sendable () -> Bool)? = nil
  ) async {
    if let hook = beforeRemoveFavoriteHook { await hook() }
    guard !owner.isEmpty else { return }
    privateGeneration = UUID()
    let prefix =
      "favorites_\(Self.hashKey(origin.absoluteString))_\(Self.hashKey(owner))_"
    guard let files = try? FileManager.default.contentsOfDirectory(
      at: directory, includingPropertiesForKeys: nil)
    else { return }
    for file in files where file.lastPathComponent.hasPrefix(prefix) && file.pathExtension == "json" {
      guard isAuthorized?() ?? true else {
        // Without offline private-cache permission (e.g. .liveOnly or expired session),
        // evict the snapshot wholesale without reading or rewriting its private contents.
        try? FileManager.default.removeItem(at: file)
        continue
      }
      guard let snapshot = decodeSnapshot(at: file) else { continue }
      let filtered = snapshot.markers.filter { $0.id != id }
      if filtered.count != snapshot.markers.count {
        guard isAuthorized?() ?? true else {
          try? FileManager.default.removeItem(at: file)
          continue
        }
        writeSnapshot(
          CachedSnapshot(savedAt: snapshot.savedAt, markers: filtered), to: file, isPrivate: true)
      }
    }
  }

  /// Immediately invalidates any in-flight private writes and removes every private cache file.
  func clearPrivateData() {
    privateGeneration = UUID()
    guard let files = try? FileManager.default.contentsOfDirectory(
      at: directory, includingPropertiesForKeys: nil)
    else { return }
    for file in files where file.lastPathComponent.hasPrefix("favorites_") {
      try? FileManager.default.removeItem(at: file)
    }
  }

  /// Prunes private cache files belonging to any other owner or origin while preserving
  /// `owner`'s cached favorites on cold-start session restoration.
  func clearPrivateData(exceptOwner owner: String, origin: URL?) {
    privateGeneration = UUID()
    guard let files = try? FileManager.default.contentsOfDirectory(
      at: directory, includingPropertiesForKeys: nil)
    else { return }
    let keepPrefix: String? = origin.flatMap {
      guard !owner.isEmpty else { return nil }
      return "favorites_\(Self.hashKey($0.absoluteString))_\(Self.hashKey(owner))_"
    }
    for file in files where file.lastPathComponent.hasPrefix("favorites_") {
      if let keepPrefix, file.lastPathComponent.hasPrefix(keepPrefix) { continue }
      try? FileManager.default.removeItem(at: file)
    }
  }

  // MARK: - Storage Helpers

  private func evictionKey(id: Int64, origin: URL) -> String {
    "\(Self.hashKey(origin.absoluteString)):\(id)"
  }

  private func publicFileURL(origin: URL, language: String) -> URL {
    let lang = Self.safeToken(language)
    return directory.appendingPathComponent(
      "public_viewport_\(Self.hashKey(origin.absoluteString))_\(lang).json")
  }

  private func favoritesFileURL(origin: URL, owner: String, language: String) -> URL {
    let lang = Self.safeToken(language)
    return directory.appendingPathComponent(
      "favorites_\(Self.hashKey(origin.absoluteString))_\(Self.hashKey(owner))_\(lang).json")
  }

  private func decodeSnapshot(at url: URL) -> CachedSnapshot? {
    guard let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(CachedSnapshot.self, from: data)
  }

  private func writeSnapshot(_ snapshot: CachedSnapshot, to url: URL, isPrivate: Bool) {
    do {
      try prepareDirectory()
      let data = try JSONEncoder().encode(snapshot)
      let options: Data.WritingOptions =
        isPrivate
        ? [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        : [.atomic]
      try data.write(to: url, options: options)
    } catch {
      // Cache persistence is best-effort and must never fail user actions.
    }
  }

  private func prepareDirectory() throws {
    if !FileManager.default.fileExists(atPath: directory.path) {
      try FileManager.default.createDirectory(
        at: directory, withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700])
    }
    var location = directory
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? location.setResourceValues(values)
  }

  private static func hashKey(_ raw: String) -> String {
    let digest = SHA256.hash(data: Data(raw.lowercased().utf8))
    return digest.prefix(12).map { String(format: "%02x", $0) }.joined()
  }

  private static func safeToken(_ value: String) -> String {
    let filtered = value.filter { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }
    return filtered.isEmpty ? "en" : filtered
  }
}
