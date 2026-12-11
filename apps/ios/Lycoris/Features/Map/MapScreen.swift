import AVFoundation
import MapKit
import SwiftUI

struct MapScreen: View {
  @State var preferences = AppPreferences()
  @Namespace var appearanceTransition
  @State var locationDenied = false
  @State var awaitsLocationAuthorization = false
  @State var linkError = false
  @State var voice = VoiceSearchController()
  @State var showsVoiceSearch = false
  @State var voiceTask: Task<Void, Never>?
  @Environment(\.openURL) var openURL
  @Environment(\.dynamicTypeSize) var dynamicTypeSize
  @State var detent: MapPanelDetent
  @State var sidebarDestination = MapSidebarDestination.search
  @State var sidebarContentVisible = true
  @State var store: PlaceStore
  @State var location = LocationProvider()
  @State var connectivity = ConnectivityMonitor()
  @State var mapCoordinates: MapCoordinateResolver
  @State var showsCoordinateError = false
  @State var account: AccountStore
  @State var contribution = ContributionStore()
  @State var measuredDetail: (id: String, height: CGFloat)?
  @State var selectingLocation = false
  @State var locationDraftID: UUID?
  @State var pickedLocation: GeoPoint?
  @State var locationPickFeedback = 0
  @State var screenCenter: GeoPoint?
  @State var contributionIntent: ContributionIntent?
  @State var queuedContribution: ContributionIntent?
  @State var queuedLink: QueuedPlaceLink?
  @State var presentedModalID: String?
  @State var dismissingModalForLink = false
  @State var chooseLocationAfterDismiss = false
  @State var contributionError: String?
  @State var modal: MapModal?
  @State var filterBarHeight: CGFloat = 0
  @State var pendingBookmark: Int64?
  @State var bookmarkIntent = UUID()
  @State var pendingReport: PlacePresentation?
  @State var queuedReport: PlacePresentation?
  @State var reportConfirmationMessage: String?
  @State var showsAccountError = false
  @State var dismissedBannerFailures: Set<MapBannerFailure> = []
  @Environment(\.scenePhase) var scenePhase
  /// One shared clock for every place's real-time opening status. All rows,
  /// details and sheets read this instead of each starting their own timer.
  @State var metadataNow = Date()
  @State var showsLocationError = false
  @State var showsNavigationError = false
  @State var pendingNavigation: PendingNavigation?
  @State var showsUnavailableAction = false
  let bookmarks: [PlacePresentation]
  @GestureState var dragTranslation: CGFloat = 0
  @State var contentDragTop: CGFloat?
  @State var panelGestureGeneration = 0
  @State var query = ""
  @State var keyboardHeight: CGFloat = 0
  @FocusState var isSearchFocused: Bool
  @Environment(\.accessibilityReduceMotion) var reduceMotion
  @Environment(\.accessibilityVoiceOverEnabled) var voiceOverEnabled
  @ScaledMetric(relativeTo: .subheadline) var searchHeight: CGFloat = 38
  @ScaledMetric(relativeTo: .body) var cardHeight: CGFloat = 66
  @ScaledMetric(relativeTo: .title3) var titleHeight: CGFloat = 24

  var selectedPlace: PlacePresentation? {
    account.selectedMarker.map { store.presentation($0) } ?? store.selectedPlace
  }

  var showingBookmarks: Bool {
    sidebarDestination == .bookmarks
      && (account.user != nil || !account.bookmarks.isEmpty || account.offlineCachedOwner != nil)
  }

  private var loadStateSnapshot: [PlaceStore.LoadState] {
    [account.detailState, store.detailState, store.resultsState, store.viewportState]
  }

  private var mapPlaces: [PlacePresentation] {
    let base = store.filteredMapPlaces(at: metadataNow, preserving: selectedPlace?.id)
    if account.detailState == .failed(.unavailable), let removed = account.selectedMarker {
      return base.filter { $0.id != String(removed.id) }
    }
    guard let selected = account.selectedMarker.map({ store.presentation($0) }) else {
      return base
    }
    return base.filter { $0.id != selected.id } + [selected]
  }

