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
  private var publicEvictedIDs: [String: Set<Int64>] = [:]
  private var privateGeneration = UUID()
  private var privateEvictedIDs: [String: Set<Int64>] = [:]
  private var beforePublicReadHook: (@Sendable () async -> Void)?
  private var beforeFavoritesReadHook: (@Sendable () async -> Void)?
  private var beforeRemoveFavoriteHook: (@Sendable () async -> Void)?
  private let writeData: (@Sendable (Data, URL, Data.WritingOptions) throws -> Void)?
  private let removeFile: (@Sendable (URL) throws -> Void)?

  init(
    directory: URL? = nil,
    maxPublicMarkers: Int = 500,
    beforePublicReadHook: (@Sendable () async -> Void)? = nil,
    beforeFavoritesReadHook: (@Sendable () async -> Void)? = nil,
    beforeRemoveFavoriteHook: (@Sendable () async -> Void)? = nil,
    writeData: (@Sendable (Data, URL, Data.WritingOptions) throws -> Void)? = nil,
    removeFile: (@Sendable (URL) throws -> Void)? = nil
  ) {
    self.directory =
      directory
      ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
      .appendingPathComponent("LycorisOfflineCache", isDirectory: true)
    self.maxPublicMarkers = max(1, maxPublicMarkers)
    self.beforePublicReadHook = beforePublicReadHook
    self.beforeFavoritesReadHook = beforeFavoritesReadHook
    self.beforeRemoveFavoriteHook = beforeRemoveFavoriteHook
    self.writeData = writeData
    self.removeFile = removeFile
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
    let originKey = Self.hashKey(origin.absoluteString)
    let evicted = publicEvictedIDs[originKey] ?? []
    var merged: [Marker] = publicOnly
    var seen = Set(publicOnly.map(\.id))
    if let existing = decodeSnapshot(at: file)?.markers {
      for marker in existing where !evicted.contains(marker.id) && seen.insert(marker.id).inserted {
        merged.append(marker)
      }
    }
    if merged.count > maxPublicMarkers {
      merged = Array(merged.prefix(maxPublicMarkers))
    }
    if writeSnapshot(CachedSnapshot(savedAt: Date(), markers: merged), to: file, isPrivate: false) {
      for marker in publicOnly {
        publicEvictedIDs[originKey]?.remove(marker.id)
      }
    }
  }

  func loadPublicMarkers(in bounds: [MarkerBounds], origin: URL, language: String) -> [Marker] {
    let file = publicFileURL(origin: origin, language: language)
    guard let snapshot = decodeSnapshot(at: file) else { return [] }
    let evicted = publicEvictedIDs[Self.hashKey(origin.absoluteString)] ?? []
    let visible = evicted.isEmpty ? snapshot.markers : snapshot.markers.filter { !evicted.contains($0.id) }
    guard !bounds.isEmpty else { return visible }
    return visible.filter { marker in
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
    let evicted = publicEvictedIDs[Self.hashKey(origin.absoluteString)] ?? []
    guard !evicted.contains(id) else { return nil }
    let file = publicFileURL(origin: origin, language: language)
    return decodeSnapshot(at: file)?.markers.first { $0.id == id }
  }

  func removePublicMarker(id: Int64, origin: URL) {
    publicGeneration = UUID()
    publicEvictionClock &+= 1
    publicEvictions[evictionKey(id: id, origin: origin)] = publicEvictionClock
    let originKey = Self.hashKey(origin.absoluteString)
    publicEvictedIDs[originKey, default: []].insert(id)
    if publicEvictions.count > 1024 {
      let cutoff = publicEvictionClock > 512 ? publicEvictionClock - 512 : 0
      publicEvictions = publicEvictions.filter { $0.value > cutoff }
    }
    let prefix = "public_viewport_\(originKey)_"
    guard let files = try? FileManager.default.contentsOfDirectory(
      at: directory, includingPropertiesForKeys: nil)
    else { return }
    for file in files where file.lastPathComponent.hasPrefix(prefix) && file.pathExtension == "json" {
      guard let snapshot = decodeSnapshot(at: file) else {
        // Delete unreadable/corrupt snapshots rather than skipping and letting a revoked marker
        // reappear if the file becomes readable after relaunch.
        _ = deleteSnapshot(at: file)
        continue
      }
      let filtered = snapshot.markers.filter { $0.id != id }
      if filtered.count != snapshot.markers.count {
        if filtered.isEmpty
          || !writeSnapshot(
            CachedSnapshot(savedAt: snapshot.savedAt, markers: filtered), to: file, isPrivate: false)
        {
          _ = deleteSnapshot(at: file)
        }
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
    if writeSnapshot(CachedSnapshot(savedAt: Date(), markers: markers), to: file, isPrivate: true) {
      let ownerKey = privateOwnerKey(origin: origin, owner: owner)
      for marker in markers {
        privateEvictedIDs[ownerKey]?.remove(marker.id)
      }
    }
  }

  func loadFavorites(
    origin: URL, owner: String, language: String,
    isAuthorized: (@Sendable () -> Bool)? = nil
  ) async -> [Marker]? {
    if let hook = beforeFavoritesReadHook { await hook() }
    guard !owner.isEmpty else { return nil }
    if let isAuthorized, !isAuthorized() { return nil }
    let file = favoritesFileURL(origin: origin, owner: owner, language: language)
    guard let markers = decodeSnapshot(at: file)?.markers else { return nil }
    let evicted = privateEvictedIDs[privateOwnerKey(origin: origin, owner: owner)] ?? []
    guard !evicted.isEmpty else { return markers }
    return markers.filter { !evicted.contains($0.id) }
  }

  func removeFavorite(
    id: Int64, origin: URL, owner: String,
    isAuthorized: (@Sendable () -> Bool)? = nil
  ) async {
    if let hook = beforeRemoveFavoriteHook { await hook() }
    guard !owner.isEmpty else { return }
    privateGeneration = UUID()
    privateEvictedIDs[privateOwnerKey(origin: origin, owner: owner), default: []].insert(id)
    let prefix =
      "favorites_\(Self.hashKey(origin.absoluteString))_\(Self.hashKey(owner))_"
    guard let files = try? FileManager.default.contentsOfDirectory(
      at: directory, includingPropertiesForKeys: nil)
    else { return }
    for file in files where file.lastPathComponent.hasPrefix(prefix) && file.pathExtension == "json" {
      guard isAuthorized?() ?? true else {
        // Without offline private-cache permission (e.g. .liveOnly or expired session),
        // evict the snapshot wholesale without reading or rewriting its private contents.
        _ = deleteSnapshot(at: file)
        continue
      }
      guard let snapshot = decodeSnapshot(at: file) else {
        // Delete unreadable/corrupt snapshots rather than skipping and letting a revoked marker
        // reappear if the file becomes readable after relaunch.
        _ = deleteSnapshot(at: file)
        continue
      }
      let filtered = snapshot.markers.filter { $0.id != id }
      if filtered.count != snapshot.markers.count {
        guard isAuthorized?() ?? true else {
          _ = deleteSnapshot(at: file)
          continue
        }
        if filtered.isEmpty
          || !writeSnapshot(
            CachedSnapshot(savedAt: snapshot.savedAt, markers: filtered), to: file, isPrivate: true)
        {
          // If atomic rewrite fails (e.g. disk full) or becomes empty, remove the snapshot file
          // rather than leaving the revoked private marker readable on disk.
          _ = deleteSnapshot(at: file)
        }
      }
    }
  }

  /// Immediately invalidates any in-flight private writes and removes every private cache file.
  /// Retains in-memory eviction IDs unless directory enumeration confirms absence or every file deletes.
  func clearPrivateData() {
    privateGeneration = UUID()
    let files: [URL]
    do {
      files = try FileManager.default.contentsOfDirectory(
        at: directory, includingPropertiesForKeys: nil)
    } catch {
      if Self.isConfirmedMissingDirectory(error) {
        privateEvictedIDs.removeAll()
      }
      return
    }
    var allRemoved = true
    for file in files where file.lastPathComponent.hasPrefix("favorites_") {
      if !deleteSnapshot(at: file) {
        allRemoved = false
      }
    }
    if allRemoved {
      privateEvictedIDs.removeAll()
    }
  }

  /// Prunes private cache files belonging to any other owner or origin while preserving
  /// `owner`'s cached favorites on cold-start session restoration.
  /// Retains non-preserved eviction IDs unless absence is confirmed or every target file deletes.
  func clearPrivateData(exceptOwner owner: String, origin: URL?) {
    privateGeneration = UUID()
    let keepOwnerKey: String? = origin.flatMap {
      guard !owner.isEmpty else { return nil }
      return privateOwnerKey(origin: $0, owner: owner)
    }
    let keepPrefix: String? = origin.flatMap {
      guard !owner.isEmpty else { return nil }
      return "favorites_\(Self.hashKey($0.absoluteString))_\(Self.hashKey(owner))_"
    }
    let files: [URL]
    do {
      files = try FileManager.default.contentsOfDirectory(
        at: directory, includingPropertiesForKeys: nil)
    } catch {
      if Self.isConfirmedMissingDirectory(error) {
        if let keepOwnerKey {
          privateEvictedIDs = privateEvictedIDs.filter { $0.key == keepOwnerKey }
        } else {
          privateEvictedIDs.removeAll()
        }
      }
      return
    }
    var allRemoved = true
    for file in files where file.lastPathComponent.hasPrefix("favorites_") {
      if let keepPrefix, file.lastPathComponent.hasPrefix(keepPrefix) { continue }
      if !deleteSnapshot(at: file) {
        allRemoved = false
      }
    }
    if allRemoved {
      if let keepOwnerKey {
        privateEvictedIDs = privateEvictedIDs.filter { $0.key == keepOwnerKey }
      } else {
        privateEvictedIDs.removeAll()
      }
    }
  }

  // MARK: - Storage Helpers

  private func evictionKey(id: Int64, origin: URL) -> String {
    "\(Self.hashKey(origin.absoluteString)):\(id)"
  }

  private func privateOwnerKey(origin: URL, owner: String) -> String {
    "\(Self.hashKey(origin.absoluteString)):\(Self.hashKey(owner))"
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

  private static func isConfirmedMissingDirectory(_ error: any Error) -> Bool {
    let nsError = error as NSError
    if nsError.domain == NSCocoaErrorDomain && nsError.code == NSFileReadNoSuchFileError {
      return true
    }
    if nsError.domain == NSPOSIXErrorDomain && nsError.code == Int(ENOENT) {
      return true
    }
    if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? NSError {
      return isConfirmedMissingDirectory(underlying)
    }
    return false
  }

  @discardableResult
  private func deleteSnapshot(at url: URL) -> Bool {
    do {
      if let removeFile {
        try removeFile(url)
      } else {
        try FileManager.default.removeItem(at: url)
      }
      return true
    } catch {
      return false
    }
  }

  private func decodeSnapshot(at url: URL) -> CachedSnapshot? {
    guard let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(CachedSnapshot.self, from: data)
  }

  @discardableResult
  private func writeSnapshot(_ snapshot: CachedSnapshot, to url: URL, isPrivate: Bool) -> Bool {
    do {
      try prepareDirectory()
      let data = try JSONEncoder().encode(snapshot)
      let options: Data.WritingOptions =
        isPrivate
        ? [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        : [.atomic]
      if let writeData {
        try writeData(data, url, options)
      } else {
        try data.write(to: url, options: options)
      }
      return true
    } catch {
      // Cache persistence is best-effort and must never fail user actions.
      return false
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
