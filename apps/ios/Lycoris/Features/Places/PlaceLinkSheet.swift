import SwiftUI

enum PlaceLinkAccess: Equatable, Sendable {
  case publicPlace(cachedFailure: PlaceFailure?, evictionVersion: UInt64 = 0)
  case authenticated(owner: String, epoch: UUID, evictionVersion: UInt64 = 0)
  case offlineFavorite(owner: String, epoch: UUID)
}

enum PlaceLinkResolution: Equatable, Sendable {
  case opened(Marker, access: PlaceLinkAccess)
  case failed(PlaceFailure)
  case cancelled
}

@MainActor
enum PlaceLinkResolver {
  static func resolve(
    link: PlaceLink,
    account: AccountStore,
    markerAPI: any MarkerServing = MarkerAPI.linkLookup(),
    offlineCache: OfflinePlaceCache? = .shared,
    publicEvictionVersion: ((Int64) -> UInt64)? = nil,
    onPublicMarkerUnavailable: ((Int64) -> Void)? = nil
  ) async -> PlaceLinkResolution {
    let language = account.language
    let startStoreEviction = publicEvictionVersion?(link.id) ?? 0
    let publicCacheGeneration = await offlineCache?.currentPublicGeneration()
    let startCacheEvictionClock = await offlineCache?.currentPublicEvictionClock() ?? 0
    do {
      // Public links do not require login and never send session cookies.
      let marker = try await markerAPI.detail(id: link.id, language: language)
      try Task.checkCancellation()
      // Reject a stale public 200 if a newer confirmed 404 evicted this marker while in flight.
      if await isPublicMarkerEvicted(
        id: link.id, origin: markerAPI.baseURL, offlineCache: offlineCache,
        publicEvictionVersion: publicEvictionVersion, startStoreEviction: startStoreEviction,
        startCacheEvictionClock: startCacheEvictionClock)
      {
        return .failed(.unavailable)
      }
      if let offlineCache, let origin = markerAPI.baseURL {
        await offlineCache.savePublicMarkers(
          [marker], origin: origin, language: language, generation: publicCacheGeneration)
      }
      if Task.isCancelled { return .cancelled }
      // Re-check after awaiting the disk write in case a 404 ran during suspension.
      if await isPublicMarkerEvicted(
        id: link.id, origin: markerAPI.baseURL, offlineCache: offlineCache,
        publicEvictionVersion: publicEvictionVersion, startStoreEviction: startStoreEviction,
        startCacheEvictionClock: startCacheEvictionClock)
      {
        return .failed(.unavailable)
      }
      return .opened(
        marker, access: .publicPlace(cachedFailure: nil, evictionVersion: startStoreEviction))
    } catch {
      if Task.isCancelled || error is CancellationError { return .cancelled }
      let initialFailure = mapFailure(error)

      if initialFailure == .network || initialFailure == .timeout {
        if let cached = await resolveOffline(
          link: link, account: account, markerOrigin: markerAPI.baseURL,
          offlineCache: offlineCache, transportFailure: initialFailure,
          publicEvictionVersion: publicEvictionVersion,
          startStoreEviction: startStoreEviction,
          startCacheEvictionClock: startCacheEvictionClock)
        {
          return cached
        }
        return Task.isCancelled ? .cancelled : .failed(initialFailure)
      }

      guard initialFailure == .unavailable else {
        return .failed(initialFailure)
      }

      // Confirmed public 404: invalidate in-memory public state/in-flight reads AND evict
      // any stale public cached copy across all languages before any private lookup.
      onPublicMarkerUnavailable?(link.id)
      if let offlineCache, let origin = markerAPI.baseURL {
        await offlineCache.removePublicMarker(id: link.id, origin: origin)
      }
      if Task.isCancelled { return .cancelled }

      // A cold launch can already be restoring the session; wait before deciding whether to restore.
      await account.waitForIdle()
      if Task.isCancelled { return .cancelled }
      if !account.hasVerifiedIdentity {
        await account.restore()
        await account.waitForIdle()
      }
      if Task.isCancelled { return .cancelled }
      guard let owner = account.user?.publicId else {
        // Distinguish a confirmed guest (401 -> hasVerifiedIdentity == true) from a
        // transient identity-check failure (timeout/offline/5xx) so valid private links stay retryable.
        if !account.hasVerifiedIdentity {
          return .failed(account.lastRestoreFailure ?? .network)
        }
        return .failed(.unavailable)
      }
      let token = account.epoch
      let requestLanguage = account.language
      let startAccountEviction = account.markerEvictionVersion(for: link.id)
      let startSuspension = account.currentPrivateViewGeneration
      do {
        let data = try await account.contributionRequest(
          AccountRequest(path: "api/markers/\(link.id)", query: ["lang": requestLanguage]),
          owner: owner, token: token, waitForAccount: true)
        let marker = try JSONDecoder().decode(Marker.self, from: data)
        try Task.checkCancellation()
        guard marker.id == link.id, marker.point != nil else {
          return .failed(.invalidResponse)
        }
        guard account.epoch == token, account.user?.publicId == owner,
          account.currentPrivateViewGeneration == startSuspension
        else {
          return .cancelled
        }
        guard account.markerEvictionVersion(for: link.id) == startAccountEviction else {
          return .failed(.unavailable)
        }
        return .opened(
          marker,
          access: .authenticated(
            owner: owner, epoch: token, evictionVersion: startAccountEviction))
      } catch {
        if Task.isCancelled || error is CancellationError { return .cancelled }
        guard account.epoch == token, account.user?.publicId == owner else {
          return .cancelled
        }
        let failure = mapFailure(error)
        if failure == .unavailable {
          // Confirmed authenticated 404: evict from this owner's in-memory library and
          // per-language favorite snapshots so it can never be reopened offline, while
          // carrying the pre-request suspension generation so a suspended view never reloads.
          await account.removeUnavailableMarker(
            link.id, owner: owner, token: token, expectedPrivateViewGeneration: startSuspension)
        }
        return .failed(failure)
      }
    }
  }

