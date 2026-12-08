import SwiftUI

enum MapModal: Identifiable {
  case account(AccountDestination)
  case share(PlacePresentation)
  case cluster([PlacePresentation])
  case contribution(editID: Int64? = nil)
  case settings(SettingsDestination)
  case settingsHome
  case mapAppearance(GeoPoint?)
  case link(PlaceLink)

  var id: String {
    switch self {
    case .account: "account"
    case .share(let place): "share-\(place.id)"
    case .cluster(let places): "cluster-\(places.map(\.id).joined(separator: "-"))"
    case .contribution(let id): "contribution-\(id.map(String.init) ?? "new")"
    case .settingsHome: "settings-home"
    case .settings(let destination): "settings-\(destination.rawValue)"
    case .mapAppearance: "map-appearance"
    case .link(let link): "link-\(link.id)"
    }
  }
}

struct PendingNavigation {
  let place: PlacePresentation
  let apps: [NavigationApp]
}

enum ContributionIntent {
  case create
  case edit(Int64)
}

/// Decides which failure (if any) should be surfaced in the floating top error notice,
/// avoiding duplicate banners when an inline `PlaceLoadStatus` is already visible.
enum MapErrorPresentation {
  static func rawFailure(
    accountDetail: PlaceStore.LoadState,
    storeDetail: PlaceStore.LoadState,
    results: PlaceStore.LoadState,
    viewport: PlaceStore.LoadState
  ) -> PlaceFailure? {
    for state in [accountDetail, storeDetail, results, viewport] {
      if case .failed(let failure) = state { return failure }
    }
    return nil
  }

  static func bannerFailure(
    accountDetail: PlaceStore.LoadState,
    storeDetail: PlaceStore.LoadState,
    results: PlaceStore.LoadState,
    viewport: PlaceStore.LoadState,
    hasSelectedPlace: Bool,
    hasBrowse: Bool,
    showingBookmarks: Bool,
    usesSidebar: Bool,
    sidebarContentVisible: Bool,
    detent: MapPanelDetent
  ) -> PlaceFailure? {
    let panelVisible = usesSidebar ? sidebarContentVisible : detent != .collapsed
    guard panelVisible else {
      return rawFailure(
        accountDetail: accountDetail, storeDetail: storeDetail, results: results,
        viewport: viewport)
    }
    if hasSelectedPlace {
      // `PlaceDetailView` renders detail load status inline.
      return nil
    }
    if showingBookmarks {
      // Bookmarks list does not show map viewport failures inline.
      if case .failed(let failure) = viewport { return failure }
      return nil
    }
    if hasBrowse {
      // `PlaceResultsView` renders search/nearby load status inline.
      return nil
    }
    // `MapPanelContent` renders viewport failures inline.
    return nil
  }
}

enum MapLinkDisposition: Equatable {
  case openNow(PlaceLink)
  case dismissAndQueue(PlaceLink)
  case error

  static func evaluate(
    url: URL,
    modal: MapModal?,
    selectingLocation: Bool
  ) -> MapLinkDisposition {
    guard let link = PlaceLink(url: url), !selectingLocation else {
      return .error
    }
    guard let modal else {
      return .openNow(link)
    }
    switch modal {
    case .link, .share, .cluster, .settings, .settingsHome, .mapAppearance:
      return .dismissAndQueue(link)
    case .account, .contribution:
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
    HStack(alignment: .top, spacing: 11) {
      VStack(alignment: .leading, spacing: 6) {
        Text(failure.message).font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
        if failure.isRetryable {
          Button("Try again", action: onRetry)
            .font(.subheadline.weight(.medium))
            .buttonStyle(.borderless)
        }
      }
      Button("Close", systemImage: "xmark", action: onDismiss)
        .labelStyle(.iconOnly)
        .buttonStyle(.plain)
        .frame(minWidth: 32, minHeight: 32, alignment: .topTrailing)
        .contentShape(Rectangle())
    }
    .padding(16)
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
