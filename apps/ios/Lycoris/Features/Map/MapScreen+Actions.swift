import SwiftUI

extension MapScreen {
  /// Refreshes the shared opening-status clock on every minute boundary while
  /// the scene is active, and immediately on foreground return. Cancellation
  /// (scene change, view teardown) exits the loop without leaving a timer. It
  /// performs no network work and does not touch the map.
  func runMetadataClock() async {
    guard scenePhase == .active else { return }
    let fixed = Self.fixedMetadataNow()
    if let fixed {
      metadataNow = fixed
      return
    }
    while !Task.isCancelled {
      let now = Date()
      metadataNow = now
      if !store.isPreview {
        account.revalidateActiveSession()
      }
      let interval = 60 - (now.timeIntervalSince1970.truncatingRemainder(dividingBy: 60))
      do {
        try await Task.sleep(for: .seconds(interval))
      } catch {
        return
      }
    }
  }

  /// A fixed test clock for reproducible closing-soon tests. Only a Debug build
  /// with local test support honors the launch argument; Release always uses
  /// the real current time.
  static func fixedMetadataNow() -> Date? {
    #if DEBUG && LYCORIS_LOCAL_TESTS
      let arguments = ProcessInfo.processInfo.arguments
      guard let index = arguments.firstIndex(of: "-lycoris-test-metadata-now"),
        arguments.indices.contains(index + 1),
        let seconds = TimeInterval(arguments[index + 1]),
        seconds.isFinite
      else { return nil }
      return Date(timeIntervalSince1970: seconds)
    #else
      return nil
    #endif
  }

  func applyPreferences() {
    store.updatePreferences(
      language: preferences.language.rawValue, radius: preferences.radius,
      searchType: preferences.searchType)
    account.updateLanguage(preferences.language.rawValue)
  }

  var activeAccountPresentationScope: AccountPresentationScope? {
    guard account.selectedMarker != nil else { return nil }
    guard let owner = account.user?.publicId ?? account.selectedOfflineOwner, !owner.isEmpty
    else { return nil }
    return AccountPresentationScope(
      owner: owner, epoch: account.epoch, privateViewGeneration: account.privateViewGeneration)
  }

  func dismissModalForTransition() {
    guard let current = modal else { return }
    if presentedModalID == current.id {
      dismissingModalForLink = true
    }
    modal = nil
  }

  func invalidatePrivatePresentations() {
    let currentOwner = account.user?.publicId ?? account.selectedOfflineOwner
    let currentEpoch = account.epoch
    let currentGeneration = account.privateViewGeneration
    if let navScope = pendingNavigation?.scope,
      !navScope.matches(
        owner: currentOwner, epoch: currentEpoch, privateViewGeneration: currentGeneration)
    {
      pendingNavigation = nil
    }
    if case .share(_, let shareScope) = modal, let shareScope,
      !shareScope.matches(
        owner: currentOwner, epoch: currentEpoch, privateViewGeneration: currentGeneration)
    {
      dismissModalForTransition()
    }
  }

  func handleOpenURL(_ url: URL) {
    let protectedTransition =
      selectingLocation || chooseLocationAfterDismiss || queuedContribution != nil
    let modalCurrentlyPresented = modal != nil && presentedModalID == modal?.id
    switch MapLinkDisposition.evaluate(
      url: url, modal: modal, selectingLocation: protectedTransition,
      isModalPresented: modalCurrentlyPresented,
      isDismissingModal: dismissingModalForLink)
    {
    case .openNow(let link):
      isSearchFocused = false
      modal = .link(QueuedPlaceLink(link: link, ownerPublicId: nil))
    case .dismissAndQueue(let link):
      isSearchFocused = false
      queuedLink = QueuedPlaceLink(link: link, ownerPublicId: nil)
      dismissingModalForLink = true
      modal = nil
    case .queueWhileDismissing(let link):
      isSearchFocused = false
      queuedLink = QueuedPlaceLink(link: link, ownerPublicId: nil)
    case .error:
      linkError = true
    }
  }