  init(
    initialDetent: MapPanelDetent = .collapsed, bookmarks: [PlacePresentation] = [],
    initialPlace: PlacePresentation? = nil, isPreview: Bool = false
  ) {
    _detent = State(initialValue: initialDetent)
    let cache: OfflinePlaceCache? = isPreview ? nil : .shared
    _store = State(
      initialValue: PlaceStore(
        isPreview: isPreview, initialPlace: initialPlace, offlineCache: cache))
    _account = State(initialValue: AccountStore(offlineCache: cache))
    #if LYCORIS_LOCAL_TESTS
      // Hermetic fixture runs have an explicit datum. Live provider calibration is
      // verified separately, not allowed to make fixture tests depend on Apple search.
      let calibrationUnavailable = ProcessInfo.processInfo.arguments.contains(
        "-lycoris-test-map-calibration-unavailable")
      _mapCoordinates = State(
        initialValue: calibrationUnavailable
          ? MapCoordinateResolver(lookup: { nil }) : MapCoordinateResolver(space: .wgs84))
    #else
      _mapCoordinates = State(
        initialValue: MapCoordinateResolver(space: isPreview ? .wgs84 : nil))
    #endif
    self.bookmarks = bookmarks
  }

  /// The map/panel/tools surface. Kept as a separate opaque view so the very
  /// large modifier chain does not have to be type-checked as one expression
  /// together with the lifecycle, sheet and alert modifiers in `body`.
  private var mapSurface: some View {
    GeometryReader { geometry in
      let layout = PanelLayout(
        viewport: CGSize(
          width: geometry.size.width,
          height: geometry.size.height + geometry.safeAreaInsets.top
            + geometry.safeAreaInsets.bottom),
        topInset: geometry.safeAreaInsets.top,
        bottomInset: geometry.safeAreaInsets.bottom,
        headerHeight: max(44, searchHeight) + 58,
        nearbyContentHeight: titleHeight + 8 + cardHeight
          * (dynamicTypeSize.isAccessibilitySize ? 3 : 2) + 24,
        detailHeight: detailHeight(geometry: geometry),
        collapsedHeaderHeight: max(44, searchHeight) + 28
      )
      let adaptive = AdaptiveMapLayout(size: layout.viewport)
      let sidebarTop = max(layout.topInset, 12) + 8
      let sidebarHeight = max(
        120,
        layout.viewport.height - sidebarTop
          - max(layout.bottomInset + 12, keyboardHeight + 12))
      let panelTop = layout.clampedTop(
        contentDragTop ?? (layout.top(for: detent) + dragTranslation))
      let panelHeight = layout.height(at: panelTop)
      let panelShape = UnevenRoundedRectangle(
        topLeadingRadius: 26, bottomLeadingRadius: layout.bottomCornerRadius(at: panelTop),
        bottomTrailingRadius: layout.bottomCornerRadius(at: panelTop), topTrailingRadius: 26)
      let toolsVisible =
        !selectingLocation
        && (adaptive.usesSidebar || (panelTop > layout.topInset + 270 && !isSearchFocused))
      // Keep attribution fixed above the panel's lowest resting position.
      let mapBottomInset =
        adaptive.usesSidebar
        ? max(layout.bottomInset + 12, keyboardHeight + 12)
        : layout.viewport.height - layout.collapsedTop + 10
      let showsUserLocation =
        !store.isPreview && location.hasRequestedLocation && location.isAuthorized
      let isActive = scenePhase == .active
      let filtersVisible =
        !selectingLocation
        && (adaptive.usesSidebar
          || (detent != .expanded && !isSearchFocused && panelTop > layout.topInset + 90))
      let filterLeading =
        adaptive.usesSidebar
        ? adaptive.leadingOcclusion(contentVisible: sidebarContentVisible)
        : 0
      let toolsOverlapTop =
        adaptive.usesSidebar
        || (toolsVisible
          && panelTop - (selectedPlace == nil ? 240 : 210) < layout.topInset + 64)
      let bannerFailure = MapErrorPresentation.bannerFailure(
        accountDetail: account.detailState,
        storeDetail: store.detailState,
        results: store.resultsState,
        viewport: store.viewportState,
        hasSelectedPlace: selectedPlace != nil,
        usingAccountDetail: account.selectedMarker != nil,
        hasBrowse: store.browse != nil || store.pendingNearby != nil,
        showingBookmarks: showingBookmarks,
        selectingLocation: selectingLocation,
        usesSidebar: adaptive.usesSidebar,
        sidebarContentVisible: sidebarContentVisible,
        detent: detent,
        dismissed: dismissedBannerFailures
      )

      ZStack(alignment: .topLeading) {
        NativeMapView(
          topInset: layout.topInset, bottomInset: mapBottomInset,
          leftInset: selectingLocation
            ? 10
            : adaptive.leadingOcclusion(contentVisible: sidebarContentVisible),
          rightInset: adaptive.usesSidebar ? 80 : 10,
          appearance: preferences.mapAppearance,
          coordinateSpace: mapCoordinates.space,
          places: mapPlaces, selectedPlaceID: selectedPlace?.id,
          language: preferences.language, focus: store.focus,
          showsUserLocation: showsUserLocation, isActive: isActive, animated: !reduceMotion,
          isSelectingLocation: selectingLocation, selectedLocation: pickedLocation,
          metadataNow: metadataNow,
          onPickLocation: pickLocation,
          onUnresolvedCoordinate: coordinateUnavailable,
          onViewport: { store.viewportChanged($0) },
          onSelect: { if !selectingLocation { selectPlace($0) } },
          onSelectCluster: { places in
            guard !selectingLocation, !places.isEmpty else { return }
            isSearchFocused = false
            modal = .cluster(places)
          },
          onScreenCenter: { screenCenter = $0 }
        )
        .accessibilityIdentifier("map.canvas")
        .accessibilityHidden(!adaptive.usesSidebar && detent == .expanded && !selectingLocation)

        if filtersVisible {
          MapFilterBar(
            selectedCategories: store.selectedCategories,
            openNowOnly: store.openNowOnly,
            onToggleCategory: { store.toggleCategory($0) },
            onToggleOpenNow: { store.toggleOpenNow() },
            onClear: { store.clearFilters() }
          )
          .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { filterBarHeight = $0 }
          .frame(
            width: max(0, layout.viewport.width - filterLeading - (toolsOverlapTop ? 72 : 0)),
            alignment: .leading
          )
          .offset(x: filterLeading, y: max(layout.topInset, 8) + 6)
        }

        MapTools(
          spacing: selectedPlace == nil ? 23 : 10,
          locate: locate,
          showNearby: { showNearby(.toilet) },
          contribute: { beginContribution(.create) },
          showMapAppearance: { modal = .mapAppearance(screenCenter) },
          appearanceTransition: appearanceTransition
        )
        .position(
          x: layout.viewport.width - 40,
          y: adaptive.usesSidebar
            ? layout.topInset + 120
            : panelTop - (selectedPlace == nil ? 131.5 : 116)
        )
        .opacity(toolsVisible ? 1 : 0)
        .allowsHitTesting(toolsVisible)
        .accessibilityHidden(!toolsVisible)

        if adaptive.usesSidebar {
          MapSidebar(
            showsLabels: adaptive.showsNavigationLabels,
            selection: sidebarDestination, contentVisible: sidebarContentVisible,
            user: account.user, avatar: account.avatar,
            onSearch: {
              openSidebar(.search)
              Task { @MainActor in
                await Task.yield()
                guard !selectingLocation, modal == nil else { return }
                isSearchFocused = true
              }
            },
            onBookmarks: { openSidebar(.bookmarks) },
            onContribute: { beginContribution(.create) },
            onSettings: {
              isSearchFocused = false
              modal = .settingsHome
            },
            onAccount: {
              isSearchFocused = false
              modal = .account(.profile)
            }
          )
          .frame(width: adaptive.navigationWidth, height: sidebarHeight)
          .position(
            x: adaptive.spacing + adaptive.navigationWidth / 2,
            y: sidebarTop + sidebarHeight / 2
          )
          .opacity(selectingLocation ? 0 : 1)
          .disabled(selectingLocation)
          .allowsHitTesting(!selectingLocation)
          .accessibilityHidden(selectingLocation)

          if sidebarContentVisible {
            sidebarContent
              .frame(width: adaptive.contentWidth, height: sidebarHeight)
              .clipShape(RoundedRectangle(cornerRadius: 26))
              .modifier(
                MapPanelSurface(
                  shape: UnevenRoundedRectangle(
                    cornerRadii: .init(
                      topLeading: 26, bottomLeading: 26, bottomTrailing: 26, topTrailing: 26)))
              )
              .position(
                x: adaptive.spacing * 2 + adaptive.navigationWidth + adaptive.contentWidth / 2,
                y: sidebarTop + sidebarHeight / 2
              )
              .opacity(selectingLocation ? 0 : 1)
              .disabled(selectingLocation)
              .allowsHitTesting(!selectingLocation)
              .accessibilityHidden(selectingLocation)
          }
        } else {
          panel(layout: layout, height: panelHeight)
            .frame(
              width: layout.viewport.width - layout.horizontalInset(at: panelTop) * 2,
              height: panelHeight
            )
            .clipShape(panelShape)
            .modifier(MapPanelSurface(shape: panelShape))
            .position(x: layout.viewport.width / 2, y: panelTop + panelHeight / 2)
            .opacity(selectingLocation ? 0 : 1)
            .allowsHitTesting(!selectingLocation)
            .accessibilityHidden(selectingLocation)

          grabberButton(layout: layout, panelTop: panelTop)
            .position(x: layout.viewport.width / 2, y: layout.grabberCenterY(at: panelTop))
            .opacity(selectingLocation ? 0 : 1)
            .allowsHitTesting(!selectingLocation)
            .accessibilityHidden(selectingLocation)
        }

        if selectingLocation {
          MapLocationPickerOverlay(
            layout: layout,
            voiceOverEnabled: voiceOverEnabled,
            screenCenter: screenCenter,
            onCancel: {
              selectingLocation = false
              locationDraftID = nil
              pickedLocation = nil
              if contribution.draft?.editable == true { modal = .contribution() }
            },
            onLocate: locate,
            onPickCenter: pickLocation
          )
        }

        if let banner = bannerFailure {
          let noticeLeading = adaptive.usesSidebar && !selectingLocation ? filterLeading : 0
          let noticeTrailing: CGFloat = adaptive.usesSidebar && !selectingLocation ? 72 : 0
          let topClearance: CGFloat =
            filtersVisible ? max(filterBarHeight, 52) + 6 : selectingLocation ? 60 : 0
          let noticeY = max(layout.topInset, 8) + 6 + topClearance
          MapErrorNotice(
            failure: banner.failure,
            onRetry: { retryBannerFailure(banner.source) },
            onDismiss: { dismissedBannerFailures.insert(banner) }
          )
          .padding(.horizontal, adaptive.usesSidebar ? 12 : 22)
          .frame(width: max(0, layout.viewport.width - noticeLeading - noticeTrailing))
          .offset(x: noticeLeading, y: noticeY)
        }
      }
      .frame(width: layout.viewport.width, height: layout.viewport.height)
      .offset(y: -geometry.safeAreaInsets.top)
      .onChange(of: geometry.size) { _, _ in
        measuredDetail = nil
        cancelPanelDrag()
      }
      .onChange(of: adaptive.usesSidebar) { _, wide in
        cancelPanelDrag()
        guard !wide else { return }
        if !sidebarContentVisible {
          sidebarDestination = .search
          detent = .collapsed
        } else if isSearchFocused || showsVoiceSearch || sidebarDestination == .bookmarks {
          detent = .expanded
        } else if selectedPlace != nil {
          detent = .nearby
        }
      }
    }
  }

