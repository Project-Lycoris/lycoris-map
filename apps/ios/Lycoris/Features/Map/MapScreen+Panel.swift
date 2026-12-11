import SwiftUI

extension MapScreen {
  /// Fit the actual wrapped text, 11pt gaps and bottom safe area. The estimate
  /// is used only until the ScrollView has measured its content once.
  func detailHeight(geometry: GeometryProxy) -> CGFloat? {
    guard let selectedPlace else { return nil }
    if let measuredDetail, measuredDetail.id == selectedPlace.id {
      return PanelLayout.grabberRealHeight + measuredDetail.height
    }
    var height: CGFloat = 208
    if selectedPlace.hasPhoto {
      height += (geometry.size.width - 22) * 198 / 353
    }
    if selectedPlace.distanceReference != nil { height += 30 }
    if selectedPlace.venue != nil { height += 30 }
    height += max(geometry.safeAreaInsets.bottom, 29)
    return height
  }

  func openSidebar(_ destination: MapSidebarDestination) {
    cancelVoiceSearch()
    isSearchFocused = false
    store.closeDetail()
    account.closeDetail()
    sidebarDestination = destination
    sidebarContentVisible = true
  }

  func closeSidebar() {
    cancelVoiceSearch()
    isSearchFocused = false
    sidebarContentVisible = false
    store.closeDetail()
    account.closeDetail()
  }

  var sidebarTitle: Text {
    if selectedPlace != nil {
      Text("Place details")
    } else if sidebarDestination == .bookmarks {
      Text("Bookmarks")
    } else {
      Text("Search", tableName: "AdaptiveMap")
    }
  }