  func openResolvedLink(_ marker: Marker, access: PlaceLinkAccess) {
    switch access {
    case .publicPlace(let cachedFailure, let expectedEvictionVersion):
      guard store.evictionVersion(for: marker.id) == expectedEvictionVersion else { return }
      sidebarContentVisible = true
      cancelVoiceSearch()
      account.closeDetail()
      isSearchFocused = false
      withAnimation(reduceMotion ? nil : .spring(response: 0.36, dampingFraction: 0.86)) {
        if store.selectResolvedPublic(
          marker, cachedFailure: cachedFailure, expectedEvictionVersion: expectedEvictionVersion)
        {
          detent = .nearby
        }
      }
    case .authenticated(let owner, let token, let evictionVersion):
      guard account.user?.publicId == owner, account.epoch == token,
        account.markerEvictionVersion(for: marker.id) == evictionVersion,
        account.revalidateActiveSession()
      else { return }
      selectAccountPlace(marker)
    case .offlineFavorite(let owner, let token):
      guard account.selectOfflineFavorite(marker, owner: owner, token: token) else { return }
      sidebarContentVisible = true
      cancelVoiceSearch()
      isSearchFocused = false
      store.focusAccountPlace(store.presentation(marker))
      movePanel(to: .nearby)
    }
  }

  func retryBannerFailure(_ source: MapBannerFailure.Source) {
    switch source {
    case .accountDetail: retryAccountDetail()
    case .storeDetail: store.retryDetail()
    case .results: store.retryResults()
    case .viewport: store.retryViewport()
    }
  }

  func retryAccountDetail() {
    if account.user != nil, let marker = account.selectedMarker {
      account.select(marker)
    } else {
      Task {
        await account.restore()
        if account.user != nil, let marker = account.selectedMarker,
          account.detailState != .loading && account.detailState != .loaded
        {
          account.select(marker)
        }
      }
    }
  }

  func matchingAccountMarker(for place: PlacePresentation) -> Marker? {
    guard
      account.user != nil || account.offlineCachedOwner != nil
        || account.selectedOfflineOwner != nil
    else { return nil }
    if let selected = account.selectedMarker, String(selected.id) == place.id {
      return selected
    }
    return (account.bookmarks + account.created).first(where: { String($0.id) == place.id })
  }

  func selectPlace(_ place: PlacePresentation) {
    if let marker = matchingAccountMarker(for: place) {
      selectAccountPlace(marker)
      return
    }
    // Private or unapproved markers must never enter the public PlaceStore.
    if place.isPublic == false || (place.reviewStatus != nil && place.reviewStatus != "APPROVED") {
      return
    }
    sidebarContentVisible = true
    cancelVoiceSearch()
    account.closeDetail()
    isSearchFocused = false
    withAnimation(reduceMotion ? nil : .spring(response: 0.36, dampingFraction: 0.86)) {
      store.select(place)
      detent = .nearby
    }
  }

  func showNearby(_ category: PlaceCategory) {
    sidebarDestination = .search
    sidebarContentVisible = true
    guard store.isPreview || screenCenter != nil else {
      coordinateUnavailable()
      return
    }
    cancelVoiceSearch()
    account.closeDetail()
    query = ""
    let token = store.nearby(category)
    movePanel(to: .nearby)
    guard !store.isPreview else { return }
    location.request { result in
      if case .success(let point) = result { store.resolveNearbyLocation(point, token: token) }
    }
  }

  func locate() {
    mapCoordinates.resolveIfNeeded(retryPending: true)
    requestLocation(showFailure: true)
  }

  func requestStartupLocation() {
    guard scenePhase == .active, !store.isPreview, !location.isRequesting else { return }
    guard !location.hasRequestedLocation || (awaitsLocationAuthorization && location.isAuthorized)
    else { return }
    awaitsLocationAuthorization = false
    requestLocation(showFailure: false)
  }

  func requestLocation(showFailure: Bool) {
    guard !store.isPreview else {
      showsUnavailableAction = true
      return
    }
    let token = store.beginLocationRequest()
    location.refreshAuthorization()
    let followsImmediately = showFailure && location.isAuthorized
    if followsImmediately { store.followUserLocation(token: token) }
    location.request { result in
      if case .failure(.denied) = result { awaitsLocationAuthorization = true }
      guard store.acceptsLocation(token) else { return }
      if !showFailure && (modal != nil || selectingLocation || isSearchFocused) { return }
      switch result {
      case .success(let point):
        // A manual tap has already started native following. A later Core Location
        // fix updates canonical data without pulling back a map the user has panned.
        store.locate(point, token: token, focusMap: !followsImmediately)
      case .failure(let failure):
        guard showFailure else { return }
        locationDenied = failure == .denied
        showsLocationError = true
      }
    }
  }