  /// The map surface plus its presentation modifiers (sheets, alerts, links).
  /// Kept separate from the lifecycle/observation modifiers so no single SwiftUI
  /// expression grows beyond what the type-checker can handle.
  private var mapPresentations: some View {
    mapSurface
      .ignoresSafeArea(.keyboard)
      .sensoryFeedback(.selection, trigger: locationPickFeedback)
      .alert(Text("Map unavailable", tableName: "Coordinates"), isPresented: $showsCoordinateError)
    {
      Button("Try again") { mapCoordinates.resolveIfNeeded(retryPending: true) }
      Button("Cancel", role: .cancel) {}
    } message: {
      if mapCoordinates.space == .unresolved {
        Text(
          "Connect to the internet and try again before choosing a map location.",
          tableName: "Coordinates")
      } else {
        Text(
          "This map location could not be verified. Please choose a nearby point.",
          tableName: "Coordinates")
      }
    }
      .alert("Not available yet", isPresented: $showsUnavailableAction) {
        Button("OK", role: .cancel) {}
      }
      .alert("Location unavailable", isPresented: $showsLocationError) {
        if locationDenied {
          Button("Open Settings") { openURL(URL(string: UIApplication.openSettingsURLString)!) }
        } else {
          Button("Try again", action: locate)
        }
        Button("Cancel", role: .cancel) {}
      } message: {
        Text(
          locationDenied
            ? "You can browse the map without location access. To use your location, enable it in Settings and try again."
            : "Could not get your location. You can try again or browse around the map center.")
      }
      .alert("Could not open navigation app", isPresented: $showsNavigationError) {
        Button("OK", role: .cancel) {}
      }
      .confirmationDialog(
        "Navigate with",
        isPresented: Binding(
          get: { pendingNavigation != nil },
          set: { if !$0 { pendingNavigation = nil } }
        ),
        titleVisibility: .visible
      ) {
        if let nav = pendingNavigation {
          ForEach(nav.apps) { app in
            Button(app.title(language: preferences.language)) {
              pendingNavigation = nil
              launchNavigation(app, place: nav.place, scope: nav.scope)
            }
          }
          Button("Cancel", role: .cancel) { pendingNavigation = nil }
        }
      }
      .sheet(
        item: $modal,
        onDismiss: {
          presentedModalID = nil
          dismissingModalForLink = false
          pendingBookmark = nil
          bookmarkIntent = UUID()
          pendingReport = nil
          contributionIntent = nil
          if let intent = queuedContribution {
            queuedContribution = nil
            beginContribution(intent)
          } else if let reportPlace = queuedReport {
            queuedReport = nil
            if account.user != nil {
              modal = .report(reportPlace)
            }
          } else if let pending = queuedLink {
            queuedLink = nil
            modal = .link(pending)
          } else if chooseLocationAfterDismiss {
            chooseLocationAfterDismiss = false
            enterLocationSelection(
              at: contribution.draft?.point, draftID: contribution.draft?.id)
          }
        }
      ) { item in
        Group {
          switch item {
          case .share(let place, _): PlaceShareSheet(place: place)
          case .cluster(let places):
            ClusterPlacesSheet(places: places, language: preferences.language) { chosen in
              dismissingModalForLink = presentedModalID == item.id
              modal = nil
              selectPlace(chosen)
            }
          case .settingsHome: SettingsHomeSheet(preferences: preferences)
          case .settings(let destination):
            SettingsSheet(preferences: preferences, destination: destination)
          case .mapAppearance(let center):
            MapAppearanceSheet(
              preferences: preferences, center: center, coordinateSpace: mapCoordinates.space
            )
            .navigationTransition(.zoom(sourceID: "map-appearance", in: appearanceTransition))
          case .link(let pending):
            PlaceLinkSheet(
              link: pending.link,
              account: account,
              publicEvictionVersion: { id in store.evictionVersion(for: id) },
              onPublicMarkerUnavailable: { id in
                store.removeUnavailable(id, clearSelected: true)
              }
            ) { marker, access in
              guard case .link(let current) = modal, current.link == pending.link else { return }
              dismissingModalForLink = presentedModalID == item.id
              modal = nil
              openResolvedLink(marker, access: access)
            }
          case .account(let destination):
            AccountSheet(
              store: account, destination: destination, contributions: contribution,
              onDraft: { id in
                do {
                  try contribution.openDraft(id)
                  modal = .contribution(editID: nil)
                } catch is CancellationError {
                  return
                } catch {
                  contributionError = String(appLocalized: "Could not read the saved contribution.")
                }
              }, onAuthenticated: resumeAuthenticatedAction,
              onOpenSubmission: openSubmissionMarker,
              onSelect: selectAccountPlace)
          case .contribution(let editID):
            ContributionSheet(store: contribution, editID: editID) {
              chooseLocationAfterDismiss = true
              modal = nil
            }
          case .report(let place):
            ReportPlaceSheet(
              place: place,
              account: account,
              onSubmitted: {
                let text = String(
                  appLocalized:
                    "Report submitted. Thank you for helping keep the map accurate.",
                  language: preferences.language)
                reportConfirmationMessage = text
                AccessibilityNotification.Announcement(text).post()
              },
              onSessionExpired: { text in
                account.message = text
                showsAccountError = true
              })
          }
        }
        .onAppear { presentedModalID = item.id }
      }
      .onChange(of: loadStateSnapshot) { _, _ in
        dismissedBannerFailures = MapErrorPresentation.pruneDismissed(
          dismissedBannerFailures,
          accountDetail: account.detailState,
          storeDetail: store.detailState,
          results: store.resultsState,
          viewport: store.viewportState
        )
      }
      .alert("Account", isPresented: $showsAccountError) {
        Button("OK", role: .cancel) {}
      } message: {
        Text(account.message ?? "")
      }
      .alert(
        String(appLocalized: "Report an issue", language: preferences.language),
        isPresented: Binding(
          get: { reportConfirmationMessage != nil },
          set: { if !$0 { reportConfirmationMessage = nil } }
        )
      ) {
        Button(String(appLocalized: "OK", language: preferences.language), role: .cancel) {
          reportConfirmationMessage = nil
        }
      } message: {
        Text(reportConfirmationMessage ?? "")
      }
      .alert(
        "Contribute",
        isPresented: Binding(
          get: { contributionError != nil }, set: { if !$0 { contributionError = nil } })
      ) {
        Button("OK", role: .cancel) { contributionError = nil }
      } message: {
        Text(contributionError ?? "")
      }
      .onOpenURL(perform: handleOpenURL)
      .alert("Could not open place link", isPresented: $linkError) {
        Button("OK", role: .cancel) {}
      } message: {
        Text("Check the link and close any open sheet before trying again.")
      }
  }

