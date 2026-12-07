import CryptoKit
import Foundation
import UIKit

enum PlaceImageVariant: String, Sendable {
  case thumb
  case detail
  case original
}

/// Memory + bounded public-only disk cache for approved public marker photos.
/// Private/authenticated images NEVER enter this cache or disk store.
actor PlaceImageCache {
  static let shared = PlaceImageCache()

  private let memory: NSCache<NSString, UIImage>
  private let directory: URL
  private let maxDiskBytes: Int
  let session: URLSession

  init(
    directory: URL? = nil,
    maxDiskBytes: Int = 64 * 1024 * 1024,
    session: URLSession? = nil
  ) {
    let cache = NSCache<NSString, UIImage>()
    cache.countLimit = 80
    cache.totalCostLimit = 48 * 1024 * 1024
    self.memory = cache
    self.directory =
      directory
      ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
      .appendingPathComponent("LycorisImageCache", isDirectory: true)
    self.maxDiskBytes = max(1, maxDiskBytes)
    if let session {
      self.session = session
    } else {
      let configuration = URLSessionConfiguration.ephemeral
      configuration.httpShouldSetCookies = false
      configuration.httpCookieStorage = nil
      configuration.urlCredentialStorage = nil
      configuration.urlCache = nil
      configuration.timeoutIntervalForRequest = 15
      configuration.timeoutIntervalForResource = 30
      self.session = URLSession(configuration: configuration)
    }
  }

  func load(url: URL, fallbackURL: URL? = nil) async throws -> UIImage {
    let key = cacheKey(for: url)
    if let hit = memory.object(forKey: key as NSString) {
      return hit
    }
    if let diskImage = readDisk(forKey: key) {
      storeMemory(diskImage, forKey: key)
      return diskImage
    }
    do {
      let data = try await fetchImageData(from: url)
      guard let image = UIImage(data: data) else { throw PlaceFailure.invalidResponse }
      storeMemory(image, forKey: key)
      writeDisk(data, forKey: key)
      return image
    } catch {
      if Task.isCancelled || error is CancellationError { throw error }
      guard let fallbackURL, fallbackURL != url else { throw error }
      let fallbackKey = cacheKey(for: fallbackURL)
      if let hit = memory.object(forKey: fallbackKey as NSString) {
        storeMemory(hit, forKey: key)
        return hit
      }
      if let diskData = readDiskData(forKey: fallbackKey), let diskImage = UIImage(data: diskData) {
        storeMemory(diskImage, forKey: fallbackKey)
        storeMemory(diskImage, forKey: key)
        writeDisk(diskData, forKey: key)
        return diskImage
      }
      let data = try await fetchImageData(from: fallbackURL)
      guard let image = UIImage(data: data) else { throw PlaceFailure.invalidResponse }
      storeMemory(image, forKey: fallbackKey)
      storeMemory(image, forKey: key)
      writeDisk(data, forKey: fallbackKey)
      writeDisk(data, forKey: key)
      return image
    }
  }

  func clearAll() {
    memory.removeAllObjects()
    try? FileManager.default.removeItem(at: directory)
  }

  private func fetchImageData(from url: URL) async throws -> Data {
    let (data, response) = try await session.data(from: url)
    try Task.checkCancellation()
    guard (response as? HTTPURLResponse)?.statusCode == 200, !data.isEmpty else {
      throw PlaceFailure.invalidResponse
    }
    return data
  }

  private func storeMemory(_ image: UIImage, forKey key: String) {
    let cost = Int(image.size.width * image.size.height * image.scale * image.scale * 4)
    memory.setObject(image, forKey: key as NSString, cost: max(1, cost))
  }

  private func diskURL(forKey key: String) -> URL {
    directory.appendingPathComponent("\(key).img")
  }

  private func readDiskData(forKey key: String) -> Data? {
    let url = diskURL(forKey: key)
    guard let data = try? Data(contentsOf: url), !data.isEmpty else { return nil }
    try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
    return data
  }

  private func readDisk(forKey key: String) -> UIImage? {
    guard let data = readDiskData(forKey: key) else { return nil }
    return UIImage(data: data)
  }

  private func writeDisk(_ data: Data, forKey key: String) {
    guard data.count <= maxDiskBytes else { return }
    do {
      if !FileManager.default.fileExists(atPath: directory.path) {
        try FileManager.default.createDirectory(
          at: directory, withIntermediateDirectories: true,
          attributes: [.posixPermissions: 0o700])
        var location = directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? location.setResourceValues(values)
      }
      try data.write(to: diskURL(forKey: key), options: [.atomic])
      evictIfNeeded()
    } catch {
      // Best-effort cache write.
    }
  }

  private func evictIfNeeded() {
    let keys: [URLResourceKey] = [.fileSizeKey, .contentModificationDateKey]
    guard let files = try? FileManager.default.contentsOfDirectory(
      at: directory, includingPropertiesForKeys: keys)
    else { return }
    var entries: [(url: URL, size: Int, date: Date)] = []
    var total = 0
    for url in files {
      guard let values = try? url.resourceValues(forKeys: Set(keys)),
        let size = values.fileSize
      else { continue }
      total += size
      entries.append((url, size, values.contentModificationDate ?? .distantPast))
    }
    guard total > maxDiskBytes else { return }
    entries.sort { $0.date < $1.date }
    for entry in entries {
      try? FileManager.default.removeItem(at: entry.url)
      total -= entry.size
      if total <= maxDiskBytes { break }
    }
  }

  private func cacheKey(for url: URL) -> String {
    let digest = SHA256.hash(data: Data(url.absoluteString.utf8))
    return digest.map { String(format: "%02x", $0) }.joined()
  }
}