  /// Revalidates the local session cookie before sharing, navigating, editing, bookmarking,
  /// or deleting an account-scoped selection while the app stays continuously active.
  func authorizeAccountSelectionAction() -> Bool {
    guard account.selectedMarker != nil else { return true }
    guard account.revalidateActiveSession(), account.selectedMarker != nil else {
      invalidatePrivatePresentations()
      return false
    }
    return true
  }

  func shareSelectedPlace(_ place: PlacePresentation) {
    if store.isPreview {
      showsUnavailableAction = true
      return
    }
    guard authorizeAccountSelectionAction() else { return }
    modal = .share(place, scope: activeAccountPresentationScope)
  }

  func navigate(_ place: PlacePresentation) {
    guard !store.isPreview else {
      showsUnavailableAction = true
      return
    }
    guard authorizeAccountSelectionAction() else { return }
    guard let point = place.point else { return }
    let apps = ExternalNavigation.installedApps(for: point, language: preferences.language)
    let scope = activeAccountPresentationScope
    if apps.count <= 1, let app = apps.first {
      launchNavigation(app, place: place, scope: scope)
    } else if !apps.isEmpty {
      pendingNavigation = PendingNavigation(place: place, apps: apps, scope: scope)
    }
  }

  func launchNavigation(
    _ app: NavigationApp, place: PlacePresentation, scope: AccountPresentationScope? = nil
  ) {
    if let scope {
      guard account.revalidateActiveSession() else {
        invalidatePrivatePresentations()
        return
      }
      let currentOwner = account.user?.publicId ?? account.selectedOfflineOwner
      guard scope.matches(
        owner: currentOwner, epoch: account.epoch,
        privateViewGeneration: account.privateViewGeneration)
      else {
        invalidatePrivatePresentations()
        return
      }
    }
    guard let point = place.point else { return }
    if app == .apple, mapCoordinates.space.coordinate(for: point) == nil {
      coordinateUnavailable()
      return
    }
    ExternalNavigation.open(
      app, destination: point, title: place.title, coordinateSpace: mapCoordinates.space
    ) { opened in
      if !opened { showsNavigationError = true }
    }
  }

  func openSubmissionMarker(_ markerID: Int64) {
    if let existing = (account.created + account.bookmarks).first(where: { $0.id == markerID }) {
      selectAccountPlace(existing)
      return
    }
    if let url = PlaceLink.url(id: markerID), let link = PlaceLink(url: url) {
      let pending = QueuedPlaceLink(link: link, ownerPublicId: account.user?.publicId)
      if modal != nil || dismissingModalForLink {
        queuedLink = pending
      } else {
        modal = .link(pending)
      }
    }
  }

  func selectAccountPlace(_ marker: Marker) {
    if account.user != nil {
      guard account.revalidateActiveSession() else { return }
      sidebarContentVisible = true
      cancelVoiceSearch()
      isSearchFocused = false
      account.select(marker)
      store.focusAccountPlace(store.presentation(marker))
      movePanel(to: .nearby)
      return
    }
    guard let owner = account.revalidateOfflineOwner(),
      account.selectOfflineFavorite(marker, owner: owner, token: account.epoch)
    else { return }
    sidebarContentVisible = true
    cancelVoiceSearch()
    isSearchFocused = false
    store.focusAccountPlace(store.presentation(marker))
    movePanel(to: .nearby)
  }

  func bookmark(_ place: PlacePresentation) {
    guard !store.isPreview else {
      showsUnavailableAction = true
      return
    }
    guard authorizeAccountSelectionAction() else { return }
    guard let id = Int64(place.id) else { return }
    guard account.user != nil else {
      bookmarkIntent = UUID()
      pendingBookmark = id
      modal = .account(.profile)
      return
    }
    Task {
      await account.toggleBookmark(id, marker: account.selectedMarker ?? store.selectedMarker)
      showsAccountError = account.message != nil
    }
  }