  var sidebarContent: some View {
    NavigationStack {
      Group {
        if selectedPlace != nil {
          placeDetails(bottomInset: 12, reportsContentHeight: false)
        } else if showingBookmarks {
          AccountPlacesView(store: account, created: false, onSelect: selectAccountPlace)
            .scrollContentBackground(.hidden)
        } else {
          sidebarSearch
        }
      }
      .navigationTitle(sidebarTitle)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button(action: closeSidebar) { Image(systemName: "xmark") }
            .accessibilityLabel(Text("Close panel", tableName: "AdaptiveMap"))
            .accessibilityIdentifier("map.sidebar.close")
            .keyboardShortcut(.escape, modifiers: [])
        }
      }
      .toolbarBackground(.hidden, for: .navigationBar)
      .containerBackground(.clear, for: .navigation)
    }
    .accessibilityIdentifier("map.sidebar.content")
  }

  var sidebarSearch: some View {
    VStack(spacing: 11) {
      MapSearchBar(
        query: $query, focused: $isSearchFocused, height: max(44, searchHeight),
        onSubmit: { store.search(query, debounce: false) },
        user: account.user, avatar: account.avatar,
        onAccount: {
          isSearchFocused = false
          modal = .account(.profile)
        },
        onVoiceSearch: handleVoiceSearchTap,
        voiceActive: showsVoiceSearch, voiceState: voice.state, language: preferences.language,
        showsAccount: false
      ).padding(.horizontal, 11)
      if showsVoiceSearch {
        VoiceSearchControls(
          voice: voice, onFinish: finishVoiceSearch, onRetry: startVoiceSearch,
          onKeyboard: {
            cancelVoiceSearch()
            isSearchFocused = true
          }, onCancel: cancelVoiceSearch
        )
        .padding(.horizontal, 11)
      }
      if store.browse != nil || store.pendingNearby != nil {
        ScrollView {
          PlaceResultsView(store: store, onSelect: selectPlace) {
            cancelVoiceSearch()
            query = ""
            store.closeResults()
          }.padding(.horizontal, 11).padding(.bottom, 12)
        }
      } else {
        MapPanelContent(
          preferences: preferences, onSettings: { modal = .settings($0) },
          cardHeight: cardHeight, showsSettings: false, bottomInset: 12,
          viewportState: store.viewportState, onRetry: store.retryResults,
          bookmarks: [], onCategory: showNearby, onSelect: selectPlace,
          onUnavailableAction: { showsUnavailableAction = true }, singleColumnCategories: true)
      }
    }
    .scrollDismissesKeyboard(.interactively)
  }

  @ViewBuilder func placeDetails(bottomInset: CGFloat, reportsContentHeight: Bool) -> some View {
    if let selectedPlace {
      let selectedID = Int64(selectedPlace.id)
      let isOwner =
        account.user != nil
        && (selectedPlace.userPublicId == account.user?.publicId
          || selectedID.map { id in account.created.contains { $0.id == id } } == true)
      PlaceDetailView(
        place: selectedPlace, bottomInset: bottomInset,
        state: account.selectedMarker == nil ? store.detailState : account.detailState,
        onRetry: {
          if account.selectedMarker != nil {
            retryAccountDetail()
          } else {
            store.retryDetail()
          }
        },
        onShare: { shareSelectedPlace(selectedPlace) },
        onNavigate: { navigate(selectedPlace) },
        onEdit: { if let id = selectedID { beginContribution(.edit(id)) } },
        canCopyCoordinates: { authorizeAccountSelectionAction() },
        canDelete: isOwner && !store.isPreview,
        deleteBusy: account.isBusy,
        onDelete: {
          guard authorizeAccountSelectionAction(), let id = selectedID else { return }
          Task {
            let deleted = await account.deleteMarker(id)
            if deleted {
              if self.selectedPlace?.id == String(id) || self.selectedPlace == nil {
                store.closeDetail()
                movePanel(to: .collapsed)
              }
            } else {
              showsAccountError = account.message != nil
            }
          }
        },
        canReport: selectedPlace.isReportable && !store.isPreview,
        onReport: { report(selectedPlace) },
        isBookmarked: selectedID.map(account.isBookmarked) ?? false,
        bookmarkBusy: account.isBusy || account.bookmarkStatusLoading,
        onBookmark: { bookmark(selectedPlace) },
        authenticatedPhoto: account.selectedMarker != nil,
        photo: account.selectedPhoto, photoFailed: account.photoFailed,
        loadPrivatePhoto: account.placePhoto,
        reportsContentHeight: reportsContentHeight,
        onContentHeight: { height in
          // The panel narrows during a drag. Measure its resting full width,
          // without feeding transient wrapping back into the drag geometry.
          guard height > 0 else { return }
          measuredDetail = (selectedPlace.id, height)
        },
        onUnavailableAction: { showsUnavailableAction = true })
    }
  }

  func panel(layout: PanelLayout, height: CGFloat) -> some View {
    VStack(spacing: 0) {
      grabberPlaceholder(layout: layout)
      if selectedPlace != nil {
        placeDetails(
          bottomInset: layout.bottomInset,
          reportsContentHeight: dragTranslation == 0 && contentDragTop == nil
            && detent != .collapsed)
      } else if showingBookmarks {
        NavigationStack {
          AccountPlacesView(store: account, created: false, onSelect: selectAccountPlace)
            .toolbar {
              ToolbarItem(placement: .topBarTrailing) {
                Button("Close") { sidebarDestination = .search }
                  .accessibilityIdentifier("map.bookmarks.close")
              }
            }
        }
      } else {
        MapSearchBar(
          query: $query, focused: $isSearchFocused, height: max(44, searchHeight),
          onSubmit: { store.search(query, debounce: false) },
          user: account.user, avatar: account.avatar,
          onAccount: {
            isSearchFocused = false
            if store.isPreview { showsUnavailableAction = true } else { modal = .account(.profile) }
          },
          onVoiceSearch: handleVoiceSearchTap,
          voiceActive: showsVoiceSearch, voiceState: voice.state,
          language: preferences.language
        )
        .padding(.horizontal, 14)
        .padding(.bottom, detent == .collapsed ? 14 : detent == .nearby ? 7 : 11)
        .contentShape(Rectangle())

        if showsVoiceSearch {
          VoiceSearchControls(
            voice: voice, onFinish: finishVoiceSearch, onRetry: startVoiceSearch,
            onKeyboard: {
              cancelVoiceSearch()
              isSearchFocused = true
            }, onCancel: cancelVoiceSearch
          )
          .padding(.horizontal, 14).padding(.bottom, 11)
        }

        Group {
          if store.browse != nil || store.pendingNearby != nil {
            ScrollView {
              PlaceResultsView(store: store, onSelect: selectPlace) {
                cancelVoiceSearch()
                query = ""
                store.closeResults()
              }
              .padding(.horizontal, 14)
              .padding(.bottom, keyboardHeight > 0 ? 12 : max(layout.bottomInset, 12))
            }
          } else {
            MapPanelContent(
              preferences: preferences,
              onSettings: {
                isSearchFocused = false
                modal = .settings($0)
              },
              cardHeight: cardHeight, showsSettings: detent == .expanded || contentDragTop != nil,
              bottomInset: keyboardHeight > 0 ? 12 : max(layout.bottomInset, 12),
              viewportState: store.viewportState, onRetry: store.retryResults,
              bookmarks: store.isPreview ? bookmarks : account.bookmarks.map(store.presentation),
              showsBookmarks: account.user != nil || !account.bookmarks.isEmpty
                || account.offlineCachedOwner != nil,
              bookmarksLoading: account.libraryLoading, bookmarksMessage: account.libraryMessage,
              onBookmarks: {
                if store.isPreview {
                  showsUnavailableAction = true
                } else {
                  modal = .account(.bookmarks)
                }
              },
              onCategory: showNearby, onSelect: selectPlace,
              onUnavailableAction: { showsUnavailableAction = true })
          }
        }
        .scrollIndicators(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .scrollDisabled(detent == .collapsed)
        .accessibilityHidden(height <= layout.headerHeight + 1)
        .allowsHitTesting(height > layout.headerHeight + 1)
        .ignoresSafeArea(.container, edges: .bottom)
        .padding(.bottom, keyboardHeight)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    .contentShape(Rectangle())
    .gesture(
      PanelScrollGesture(
        layout: layout, restingTop: layout.top(for: detent),
        isExpanded: detent == .expanded,
        generation: panelGestureGeneration,
        onMove: { top in
          isSearchFocused = false
          contentDragTop = top
        },
        onEnd: { top, velocity in
          let target = layout.nearest(to: top + velocity * 0.18)
          withAnimation(reduceMotion ? nil : .spring(response: 0.36, dampingFraction: 0.86)) {
            contentDragTop = nil
            movePanel(to: target)
          }
        })
    )
    .onChange(of: detent) { _, _ in cancelPanelDrag() }
    .onDisappear { cancelPanelDrag() }
  }

  /// In-panel transparent placeholder that reserves the original 44→14pt layout
  /// space and draws nothing. It is not an accessibility element; the real handle
  /// is a sibling and draws the visible capsule.
  func grabberPlaceholder(layout: PanelLayout) -> some View {
    let progress = layout.collapsedProgress(
      at: layout.clampedTop(contentDragTop ?? (layout.top(for: detent) + dragTranslation)))
    return Color.clear
      .frame(maxWidth: .infinity)
      .frame(height: 44 - 30 * progress)
      .accessibilityHidden(true)
      .allowsHitTesting(false)
  }

  /// The real 44pt handle Button. It lives outside the panel's clipShape as a
  /// root-ZStack sibling so it stays fully tappable while collapsed; its bottom
  /// edge aligns with the in-panel placeholder and it overhangs 30pt upward.
  func grabberButton(layout: PanelLayout, panelTop: CGFloat) -> some View {
    let progress = layout.collapsedProgress(at: panelTop)
    return Button {
      movePanel(to: detent == .collapsed ? .nearby : detent == .nearby ? .expanded : .collapsed)
    } label: {
      Capsule().fill(.secondary.opacity(0.4))
        .frame(width: 48, height: 4)
        // The visible capsule keeps its exact old position within the 44pt
        // button: 15*progress below centre puts it at the placeholder midline.
        .offset(y: 15 * progress)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .frame(width: layout.grabberWidth(at: panelTop), height: PanelLayout.grabberRealHeight)
    // Make the whole 44pt frame tappable, not only the 4pt capsule glyph.
    .contentShape(Rectangle())
    .accessibilityLabel("Map panel")
    .accessibilityValue(
      selectedPlace != nil && detent == .nearby ? Text("Place details") : detent.accessibilityName
    )
    .accessibilityIdentifier("map.panel.handle")
    .accessibilitySortPriority(2)
    .accessibilityAdjustableAction { direction in
      let states = MapPanelDetent.allCases
      guard let index = states.firstIndex(of: detent) else { return }
      switch direction {
      case .increment: movePanel(to: states[min(index + 1, states.count - 1)])
      case .decrement: movePanel(to: states[max(index - 1, 0)])
      @unknown default: break
      }
    }
    .highPriorityGesture(panelDrag(layout: layout))
  }

  func panelDrag(layout: PanelLayout) -> some Gesture {
    DragGesture(minimumDistance: 10, coordinateSpace: .global)
      .updating($dragTranslation) { value, translation, _ in
        if abs(value.translation.height) > abs(value.translation.width) {
          translation = value.translation.height
        }
      }
      .onChanged { value in
        guard abs(value.translation.height) > abs(value.translation.width) else { return }
        isSearchFocused = false
      }
      .onEnded { value in
        guard abs(value.translation.height) > abs(value.translation.width) else { return }
        let target = layout.nearest(
          to: layout.top(for: detent) + value.predictedEndTranslation.height)
        movePanel(to: target)
      }
  }

  func movePanel(to newDetent: MapPanelDetent) {
    cancelPanelDrag()
    if newDetent != .expanded {
      cancelVoiceSearch()
      isSearchFocused = false
    }
    withAnimation(reduceMotion ? nil : .spring(response: 0.36, dampingFraction: 0.86)) {
      if newDetent == .collapsed {
        sidebarDestination = .search
        store.closeDetail()
        account.closeDetail()
      }
      detent = newDetent
    }
  }

  func cancelPanelDrag() {
    contentDragTop = nil
    panelGestureGeneration &+= 1
  }
}