  private var mapLifecycle: some View {
    mapPresentations
      .onChange(of: preferences.language) { _, _ in
        cancelVoiceSearch()
        applyPreferences()
      }
      .onChange(of: preferences.radius) { _, _ in applyPreferences() }
      .onChange(of: preferences.searchType) { _, _ in applyPreferences() }
      .onChange(of: location.isAuthorized) { _, authorized in
        if !authorized {
          store.revokeLocation()
          awaitsLocationAuthorization = location.hasRequestedLocation
        } else {
          requestStartupLocation()
        }
      }
      .task {
        applyPreferences()
        requestStartupLocation()
        if !store.isPreview {
          account.onOfflineFavoritesInvalidated = { [store] in
            store.closeDetail()
          }
          account.onMarkerDeleted = { [store] id in
            if store.selectedPlace?.id == String(id) {
              store.closeDetail()
            }
            store.removeUnavailable(id)
          }
          mapCoordinates.resolveIfNeeded()
          connectivity.start()
          store.preloadPublicMarkersIfNeeded()
          contribution.connect(account)
          await account.restore()
          contribution.synchronize()
        }
      }
      // A single minute-boundary clock for opening status. It restarts when the
      // scene becomes active and refreshes immediately on return to foreground;
      // it never triggers a network request or moves the map.
      .task(id: scenePhase) {
        await runMetadataClock()
      }
      .onChange(of: scenePhase) { _, phase in
        if phase != .active { cancelPanelDrag() }
        if phase == .background
          || (phase == .inactive && (voice.state == .recording || voice.state == .finishing))
        {
          cancelVoiceSearch()
        }
        guard !store.isPreview else { return }
        contribution.setActive(phase != .background)
        if phase == .active {
          mapCoordinates.resolveIfNeeded(retryPending: true)
          location.refreshAuthorization()
          if !location.isAuthorized { store.revokeLocation() }
          requestStartupLocation()
          store.retryFailedRequests()
          store.preloadPublicMarkersIfNeeded()
          account.revalidateActiveSession()
          Task {
            await account.restore()
            contribution.synchronize()
          }
        }
      }
      .onChange(of: connectivity.recoveryCount) { _, _ in
        guard !store.isPreview, scenePhase == .active else { return }
        mapCoordinates.resolveIfNeeded(retryPending: true)
        store.networkDidRecover()
        Task {
          await account.networkDidRecover()
          contribution.synchronize()
        }
      }
      .onChange(of: account.privateViewGeneration) { _, _ in
        invalidatePrivatePresentations()
        selectingLocation = false
        locationDraftID = nil
        pickedLocation = nil
        chooseLocationAfterDismiss = false
        queuedContribution = nil
        if account.user == nil {
          queuedReport = nil
        }
        if case .contribution = modal { dismissModalForTransition() }
        if case .report = modal { dismissModalForTransition() }
        if let pending = queuedLink, pending.ownerPublicId != nil {
          queuedLink = nil
        }
        if case .link(let active) = modal, active.ownerPublicId != nil {
          dismissModalForTransition()
        }
      }
      .onChange(of: account.epoch) { _, _ in
        contribution.synchronize()
        invalidatePrivatePresentations()
        if let pending = queuedLink, !pending.survivesIdentityChange(currentOwner: account.user?.publicId) {
          queuedLink = nil
        }
        if case .link(let active) = modal,
          !active.survivesIdentityChange(currentOwner: account.user?.publicId)
        {
          dismissModalForTransition()
        }
        if account.user == nil {
          if sidebarDestination == .bookmarks { sidebarDestination = .search }
          selectingLocation = false
          locationDraftID = nil
          pickedLocation = nil
          chooseLocationAfterDismiss = false
          // authenticate() advances epoch while user is still nil; keep pendingReport
          // while the requested login sheet is active (sheet onDismiss clears it on cancel).
          if case .account = modal {
          } else {
            pendingReport = nil
          }
          queuedReport = nil
          if case .contribution = modal { dismissModalForTransition() }
          if case .report = modal { dismissModalForTransition() }
        }
      }
      .onChange(of: account.user?.publicId) { old, new in
        invalidatePrivatePresentations()
        if let pending = queuedLink, !pending.survivesIdentityChange(currentOwner: new) {
          queuedLink = nil
        }
        if case .link(let active) = modal, !active.survivesIdentityChange(currentOwner: new) {
          dismissModalForTransition()
        }
        if old != nil, old != new {
          selectingLocation = false
          locationDraftID = nil
          pickedLocation = nil
          chooseLocationAfterDismiss = false
          queuedContribution = nil
          pendingReport = nil
          queuedReport = nil
          if case .contribution = modal { dismissModalForTransition() }
          if case .report = modal { dismissModalForTransition() }
        }
      }
      .onChange(of: account.detailState) { _, state in
        if state == .failed(.unavailable), let id = account.selectedMarker?.id {
          store.removeUnavailable(id)
        }
      }
  }

