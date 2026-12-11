import SwiftUI

struct AccountPresentationScope: Equatable, Sendable {
  let owner: String
  let epoch: UUID
  let privateViewGeneration: UInt64

  init(owner: String, epoch: UUID, privateViewGeneration: UInt64 = 0) {
    self.owner = owner
    self.epoch = epoch
    self.privateViewGeneration = privateViewGeneration
  }

  func matches(
    owner currentOwner: String?,
    epoch currentEpoch: UUID,
    privateViewGeneration currentGeneration: UInt64 = 0
  ) -> Bool {
    owner == currentOwner
      && epoch == currentEpoch
      && privateViewGeneration == currentGeneration
  }
}

struct QueuedPlaceLink: Equatable, Sendable {
  let link: PlaceLink
  /// `nil` for external Universal Links / custom URLs (public-first, survives guest/expired 401);
  /// set for account-scoped navigation (e.g. My Submissions) so logout/switch discards it.
  let ownerPublicId: String?

  func survivesIdentityChange(currentOwner: String?) -> Bool {
    guard let ownerPublicId else { return true }
    return ownerPublicId == currentOwner
  }
}

enum MapModal: Identifiable {
  case account(AccountDestination)
  case share(PlacePresentation, scope: AccountPresentationScope? = nil)
  case cluster([PlacePresentation])
  case contribution(editID: Int64? = nil)
  case settings(SettingsDestination)
  case settingsHome
  case mapAppearance(GeoPoint?)
  case link(QueuedPlaceLink)
  case report(PlacePresentation)

  var id: String {
    switch self {
    case .account: "account"
    case .share(let place, _): "share-\(place.id)"
    case .cluster(let places): "cluster-\(places.map(\.id).joined(separator: "-"))"
    case .contribution(let id): "contribution-\(id.map(String.init) ?? "new")"
    case .settingsHome: "settings-home"
    case .settings(let destination): "settings-\(destination.rawValue)"
    case .mapAppearance: "map-appearance"
    case .link(let pending): "link-\(pending.link.id)"
    case .report(let place): "report-\(place.id)"
    }
  }
}

struct PendingNavigation {
  let place: PlacePresentation
  let apps: [NavigationApp]
  var scope: AccountPresentationScope? = nil
}

enum ContributionIntent {
  case create
  case edit(Int64)
}

struct MapBannerFailure: Hashable, Sendable {
  enum Source: Hashable, Sendable {
    case accountDetail
    case storeDetail
    case results
    case viewport
  }

  let source: Source
  let failure: PlaceFailure
}

/// Decides which failure (if any) should be surfaced in the floating top error notice,
/// suppressing ONLY the specific failure source already rendered inline and skipping
/// failures the user explicitly dismissed until their source state changes.
enum MapErrorPresentation {
  static func bannerFailure(
    accountDetail: PlaceStore.LoadState,
    storeDetail: PlaceStore.LoadState,
    results: PlaceStore.LoadState,
    viewport: PlaceStore.LoadState,
    hasSelectedPlace: Bool,
    usingAccountDetail: Bool,
    hasBrowse: Bool,
    showingBookmarks: Bool,
    selectingLocation: Bool,
    usesSidebar: Bool,
    sidebarContentVisible: Bool,
    detent: MapPanelDetent,
    dismissed: Set<MapBannerFailure> = []
  ) -> MapBannerFailure? {
    let inlinePanelVisible =
      !selectingLocation && (usesSidebar ? sidebarContentVisible : detent != .collapsed)
    let inlineSource: MapBannerFailure.Source?
    if inlinePanelVisible {
      if hasSelectedPlace {
        inlineSource = usingAccountDetail ? .accountDetail : .storeDetail
      } else if showingBookmarks {
        // Bookmarks renders `AccountPlacesView`, not viewport/results/detail load status.
        inlineSource = nil
      } else if hasBrowse {
        inlineSource = .results
      } else {
        inlineSource = .viewport
      }
    } else {
      inlineSource = nil
    }

    let candidates: [(MapBannerFailure.Source, PlaceStore.LoadState)] = [
      (.accountDetail, accountDetail),
      (.storeDetail, storeDetail),
      (.results, results),
      (.viewport, viewport),
    ]
    for (source, state) in candidates where source != inlineSource {
      if case .failed(let failure) = state {
        let candidate = MapBannerFailure(source: source, failure: failure)
        if !dismissed.contains(candidate) {
          return candidate
        }
      }
    }
    return nil
  }

