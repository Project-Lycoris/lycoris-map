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
    let savedSeq: UInt64?
    let markers: [Marker]

    init(savedAt: Date, savedSeq: UInt64? = nil, markers: [Marker]) {
      self.savedAt = savedAt
      self.savedSeq = savedSeq
      self.markers = markers
    }
  }

  private struct ScopedPrivateClear: Codable, Equatable {
    let clearSeq: UInt64
    let preservedOwnerKey: String?
  }

  private struct PersistedEvictionState: Codable {
    var nextSeq: UInt64 = 0
    /// Per `(origin, owner)` map of `markerID -> evictionSeq`.
    /// Any snapshot with `(savedSeq ?? 0) <= evictionSeq` suppresses `markerID`,
    /// while a fresher authoritative snapshot written at `savedSeq > evictionSeq` restores it
    /// ONLY for that refreshed language without un-suppressing stale sibling language snapshots.
    var privateEvictions: [String: [Int64: UInt64]] = [:]
    /// Per `origin` map of `markerID -> evictionSeq` for confirmed public 404s.
    var publicEvictions: [String: [Int64: UInt64]] = [:]
    /// Monotonic watermark persisted BEFORE deleting private snapshots in `clearPrivateData()`.
    /// Any private snapshot with `(savedSeq ?? 0) <= privateClearSeq` is suppressed and retried
    /// for deletion on read until cleanup succeeds, even across relaunches or re-login.
    var privateClearSeq: UInt64? = nil
    /// Scoped watermarks persisted BEFORE deleting other owners' snapshots in
    /// `clearPrivateData(exceptOwner:origin:)`. Any snapshot whose `ownerKey != preservedOwnerKey`
    /// and `(savedSeq ?? 0) <= clearSeq` stays suppressed until deletion succeeds.
    var scopedPrivateClears: [ScopedPrivateClear]? = nil
  }

  private let directory: URL
  private let maxPublicMarkers: Int
  private let evictionDefaultsKey: String
  private var publicGeneration = UUID()
  private var publicEvictionClock: UInt64 = 0
  private var publicEvictions: [String: UInt64] = [:]
  private var privateGeneration = UUID()
  private var evictionState: PersistedEvictionState
  private var beforePublicReadHook: (@Sendable () async -> Void)?
  private var beforeFavoritesReadHook: (@Sendable () async -> Void)?
  private var beforeRemoveFavoriteHook: (@Sendable () async -> Void)?
  private let writeData: (@Sendable (Data, URL, Data.WritingOptions) throws -> Void)?
  private let removeFile: (@Sendable (URL) throws -> Void)?

  static let defaultEvictionDefaultsKey = "com.lycoris.maps.offline-cache.evictions-v2"

  init(
    directory: URL? = nil,
    evictionDefaultsKey: String? = nil,
    maxPublicMarkers: Int = 2_000,
    beforePublicReadHook: (@Sendable () async -> Void)? = nil,
    beforeFavoritesReadHook: (@Sendable () async -> Void)? = nil,
    beforeRemoveFavoriteHook: (@Sendable () async -> Void)? = nil,
    writeData: (@Sendable (Data, URL, Data.WritingOptions) throws -> Void)? = nil,
    removeFile: (@Sendable (URL) throws -> Void)? = nil
  ) {
    let resolvedDirectory =
      directory
      ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
      .appendingPathComponent("LycorisOfflineCache", isDirectory: true)
    self.directory = resolvedDirectory
    self.maxPublicMarkers = max(1, maxPublicMarkers)
    // Production uses a fixed container-path-independent UserDefaults key so eviction maps
    // survive iOS app-update container UUID relocations; custom test directories remain isolated.
    let defaultsKey =
      evictionDefaultsKey
      ?? (directory == nil
        ? Self.defaultEvictionDefaultsKey
        : "\(Self.defaultEvictionDefaultsKey).\(Self.hashKey(resolvedDirectory.standardizedFileURL.path))")
    self.evictionDefaultsKey = defaultsKey
    self.evictionState = Self.loadPersistedEvictionState(forKey: defaultsKey)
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
    _ markers: [Marker], replacingBounds: [MarkerBounds] = [],
    origin: URL, language: String, generation: UUID? = nil
  ) {
    if let generation, generation != publicGeneration { return }
    let publicOnly = markers.filter { marker in
      guard marker.id > 0, marker.point != nil else { return false }
      if marker.isPublic == false { return false }
      if let status = marker.reviewStatus, status != "APPROVED" { return false }
      return true
    }
    guard !publicOnly.isEmpty || !replacingBounds.isEmpty else { return }
    let file = publicFileURL(origin: origin, language: language)
    let originKey = Self.hashKey(origin.absoluteString)
    let evictedMap = evictionState.publicEvictions[originKey] ?? [:]
    var merged: [Marker] = publicOnly
    var seen = Set(publicOnly.map(\.id))
    if let existingSnapshot = decodeSnapshot(at: file) {
      let existingSeq = existingSnapshot.savedSeq ?? 0
      for marker in existingSnapshot.markers {
        if let evictedAt = evictedMap[marker.id], existingSeq <= evictedAt { continue }
        if !replacingBounds.isEmpty,
          replacingBounds.contains(where: { $0.contains(latitude: marker.lat, longitude: marker.lng) })
        {
          // Authoritative refresh for `replacingBounds` already supplied all live markers inside it.
          continue
        }
        if seen.insert(marker.id).inserted {
          merged.append(marker)
        }
      }
    }
    if merged.count > maxPublicMarkers {
      merged = Array(merged.prefix(maxPublicMarkers))
    }
    let writeSeq = nextSequenceNumber()
    _ = writeSnapshot(
      CachedSnapshot(savedAt: Date(), savedSeq: writeSeq, markers: merged),
      to: file, isPrivate: false)
  }

  func loadPublicMarkers(in bounds: [MarkerBounds], origin: URL, language: String) -> [Marker] {
    let file = publicFileURL(origin: origin, language: language)
    guard let snapshot = decodeSnapshot(at: file) else { return [] }
    let evictedMap = evictionState.publicEvictions[Self.hashKey(origin.absoluteString)] ?? [:]
    let snapshotSeq = snapshot.savedSeq ?? 0
    let visible =
      evictedMap.isEmpty
      ? snapshot.markers
      : snapshot.markers.filter { marker in
        guard let evictedAt = evictedMap[marker.id] else { return true }
        return snapshotSeq > evictedAt
      }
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
    let file = publicFileURL(origin: origin, language: language)
    guard let snapshot = decodeSnapshot(at: file) else { return nil }
    let snapshotSeq = snapshot.savedSeq ?? 0
    if let evictedAt = evictionState.publicEvictions[Self.hashKey(origin.absoluteString)]?[id],
      snapshotSeq <= evictedAt
    {
      return nil
    }
    return snapshot.markers.first { $0.id == id }
  }

  func removePublicMarker(id: Int64, origin: URL) {
    publicGeneration = UUID()
    publicEvictionClock &+= 1
    publicEvictions[evictionKey(id: id, origin: origin)] = publicEvictionClock
    let originKey = Self.hashKey(origin.absoluteString)
    // Persist the tombstone outside the cache directory BEFORE filesystem work so a relaunch
    // after traversal denial or failed deletion can never reopen a revoked public marker.
    let evictSeq = nextSequenceNumber()
    evictionState.publicEvictions[originKey, default: [:]][id] = evictSeq
    persistEvictionState()
    if publicEvictions.count > 1024 {
      let cutoff = publicEvictionClock > 512 ? publicEvictionClock - 512 : 0
      publicEvictions = publicEvictions.filter { $0.value > cutoff }
    }
    let prefix = "public_viewport_\(originKey)_"
    let files: [URL]
    do {
      files = try FileManager.default.contentsOfDirectory(
        at: directory, includingPropertiesForKeys: nil)
    } catch {
      if Self.isConfirmedMissingDirectory(error) {
        prunePublicTombstone(id: id, originKey: originKey, expectedSeq: evictSeq)
      }
      return
    }
    var allCleaned = true
    for file in files where file.lastPathComponent.hasPrefix(prefix) && file.pathExtension == "json" {
      guard let snapshot = decodeSnapshot(at: file) else {
        // Delete unreadable/corrupt snapshots rather than skipping and letting a revoked marker
        // reappear if the file becomes readable after relaunch.
        if !deleteSnapshot(at: file) { allCleaned = false }
        continue
      }
      let filtered = snapshot.markers.filter { $0.id != id }
      if filtered.count != snapshot.markers.count {
        if filtered.isEmpty
          || !writeSnapshot(
            CachedSnapshot(
              savedAt: snapshot.savedAt, savedSeq: snapshot.savedSeq, markers: filtered),
            to: file, isPrivate: false)
        {
          if !deleteSnapshot(at: file) { allCleaned = false }
        }
      }
    }
    if allCleaned {
      prunePublicTombstone(id: id, originKey: originKey, expectedSeq: evictSeq)
    }
  }

  /// Removes all cached public viewport snapshots for `origin` (e.g. after account deletion
  /// so preserved community places re-fetch anonymized `[deleted]` attribution from the server).
  func clearPublicData(origin: URL) {
    publicGeneration = UUID()
    let originKey = Self.hashKey(origin.absoluteString)
    let prefix = "public_viewport_\(originKey)_"
    guard
      let files = try? FileManager.default.contentsOfDirectory(
        at: directory, includingPropertiesForKeys: nil)
    else { return }
    for file in files where file.lastPathComponent.hasPrefix(prefix) && file.pathExtension == "json" {
      _ = deleteSnapshot(at: file)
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
    let writeSeq = nextSequenceNumber()
    // Writing a fresher language snapshot gets a strictly higher `savedSeq` so THIS language
    // immediately shows restored markers while any older uncleaned sibling language snapshot
    // (with `savedSeq <= evictedSeq`) stays suppressed, including across relaunches.
    _ = writeSnapshot(
      CachedSnapshot(savedAt: Date(), savedSeq: writeSeq, markers: markers),
      to: file, isPrivate: true)
  }

  func loadFavorites(
    origin: URL, owner: String, language: String,
    isAuthorized: (@Sendable () -> Bool)? = nil
  ) async -> [Marker]? {
    if let hook = beforeFavoritesReadHook { await hook() }
    guard !owner.isEmpty else { return nil }
    if let isAuthorized, !isAuthorized() { return nil }
    let file = favoritesFileURL(origin: origin, owner: owner, language: language)
    guard let snapshot = decodeSnapshot(at: file) else { return nil }
    let ownerKey = privateOwnerKey(origin: origin, owner: owner)
    let snapshotSeq = snapshot.savedSeq ?? 0
    if isPrivateSnapshotCleared(ownerKey: ownerKey, snapshotSeq: snapshotSeq) {
      // Pre-expiry/pre-switch snapshot whose earlier deletion failed: suppress and clean up.
      _ = deleteSnapshot(at: file)
      return nil
    }
    let evictedMap = evictionState.privateEvictions[ownerKey] ?? [:]
    guard !evictedMap.isEmpty else { return snapshot.markers }
    return snapshot.markers.filter { marker in
      guard let evictedAt = evictedMap[marker.id] else { return true }
      return snapshotSeq > evictedAt
    }
  }

  func removeFavorite(
    id: Int64, origin: URL, owner: String,
    isAuthorized: (@Sendable () -> Bool)? = nil
  ) async {
    if let hook = beforeRemoveFavoriteHook { await hook() }
    guard !owner.isEmpty else { return }
    privateGeneration = UUID()
    let ownerKey = privateOwnerKey(origin: origin, owner: owner)
    // Persist the tombstone outside the cache directory BEFORE filesystem work so a relaunch
    // after traversal denial or failed deletion can never resurrect the revoked marker.
    let evictSeq = nextSequenceNumber()
    evictionState.privateEvictions[ownerKey, default: [:]][id] = evictSeq
    persistEvictionState()
    let prefix =
      "favorites_\(Self.hashKey(origin.absoluteString))_\(Self.hashKey(owner))_"
    let files: [URL]
    do {
      files = try FileManager.default.contentsOfDirectory(
        at: directory, includingPropertiesForKeys: nil)
    } catch {
      if Self.isConfirmedMissingDirectory(error) {
        prunePrivateTombstone(id: id, ownerKey: ownerKey, expectedSeq: evictSeq)
      }
      return
    }
    var allCleaned = true
    for file in files where file.lastPathComponent.hasPrefix(prefix) && file.pathExtension == "json" {
      guard isAuthorized?() ?? true else {
        // Without offline private-cache permission (e.g. .liveOnly or expired session),
        // evict the snapshot wholesale without reading or rewriting its private contents.
        if !deleteSnapshot(at: file) { allCleaned = false }
        continue
      }
      guard let snapshot = decodeSnapshot(at: file) else {
        // Delete unreadable/corrupt snapshots rather than skipping and letting a revoked marker
        // reappear if the file becomes readable after relaunch.
        if !deleteSnapshot(at: file) { allCleaned = false }
        continue
      }
      let filtered = snapshot.markers.filter { $0.id != id }
      if filtered.count != snapshot.markers.count {
        guard isAuthorized?() ?? true else {
          if !deleteSnapshot(at: file) { allCleaned = false }
          continue
        }
        if filtered.isEmpty
          || !writeSnapshot(
            CachedSnapshot(
              savedAt: snapshot.savedAt, savedSeq: snapshot.savedSeq, markers: filtered),
            to: file, isPrivate: true)
        {
          // If atomic rewrite fails (e.g. disk full) or becomes empty, remove the snapshot file
          // rather than leaving the revoked private marker readable on disk.
          if !deleteSnapshot(at: file) { allCleaned = false }
        }
      }
    }
    if allCleaned {
      prunePrivateTombstone(id: id, ownerKey: ownerKey, expectedSeq: evictSeq)
    }
  }

  /// Immediately invalidates any in-flight private writes, persists a durable wipe watermark
  /// BEFORE touching the filesystem, and removes every private cache file.
  /// Retains persisted wipe watermarks and eviction tombstones unless absence is confirmed or
  /// every file deletes cleanly, so failed expiry wipes can never leave pre-expiry snapshots readable.
  func clearPrivateData() {
    privateGeneration = UUID()
    let clearSeq = nextSequenceNumber()
    evictionState.privateClearSeq = clearSeq
    evictionState.scopedPrivateClears = nil
    persistEvictionState()
    let files: [URL]
    do {
      files = try FileManager.default.contentsOfDirectory(
        at: directory, includingPropertiesForKeys: nil)
    } catch {
      if Self.isConfirmedMissingDirectory(error) {
        evictionState.privateEvictions.removeAll()
        evictionState.privateClearSeq = nil
        evictionState.scopedPrivateClears = nil
        persistEvictionState()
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
      evictionState.privateEvictions.removeAll()
      evictionState.privateClearSeq = nil
      evictionState.scopedPrivateClears = nil
      persistEvictionState()
    }
  }

  /// Prunes private cache files belonging to any other owner or origin while preserving
  /// `owner`'s cached favorites on cold-start session restoration.
  /// Persists a scoped invalidation watermark BEFORE filesystem work and retains it until
  /// absence is confirmed or every target file deletes cleanly.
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
    let clearSeq = nextSequenceNumber()
    var scoped = evictionState.scopedPrivateClears ?? []
    scoped.removeAll { $0.preservedOwnerKey == keepOwnerKey }
    scoped.append(ScopedPrivateClear(clearSeq: clearSeq, preservedOwnerKey: keepOwnerKey))
    evictionState.scopedPrivateClears = scoped
    persistEvictionState()
    let files: [URL]
    do {
      files = try FileManager.default.contentsOfDirectory(
        at: directory, includingPropertiesForKeys: nil)
    } catch {
      if Self.isConfirmedMissingDirectory(error) {
        pruneScopedPrivateState(keepOwnerKey: keepOwnerKey)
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
      pruneScopedPrivateState(keepOwnerKey: keepOwnerKey)
    }
  }

  private func isPrivateSnapshotCleared(ownerKey: String, snapshotSeq: UInt64) -> Bool {
    if let globalClear = evictionState.privateClearSeq, snapshotSeq <= globalClear {
      return true
    }
    if let scoped = evictionState.scopedPrivateClears {
      for entry in scoped where entry.preservedOwnerKey != ownerKey && snapshotSeq <= entry.clearSeq
      {
        return true
      }
    }
    return false
  }

  private func pruneScopedPrivateState(keepOwnerKey: String?) {
    if let keepOwnerKey {
      evictionState.privateEvictions = evictionState.privateEvictions.filter {
        $0.key == keepOwnerKey
      }
    } else {
      evictionState.privateEvictions.removeAll()
    }
    if var scoped = evictionState.scopedPrivateClears {
      scoped.removeAll { $0.preservedOwnerKey == keepOwnerKey }
      evictionState.scopedPrivateClears = scoped.isEmpty ? nil : scoped
    }
    persistEvictionState()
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

  private func nextSequenceNumber() -> UInt64 {
    evictionState.nextSeq &+= 1
    if evictionState.nextSeq == 0 { evictionState.nextSeq = 1 }
    persistEvictionState()
    return evictionState.nextSeq
  }

  private func prunePrivateTombstone(id: Int64, ownerKey: String, expectedSeq: UInt64) {
    if evictionState.privateEvictions[ownerKey]?[id] == expectedSeq {
      evictionState.privateEvictions[ownerKey]?.removeValue(forKey: id)
      if evictionState.privateEvictions[ownerKey]?.isEmpty == true {
        evictionState.privateEvictions.removeValue(forKey: ownerKey)
      }
      persistEvictionState()
    }
  }

  private func prunePublicTombstone(id: Int64, originKey: String, expectedSeq: UInt64) {
    if evictionState.publicEvictions[originKey]?[id] == expectedSeq {
      evictionState.publicEvictions[originKey]?.removeValue(forKey: id)
      if evictionState.publicEvictions[originKey]?.isEmpty == true {
        evictionState.publicEvictions.removeValue(forKey: originKey)
      }
      persistEvictionState()
    }
  }

  private func persistEvictionState() {
    if evictionState.privateEvictions.isEmpty
      && evictionState.publicEvictions.isEmpty
      && evictionState.privateClearSeq == nil
      && (evictionState.scopedPrivateClears?.isEmpty ?? true)
      && evictionState.nextSeq == 0
    {
      UserDefaults.standard.removeObject(forKey: evictionDefaultsKey)
    } else if let data = try? JSONEncoder().encode(evictionState) {
      UserDefaults.standard.set(data, forKey: evictionDefaultsKey)
    }
  }

  private static func loadPersistedEvictionState(forKey key: String) -> PersistedEvictionState {
    guard let data = UserDefaults.standard.data(forKey: key),
      let decoded = try? JSONDecoder().decode(PersistedEvictionState.self, from: data)
    else { return PersistedEvictionState() }
    return decoded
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