  private static func isPublicMarkerEvicted(
    id: Int64,
    origin: URL?,
    offlineCache: OfflinePlaceCache?,
    publicEvictionVersion: ((Int64) -> UInt64)?,
    startStoreEviction: UInt64,
    startCacheEvictionClock: UInt64
  ) async -> Bool {
    if let publicEvictionVersion, publicEvictionVersion(id) != startStoreEviction {
      return true
    }
    if let offlineCache, let origin {
      return await offlineCache.wasPublicMarkerEvicted(
        id: id, origin: origin, since: startCacheEvictionClock)
    }
    return false
  }

  private static func resolveOffline(
    link: PlaceLink,
    account: AccountStore,
    markerOrigin: URL?,
    offlineCache: OfflinePlaceCache?,
    transportFailure: PlaceFailure,
    publicEvictionVersion: ((Int64) -> UInt64)?,
    startStoreEviction: UInt64,
    startCacheEvictionClock: UInt64
  ) async -> PlaceLinkResolution? {
    let language = account.language
    if let offlineCache, let origin = markerOrigin,
      let cachedPublic = await offlineCache.loadPublicMarker(
        id: link.id, origin: origin, language: language)
    {
      if Task.isCancelled { return .cancelled }
      if await isPublicMarkerEvicted(
        id: link.id, origin: origin, offlineCache: offlineCache,
        publicEvictionVersion: publicEvictionVersion, startStoreEviction: startStoreEviction,
        startCacheEvictionClock: startCacheEvictionClock)
      {
        return .failed(.unavailable)
      }
      return .opened(
        cachedPublic,
        access: .publicPlace(
          cachedFailure: transportFailure, evictionVersion: startStoreEviction))
    }
    if Task.isCancelled { return .cancelled }

    // Wait for any in-flight cold-start restore (or run one once) so offline favorites are available.
    await account.waitForIdle()
    if Task.isCancelled { return .cancelled }
    if account.user == nil && account.offlineCachedOwner == nil && !account.hasChecked {
      await account.restore()
      await account.waitForIdle()
    }
    if Task.isCancelled { return .cancelled }

    // Enforce an unambiguous, locally unexpired session cookie before offline private disclosure.
    guard account.canServeOfflinePrivateSession() else { return nil }

    let token = account.epoch
    if let owner = account.user?.publicId {
      let startAccountEviction = account.markerEvictionVersion(for: link.id)
      // Drain any queued private-cache eviction/write before reading disk so an authenticated 404
      // whose disk removal is still queued can never be reopened from the stale disk snapshot.
      await account.flushPendingCacheOperations()
      guard !Task.isCancelled, account.epoch == token, account.user?.publicId == owner,
        account.canServeOfflinePrivateSession()
      else { return .cancelled }
      guard account.markerEvictionVersion(for: link.id) == startAccountEviction else {
        return .failed(.unavailable)
      }
      if let inMemory = (account.bookmarks + account.created).first(where: { $0.id == link.id }) {
        return .opened(
          inMemory,
          access: .authenticated(
            owner: owner, epoch: token, evictionVersion: startAccountEviction))
      }
      if let offlineCache, let origin = account.baseURL {
        let favorites = await offlineCache.loadFavorites(
          origin: origin, owner: owner, language: account.language,
          isAuthorized: account.offlinePrivateAuthorizer(for: owner))
        guard !Task.isCancelled, account.epoch == token, account.user?.publicId == owner,
          account.canServeOfflinePrivateSession()
        else { return .cancelled }
        if let cachedFavorite = favorites?.first(where: { $0.id == link.id }) {
          guard account.markerEvictionVersion(for: link.id) == startAccountEviction else {
            return .failed(.unavailable)
          }
          return .opened(
            cachedFavorite,
            access: .authenticated(
              owner: owner, epoch: token, evictionVersion: startAccountEviction))
        }
      }
      return nil
    }

    // Read-only offline favorites require a locally unexpired session cookie right now.
    guard let owner = account.revalidateOfflineOwner() else { return nil }
    let offlineToken = account.epoch
    await account.flushPendingCacheOperations()
    guard !Task.isCancelled, account.epoch == offlineToken,
      account.revalidateOfflineOwner() == owner
    else { return .cancelled }
    if let inMemory = account.bookmarks.first(where: { $0.id == link.id }) {
      return .opened(inMemory, access: .offlineFavorite(owner: owner, epoch: offlineToken))
    }
    if let offlineCache, let origin = account.baseURL {
      let favorites = await offlineCache.loadFavorites(
        origin: origin, owner: owner, language: account.language,
        isAuthorized: account.persistedOwnerAuthorizer(for: owner))
      guard !Task.isCancelled, account.epoch == offlineToken,
        account.revalidateOfflineOwner() == owner
      else { return .cancelled }
      if let cachedFavorite = favorites?.first(where: { $0.id == link.id }) {
        return .opened(cachedFavorite, access: .offlineFavorite(owner: owner, epoch: offlineToken))
      }
    }
    return nil
  }