  /// Retains only dismissed entries whose source is still in that exact failure state,
  /// so unrelated load-state transitions never re-open a dismissed banner while retrying
  /// the dismissed source cleanly resets it.
  static func pruneDismissed(
    _ dismissed: Set<MapBannerFailure>,
    accountDetail: PlaceStore.LoadState,
    storeDetail: PlaceStore.LoadState,
    results: PlaceStore.LoadState,
    viewport: PlaceStore.LoadState
  ) -> Set<MapBannerFailure> {
    dismissed.filter { item in
      let currentState: PlaceStore.LoadState =
        switch item.source {
        case .accountDetail: accountDetail
        case .storeDetail: storeDetail
        case .results: results
        case .viewport: viewport
        }
      return currentState == .failed(item.failure)
    }
  }
}

enum MapLinkDisposition: Equatable {
  case openNow(PlaceLink)
  case dismissAndQueue(PlaceLink)
  case queueWhileDismissing(PlaceLink)
  case error

  static func evaluate(
    url: URL,
    modal: MapModal?,
    selectingLocation: Bool,
    isModalPresented: Bool = true,
    isDismissingModal: Bool = false
  ) -> MapLinkDisposition {
    guard let link = PlaceLink(url: url), !selectingLocation else {
      return .error
    }
    if isDismissingModal {
      return .queueWhileDismissing(link)
    }
    guard let modal else {
      return .openNow(link)
    }
    switch modal {
    case .link, .share, .cluster, .mapAppearance,
      .settings(.language), .settings(.searchType), .settings(.source), .settings(.about):
      // If SwiftUI has not yet presented the pending modal, replace it in-place rather
      // than toggling modal -> nil (which could coalesce without firing `onDismiss`).
      return isModalPresented ? .dismissAndQueue(link) : .openNow(link)
    case .settings(.range), .settingsHome, .account, .contribution, .report:
      return .error
    }
  }
}

struct MapLocationPickerOverlay: View {
  let layout: PanelLayout
  let voiceOverEnabled: Bool
  let screenCenter: GeoPoint?
  let onCancel: () -> Void
  let onLocate: () -> Void
  let onPickCenter: (GeoPoint) -> Void

  var body: some View {
    VStack {
      HStack {
        Button("Cancel", action: onCancel)
          .lycorisGlassButtonStyle().controlSize(.large)
          .accessibilityIdentifier("contribution.cancel-location")
        Spacer()
        Button("Current location", systemImage: "location", action: onLocate)
          .lycorisGlassButtonStyle().controlSize(.large).labelStyle(.iconOnly)
      }
      Spacer()
      VStack(spacing: 12) {
        Text("Tap the map to choose a location.")
          .multilineTextAlignment(.center)
          .accessibilityIdentifier("contribution.pick-location")
        if voiceOverEnabled {
          Button("Select map center") {
            if let screenCenter { onPickCenter(screenCenter) }
          }
          .disabled(screenCenter == nil)
        }
      }
      .padding().frame(maxWidth: .infinity).background(
        .regularMaterial, in: .rect(cornerRadius: 26))
    }
    .padding(.horizontal).padding(.top, layout.topInset + 8)
    .padding(.bottom, max(layout.bottomInset, 16))
    .frame(width: layout.viewport.width, height: layout.viewport.height)
  }
}

struct MapErrorNotice: View {
  let failure: PlaceFailure
  let onRetry: () -> Void
  let onDismiss: () -> Void

  var body: some View {
    HStack(alignment: .top, spacing: 8) {
      VStack(alignment: .leading, spacing: 2) {
        Text(failure.message)
          .font(.subheadline)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.top, 10)
        if failure.isRetryable {
          Button(action: onRetry) {
            Text("Try again")
              .font(.subheadline.weight(.medium))
              .foregroundStyle(Color.accentColor)
              .frame(minWidth: 44, minHeight: 44, alignment: .leading)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
        }
      }
      Button(action: onDismiss) {
        Image(systemName: "xmark")
          .font(.body.weight(.medium))
          .frame(width: 44, height: 44)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Close")
    }
    .padding(.leading, 16)
    .padding(.trailing, 4)
    .padding(.top, 6)
    .padding(.bottom, failure.isRetryable ? 6 : 16)
    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 20))
    .accessibilityIdentifier("places.error-notice")
  }
}

struct ClusterPlacesSheet: View {
  let places: [PlacePresentation]
  let language: AppLanguage
  let onSelect: (PlacePresentation) -> Void
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      List(places) { place in
        PlaceRow(place: place) {
          onSelect(place)
        }
        .listRowInsets(EdgeInsets())
      }
      .listStyle(.plain)
      .navigationTitle(
        String(format: String(appLocalized: "%lld places", language: language), Int64(places.count))
      )
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button("Close") { dismiss() }
        }
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }
}

extension MapPanelDetent {
  var accessibilityName: Text {
    switch self {
    case .collapsed: Text("Collapsed")
    case .nearby: Text("Nearby")
    case .expanded: Text("Expanded")
    }
  }
}