  var body: some View {
    mapLifecycle
      .onChange(of: query) { _, text in
        if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          account.closeDetail()
          store.search(text)
        } else if case .search = store.browse {
          store.closeResults()
        }
      }
      .onDisappear {
        cancelVoiceSearch()
        store.stop()
        connectivity.stop()
        mapCoordinates.stop()
      }
      .onChange(of: isSearchFocused) { _, focused in
        if focused {
          sidebarContentVisible = true
          sidebarDestination = .search
          cancelVoiceSearch()
          movePanel(to: .expanded)
        }
      }
      .onChange(of: modal?.id) { _, modalID in
        if modalID != nil { cancelVoiceSearch() }
      }
      .onChange(of: voice.transcript) { _, text in
        if showsVoiceSearch { query = text }
      }
      .onChange(of: voice.state) { _, state in
        if showsVoiceSearch && state == .ready { finishVoiceSearch() }
      }
      .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification))
    {
      _ in cancelVoiceSearch()
    }
      .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification))
    {
      notification in
      let raw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
      if voice.state == .recording,
        raw == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue
          || raw == AVAudioSession.RouteChangeReason.noSuitableRouteForCategory.rawValue
      {
        cancelVoiceSearch()
      }
    }
      .background {
        MapKeyboardObserver { height in
          if keyboardHeight != height { keyboardHeight = height }
        }
      }
      .environment(\.locale, preferences.language.locale)
      .environment(\.lycorisAppLanguage, preferences.language)
      .environment(\.lycorisMetadataNow, metadataNow)
  }
}