  static func mapFailure(_ error: any Error) -> PlaceFailure {
    if let failure = error as? PlaceFailure { return failure }
    if let response = error as? MarkerRequestFailure { return response.failure }
    if let accountFailure = error as? AccountFailure { return .http(accountFailure.status) }
    if error is DecodingError { return .invalidResponse }
    if let urlError = error as? URLError {
      return urlError.code == .timedOut ? .timeout : .network
    }
    return .requestFailed
  }
}

struct PlaceLinkSheet: View {
  let link: PlaceLink
  let account: AccountStore
  var markerAPI: any MarkerServing = MarkerAPI.linkLookup()
  var offlineCache: OfflinePlaceCache? = .shared
  var publicEvictionVersion: ((Int64) -> UInt64)? = nil
  var onPublicMarkerUnavailable: ((Int64) -> Void)? = nil
  let onOpen: (Marker, PlaceLinkAccess) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var failure: PlaceFailure?
  @State private var attempt = 0

  var body: some View {
    NavigationStack {
      Group {
        if let failure {
          ContentUnavailableView {
            Label("Place unavailable", systemImage: "mappin.slash")
          } description: {
            Text(failure.message)
          } actions: {
            if failure.isRetryable {
              Button("Try again") { attempt += 1 }
            }
          }
        } else {
          ProgressView("Loading places…")
        }
      }
      .navigationTitle("Lycoris Maps").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
      .task(id: attempt) { await load() }
    }
  }

  private func load() async {
    failure = nil
    let result = await PlaceLinkResolver.resolve(
      link: link, account: account, markerAPI: markerAPI, offlineCache: offlineCache,
      publicEvictionVersion: publicEvictionVersion,
      onPublicMarkerUnavailable: onPublicMarkerUnavailable)
    guard !Task.isCancelled else { return }
    switch result {
    case .opened(let marker, let access):
      onOpen(marker, access)
    case .failed(let placeFailure):
      failure = placeFailure
    case .cancelled:
      dismiss()
    }
  }
}