  func resumeBookmark() {
    guard let id = pendingBookmark, let owner = account.user?.publicId else { return }
    let token = account.epoch
    let intent = bookmarkIntent
    pendingBookmark = nil
    Task {
      await account.loadLibrary()
      guard owner == account.user?.publicId, token == account.epoch, intent == bookmarkIntent else {
        return
      }
      if !account.isBookmarked(id) { await account.toggleBookmark(id) }
      guard owner == account.user?.publicId, token == account.epoch, intent == bookmarkIntent else {
        return
      }
      modal = nil
      showsAccountError = account.message != nil
    }
  }

  func report(_ place: PlacePresentation) {
    cancelVoiceSearch()
    guard !store.isPreview else {
      showsUnavailableAction = true
      return
    }
    guard place.isReportable else { return }
    guard account.user != nil else {
      pendingReport = place
      modal = .account(.profile)
      return
    }
    isSearchFocused = false
    modal = .report(place)
  }

  func resumeAuthenticatedAction() {
    contribution.synchronize()
    if let intent = contributionIntent {
      queuedContribution = intent
      modal = nil
    } else if let place = pendingReport {
      pendingReport = nil
      queuedReport = place
      modal = nil
    } else {
      resumeBookmark()
    }
  }

  func beginContribution(_ intent: ContributionIntent) {
    cancelVoiceSearch()
    guard !store.isPreview else {
      showsUnavailableAction = true
      return
    }
    if case .edit = intent, !authorizeAccountSelectionAction() {
      return
    }
    guard account.user != nil else {
      contributionIntent = intent
      modal = .account(.profile)
      return
    }
    contribution.synchronize()
    isSearchFocused = false
    switch intent {
    case .create:
      if let draft = contribution.draft, draft.phase != .complete {
        modal = .contribution()
      } else {
        enterLocationSelection()
      }
    case .edit(let id):
      modal = .contribution(editID: id)
    }
  }

  func enterLocationSelection(at point: GeoPoint? = nil, draftID: UUID? = nil) {
    guard account.user != nil else { return }
    movePanel(to: .collapsed)
    pickedLocation = point
    locationDraftID = draftID
    if let point { store.focusMap(on: point) }
    selectingLocation = true
  }

  func pickLocation(_ point: GeoPoint) {
    guard selectingLocation else { return }
    do {
      // A map tap is the selection; GPS only moves the camera.
      try contribution.selectLocation(point, for: locationDraftID)
      locationPickFeedback += 1
      selectingLocation = false
      locationDraftID = nil
      pickedLocation = nil
      modal = .contribution()
    } catch {
      contributionError = String(appLocalized: "Could not save the contribution on this device.")
    }
  }

  func coordinateUnavailable() {
    mapCoordinates.resolveIfNeeded(retryPending: true)
    showsCoordinateError = true
  }

  func handleVoiceSearchTap() {
    switch VoiceSearchButtonState(isVoicePanelOpen: showsVoiceSearch, state: voice.state) {
    case .start: startVoiceSearch()
    case .stop: finishVoiceSearch()
    case .recognizing: break
    case .close: cancelVoiceSearch()
    }
  }

  func startVoiceSearch() {
    sidebarDestination = .search
    sidebarContentVisible = true
    cancelVoiceSearch()
    voice = VoiceSearchController()
    account.closeDetail()
    store.closeDetail()
    isSearchFocused = false
    query = ""
    showsVoiceSearch = true
    movePanel(to: .expanded)
    let controller = voice
    let language = preferences.language
    voiceTask = Task {
      guard !Task.isCancelled else { return }
      await controller.start(language: language)
    }
  }

  func finishVoiceSearch() {
    guard showsVoiceSearch else { return }
    if voice.state == .recording {
      voice.finish()
      return
    }
    if voice.state == .finishing { return }
    let text = voice.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
    cancelVoiceSearch()
    query = text
    if !text.isEmpty { store.search(text, debounce: false) }
  }

  func cancelVoiceSearch() {
    guard showsVoiceSearch || voiceTask != nil else { return }
    showsVoiceSearch = false
    voiceTask?.cancel()
    voiceTask = nil
    voice.stop()
  }
}
