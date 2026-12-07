import MapKit
import SwiftUI

/// One persistent MapKit instance. The initial fix and explicit selections move its camera.
struct NativeMapView: UIViewRepresentable {
  let topInset: CGFloat
  let bottomInset: CGFloat
  var leftInset: CGFloat = 10
  var rightInset: CGFloat = 10
  var appearance: MapAppearance = .explore
  var coordinateSpace: MapCoordinateSpace = .wgs84
  var places: [PlacePresentation] = []
  var selectedPlaceID: String? = nil
  var language: AppLanguage = .current()
  var focus: MapFocus? = nil
  var showsUserLocation = false
  var isActive = true
  var animated = true
  var isSelectingLocation = false
  var selectedLocation: GeoPoint?
  /// The shared opening-status clock, used only to refresh existing AX pin
  /// labels when the minute or the app language changes.
  var metadataNow: Date = .now
  var onPickLocation: (GeoPoint) -> Void = { _ in }
  var onUnresolvedCoordinate: () -> Void = {}
  var onViewport: (MapViewport) -> Void = { _ in }
  var onSelect: (PlacePresentation) -> Void = { _ in }
  var onSelectCluster: ([PlacePresentation]) -> Void = { _ in }
  var onScreenCenter: (GeoPoint?) -> Void = { _ in }

  func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

  func makeUIView(context: Context) -> MKMapView {
    let map = HeadingMapView(frame: .zero)
    map.delegate = context.coordinator
    map.onGeometryChange = { [weak coordinator = context.coordinator] map in
      coordinator?.updateHeading(on: map)
    }
    map.preferredConfiguration = appearance.configuration()
    context.coordinator.appearance = appearance
    map.showsCompass = false
    map.isPitchEnabled = false
    let tap = UITapGestureRecognizer(
      target: context.coordinator, action: #selector(Coordinator.pickLocation(_:)))
    tap.delegate = context.coordinator
    tap.cancelsTouchesInView = false
    tap.isEnabled = isSelectingLocation
    // MapKit's zoom recognizer isn't necessarily a UITapGestureRecognizer.
    // Observe double taps ourselves so the single tap always waits for them.
    let doubleTap = UITapGestureRecognizer()
    doubleTap.numberOfTapsRequired = 2
    doubleTap.cancelsTouchesInView = false
    doubleTap.delaysTouchesEnded = false
    doubleTap.delegate = context.coordinator
    doubleTap.isEnabled = isSelectingLocation
    tap.require(toFail: doubleTap)
    context.coordinator.placementTap = tap
    context.coordinator.placementDoubleTap = doubleTap
    map.addGestureRecognizer(doubleTap)
    map.addGestureRecognizer(tap)
    map.layoutMargins = UIEdgeInsets(
      top: topInset, left: leftInset, bottom: bottomInset, right: rightInset)
    var center = CLLocationCoordinate2D(latitude: 40.766, longitude: -74.077)
    #if DEBUG
      // Explicit simulator verification override; a startup fix can replace this fallback.
      let arguments = ProcessInfo.processInfo.arguments
      if let index = arguments.firstIndex(of: "-lycoris-test-center"),
        arguments.indices.contains(index + 1)
      {
        let values = arguments[index + 1].split(separator: ",").compactMap { Double($0) }
        if values.count == 2, let point = GeoPoint(latitude: values[0], longitude: values[1]) {
          center = coordinateSpace.coordinate(for: point) ?? center
        }
      }
    #endif
    map.setCamera(
      MKMapCamera(lookingAtCenter: center, fromDistance: 14_000, pitch: 0, heading: 0),
      animated: false)
    return map
  }

  func updateUIView(_ map: MKMapView, context: Context) {
    let coordinator = context.coordinator
    let spaceChanged = coordinator.parent.coordinateSpace != coordinateSpace
    let selectionChanged = coordinator.parent.selectedPlaceID != selectedPlaceID
    let selectionModeChanged = coordinator.parent.isSelectingLocation != isSelectingLocation
    if spaceChanged {
      coordinator.prepareForCoordinateSpaceChange(on: map)
    }
    coordinator.parent = self
    coordinator.placementTap?.isEnabled = isSelectingLocation
    coordinator.placementDoubleTap?.isEnabled = isSelectingLocation
    coordinator.updateSelectedLocation(on: map)
    let minuteChanged = coordinator.metadataMinute != Self.minute(of: metadataNow)
    let needsRefresh =
      coordinator.language != language || minuteChanged || selectionChanged || selectionModeChanged
    if needsRefresh {
      coordinator.language = language
      coordinator.metadataMinute = Self.minute(of: metadataNow)
    }
    if coordinator.appearance != appearance {
      map.preferredConfiguration = appearance.configuration()
      coordinator.appearance = appearance
    }
    Self.updateMargins(
      UIEdgeInsets(top: topInset, left: leftInset, bottom: bottomInset, right: rightInset), on: map)
    map.showsUserLocation = showsUserLocation
    if !showsUserLocation && map.userTrackingMode != .none {
      map.setUserTrackingMode(.none, animated: false)
    }
    coordinator.updateHeading(on: map)
    let existing = Dictionary(
      uniqueKeysWithValues: map.annotations.compactMap { annotation -> (String, PlaceAnnotation)? in
        guard let pin = annotation as? PlaceAnnotation else { return nil }
        return (pin.place.id, pin)
      })
    let ids = Set(places.filter { $0.point.flatMap(coordinateSpace.coordinate) != nil }.map(\.id))
    map.removeAnnotations(existing.filter { !ids.contains($0.key) }.map(\.value))
    let clusteredPins = Set(
      map.annotations.compactMap { $0 as? MKClusterAnnotation }
        .flatMap { $0.memberAnnotations.compactMap { ($0 as? PlaceAnnotation)?.place.id } }
    )
    for place in places {
      guard let point = place.point, let coordinate = coordinateSpace.coordinate(for: point)
      else { continue }
      if let pin = existing[place.id] {
        let placeChanged = pin.place != place
        pin.place = place
        if pin.coordinate.latitude != coordinate.latitude
          || pin.coordinate.longitude != coordinate.longitude
        {
          pin.coordinate = coordinate
        }
        if place.id == selectedPlaceID, clusteredPins.contains(place.id) {
          // MapKit does not uncluster an existing member solely on clusteringIdentifier mutation;
          // re-adding forces viewFor with clusteringIdentifier = nil and .required priority.
          map.removeAnnotation(pin)
          map.addAnnotation(pin)
        } else if (needsRefresh || placeChanged), let view = map.view(for: pin) {
          coordinator.configure(view, for: pin)
        }
      } else {
        map.addAnnotation(PlaceAnnotation(place: place, coordinate: coordinate))
      }
    }
    if needsRefresh {
      for annotation in map.annotations {
        if let cluster = annotation as? MKClusterAnnotation,
          let view = map.view(for: cluster)
        {
          coordinator.configureCluster(view, for: cluster)
        }
      }
    }
    coordinator.applyFocus(on: map)
    if spaceChanged { coordinator.publishViewport(map) }
  }

  static func dismantleUIView(_ map: MKMapView, coordinator: Coordinator) {
    (map as? HeadingMapView)?.onGeometryChange = nil
    coordinator.headingProvider.stop()
    map.delegate = nil
  }

  /// Use this map's window orientation, including iPad windows and rotation lock.
  final class HeadingMapView: MKMapView {
    var onGeometryChange: ((MKMapView) -> Void)?

    override func layoutSubviews() {
      super.layoutSubviews()
      onGeometryChange?(self)
    }

    override func didMoveToWindow() {
      super.didMoveToWindow()
      onGeometryChange?(self)
    }
  }

  final class PlaceAnnotation: NSObject, MKAnnotation {
    var place: PlacePresentation
    @objc dynamic var coordinate: CLLocationCoordinate2D
    var title: String? { place.title }
    init(place: PlacePresentation, coordinate: CLLocationCoordinate2D) {
      self.place = place
      self.coordinate = coordinate
    }
  }

  final class LocationAnnotation: NSObject, MKAnnotation {
    @objc dynamic var coordinate: CLLocationCoordinate2D
    init(coordinate: CLLocationCoordinate2D) { self.coordinate = coordinate }
  }

  final class Coordinator: NSObject, MKMapViewDelegate, UIGestureRecognizerDelegate {
    var parent: NativeMapView
    var focusID: UUID?
    private var lastFocusCamera: MKMapCamera?
    var appearance: MapAppearance?
    var language: AppLanguage
    var metadataMinute: Int
    var lastViewport: MapViewport?
    var placementTap: UITapGestureRecognizer?
    var placementDoubleTap: UITapGestureRecognizer?
    private var locationAnnotation: LocationAnnotation?
    private var selectedPinImages: [String: UIImage] = [:]
    let headingProvider = UserHeadingProvider()
    private weak var map: MKMapView?
    init(parent: NativeMapView) {
      self.parent = parent
      self.language = parent.language
      self.metadataMinute = NativeMapView.minute(of: parent.metadataNow)
      super.init()
      headingProvider.onChange = { [weak self] in
        guard let self, let map = self.map else { return }
        self.updateHeadingView(on: map, animated: self.parent.animated)
      }
    }

    func prepareForCoordinateSpaceChange(on map: MKMapView) {
      lastViewport = nil
      // MapKit owns the blue-dot coordinate; calibration must never replay its focus.
      guard parent.focus?.target != .userLocation else { return }
      // Also record deferred focuses: a late calibration must not undo a pan/zoom
      // made while the first mainland location was waiting for its projection.
      guard let last = lastFocusCamera else { return }
      let current = map.camera
      if abs(current.centerCoordinate.latitude - last.centerCoordinate.latitude) < 0.000001,
        abs(current.centerCoordinate.longitude - last.centerCoordinate.longitude) < 0.000001,
        abs(current.centerCoordinateDistance - last.centerCoordinateDistance) < 1,
        abs(current.heading - last.heading) < 0.1
      {
        focusID = nil
      }
    }

    func applyFocus(on map: MKMapView) {
      guard let focus = parent.focus, focusID != focus.id else { return }
      switch focus.target {
      case .userLocation:
        guard parent.showsUserLocation else { return }
        focusID = focus.id
        lastFocusCamera = nil
        // Native follow waits for MapKit's own fix and uses the blue dot's display
        // coordinate. It must work even when landmark search is offline/unresolved.
        map.setUserTrackingMode(.follow, animated: parent.animated)
      case .point(let point):
        focusID = focus.id
        map.setUserTrackingMode(.none, animated: false)
        if let coordinate = parent.coordinateSpace.coordinate(for: point) {
          map.setCamera(
            MKMapCamera(
              lookingAtCenter: coordinate,
              fromDistance: focus.distance, pitch: 0, heading: map.camera.heading),
            animated: parent.animated)
        }
        lastFocusCamera = map.camera.copy() as? MKMapCamera
      }
      updateLocationTestState(on: map)
    }

    private func updateLocationTestState(on map: MKMapView) {
      #if LYCORIS_LOCAL_TESTS
        guard
          ProcessInfo.processInfo.arguments.contains("-lycoris-test-map-calibration-unavailable")
        else { return }
        // No coordinates or test diagnostics are exposed by Debug/Release builds.
        map.accessibilityValue =
          "tracking=\(map.userTrackingMode.rawValue); calibration=\(parent.coordinateSpace)"
      #endif
    }

    func updateHeading(on map: MKMapView) {
      self.map = map
      headingProvider.update(
        enabled: parent.showsUserLocation && parent.isActive && map.window != nil,
        orientation: map.window?.windowScene?.effectiveGeometry.interfaceOrientation ?? .portrait)
      updateHeadingView(on: map, animated: false)
    }

    private func updateHeadingView(on map: MKMapView, animated: Bool) {
      guard let view = map.view(for: map.userLocation) as? DirectionalUserLocationView else {
        return
      }
      let hasFix = map.userLocation.location.map { $0.horizontalAccuracy >= 0 } ?? false
      view.update(
        heading: parent.showsUserLocation && parent.isActive && hasFix
          ? headingProvider.heading : nil,
        mapHeading: map.camera.heading, animated: animated)
    }

    func mapViewDidChangeVisibleRegion(_ mapView: MKMapView) {
      updateHeadingView(on: mapView, animated: false)
      updateLocationTestState(on: mapView)
    }

    func mapView(_ mapView: MKMapView, didUpdate userLocation: MKUserLocation) {
      updateHeadingView(on: mapView, animated: false)
      updateLocationTestState(on: mapView)
    }

    func mapView(_ mapView: MKMapView, didChange mode: MKUserTrackingMode, animated: Bool) {
      updateLocationTestState(on: mapView)
    }

    func mapView(_ mapView: MKMapView, didAdd views: [MKAnnotationView]) {
      updateHeadingView(on: mapView, animated: false)
    }

    @objc func pickLocation(_ gesture: UITapGestureRecognizer) {
      guard gesture.state == .ended, let map = gesture.view as? MKMapView else { return }
      pickLocation(at: gesture.location(in: map), on: map)
    }

    func pickLocation(at position: CGPoint, on map: MKMapView) {
      guard parent.isSelectingLocation, map.bounds.contains(position) else { return }
      let coordinate = map.convert(position, toCoordinateFrom: map)
      guard let point = parent.coordinateSpace.point(from: coordinate) else {
        parent.onUnresolvedCoordinate()
        return
      }
      parent.onPickLocation(point)
    }

    func gestureRecognizer(
      _ gestureRecognizer: UIGestureRecognizer,
      shouldRequireFailureOf otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
      // A double tap zooms; it must finish before a single tap can place a pin.
      gestureRecognizer === placementTap
        && ((otherGestureRecognizer as? UITapGestureRecognizer)?.numberOfTapsRequired ?? 0) > 1
    }

    func gestureRecognizer(
      _ gestureRecognizer: UIGestureRecognizer,
      shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
      // This observer must not consume MapKit's native zoom gesture.
      if gestureRecognizer === placementDoubleTap { return true }
      guard gestureRecognizer === placementTap,
        let other = otherGestureRecognizer as? UITapGestureRecognizer
      else { return false }
      // MapKit can also recognize the tap, including over an existing annotation.
      return other.numberOfTapsRequired == 1 && other.numberOfTouchesRequired == 1
    }

    func updateSelectedLocation(on map: MKMapView) {
      guard parent.isSelectingLocation, let point = parent.selectedLocation,
        let coordinate = parent.coordinateSpace.coordinate(for: point)
      else {
        if let locationAnnotation { map.removeAnnotation(locationAnnotation) }
        locationAnnotation = nil
        return
      }
      if let locationAnnotation {
        if locationAnnotation.coordinate.latitude != coordinate.latitude
          || locationAnnotation.coordinate.longitude != coordinate.longitude
        {
          locationAnnotation.coordinate = coordinate
        }
      } else {
        let pin = LocationAnnotation(coordinate: coordinate)
        locationAnnotation = pin
        map.addAnnotation(pin)
      }
      if let locationAnnotation, let view = map.view(for: locationAnnotation) {
        view.accessibilityLabel = String(appLocalized: "Selected location")
      }
    }

    func mapView(_ mapView: MKMapView, regionDidChangeAnimated animated: Bool) {
      publishViewport(mapView)
    }
    func mapViewDidFinishLoadingMap(_ mapView: MKMapView) { publishViewport(mapView) }

    func publishViewport(_ map: MKMapView) {
      guard map.bounds.width > 0, map.bounds.height > 0 else { return }
      let coordinate = map.convert(
        CGPoint(x: map.bounds.midX, y: map.bounds.midY), toCoordinateFrom: map)
      let space = parent.coordinateSpace
      let point = space.point(from: coordinate)
      Task { @MainActor [weak self] in
        guard self?.parent.coordinateSpace == space else { return }
        self?.parent.onScreenCenter(point)
      }
      guard map.bounds.width > 0,
        let viewport = MapViewport(
          rect: map.visibleMapRect, center: map.centerCoordinate, space: space),
        viewport != lastViewport
      else { return }
      lastViewport = viewport
      // MapKit can call its delegate while SwiftUI is updating the representable.
      Task { @MainActor [weak self] in
        guard self?.parent.coordinateSpace == space else { return }
        self?.parent.onViewport(viewport)
      }
    }

    func mapView(_ mapView: MKMapView, viewFor annotation: any MKAnnotation) -> MKAnnotationView? {
      if annotation is MKUserLocation {
        let view =
          mapView.dequeueReusableAnnotationView(withIdentifier: "user-location")
          as? DirectionalUserLocationView
          ?? DirectionalUserLocationView(annotation: annotation, reuseIdentifier: "user-location")
        view.annotation = annotation
        view.clusteringIdentifier = nil
        return view
      }
      if annotation is LocationAnnotation {
        let view =
          mapView.dequeueReusableAnnotationView(withIdentifier: "selected-location")
          as? MKMarkerAnnotationView
          ?? MKMarkerAnnotationView(annotation: annotation, reuseIdentifier: "selected-location")
        view.annotation = annotation
        view.clusteringIdentifier = nil
        view.canShowCallout = false
        view.displayPriority = .required
        view.zPriority = .max
        view.accessibilityLabel = String(appLocalized: "Selected location")
        view.accessibilityIdentifier = "contribution.location-pin"
        return view
      }
      if let cluster = annotation as? MKClusterAnnotation {
        let view =
          mapView.dequeueReusableAnnotationView(withIdentifier: "place-cluster")
          ?? MKAnnotationView(annotation: annotation, reuseIdentifier: "place-cluster")
        view.annotation = cluster
        configureCluster(view, for: cluster)
        return view
      }
      guard let pin = annotation as? PlaceAnnotation else { return nil }
      let view =
        mapView.dequeueReusableAnnotationView(withIdentifier: "place")
        ?? MKAnnotationView(annotation: annotation, reuseIdentifier: "place")
      view.annotation = annotation
      configure(view, for: pin)
      return view
    }

    private static let selectedPinScale: CGFloat = 1.18

    private func selectedPinImage(named assetName: String) -> UIImage? {
      if let cached = selectedPinImages[assetName] { return cached }
      guard let base = UIImage(named: assetName) else { return nil }
      let scaledSize = CGSize(
        width: base.size.width * Self.selectedPinScale,
        height: base.size.height * Self.selectedPinScale
      )
      let format = UIGraphicsImageRendererFormat()
      format.scale = base.scale
      let rendered = UIGraphicsImageRenderer(size: scaledSize, format: format).image { _ in
        base.draw(in: CGRect(origin: .zero, size: scaledSize))
      }
      selectedPinImages[assetName] = rendered
      return rendered
    }

    func configure(_ view: MKAnnotationView, for pin: PlaceAnnotation) {
      let isSelected = parent.selectedPlaceID == pin.place.id
      let assetName = pin.place.category.pinAsset
      // Never mutate MKAnnotationView.transform directly; render a scaled image so
      // MapKit's frame/bounds and centerOffset math stay consistent on view reuse.
      view.transform = .identity
      view.image = isSelected ? selectedPinImage(named: assetName) : UIImage(named: assetName)
      // The 43pt asset includes a shadow below its tip at y=39. Anchor the tip,
      // not the image bottom, to the geographic point.
      view.centerOffset = CGPoint(x: 0, y: isSelected ? -17.5 * Self.selectedPinScale : -17.5)
      view.clusteringIdentifier =
        (parent.isSelectingLocation || isSelected) ? nil : "lycoris.place"
      view.displayPriority = isSelected ? .required : .defaultHigh
      view.zPriority = isSelected ? .defaultSelected : .defaultUnselected
      view.accessibilityLabel = PlaceAccessibility.placeLabel(
        pin.place, language: language, now: parent.metadataNow)
      view.accessibilityIdentifier = "map.pin.\(pin.place.id)"
      view.isEnabled = !parent.isSelectingLocation
      view.isAccessibilityElement = !parent.isSelectingLocation
    }

    func configureCluster(_ view: MKAnnotationView, for cluster: MKClusterAnnotation) {
      let count = cluster.memberAnnotations.count
      view.clusteringIdentifier = nil
      view.image = Self.clusterBadge(count: count)
      view.centerOffset = .zero
      view.displayPriority = .required
      view.zPriority = .defaultSelected
      view.isEnabled = !parent.isSelectingLocation
      view.isAccessibilityElement = !parent.isSelectingLocation
      view.accessibilityLabel = String(
        format: String(appLocalized: "%lld places", language: language), Int64(count))
      view.accessibilityIdentifier = "map.cluster.\(count)"
    }

    private static func clusterBadge(count: Int) -> UIImage {
      let size = CGSize(width: 40, height: 40)
      let renderer = UIGraphicsImageRenderer(size: size)
      return renderer.image { _ in
        let circle = CGRect(origin: .zero, size: size).insetBy(dx: 2, dy: 2)
        UIColor(red: 77 / 255, green: 53 / 255, blue: 81 / 255, alpha: 1).setFill()
        let path = UIBezierPath(ovalIn: circle)
        path.fill()
        UIColor.white.setStroke()
        path.lineWidth = 2.5
        path.stroke()
        let label = count > 99 ? "99+" : "\(count)"
        let attributes: [NSAttributedString.Key: Any] = [
          .font: UIFont.systemFont(ofSize: count > 99 ? 11 : 13, weight: .bold),
          .foregroundColor: UIColor.white,
        ]
        let textSize = label.size(withAttributes: attributes)
        let textRect = CGRect(
          x: (size.width - textSize.width) / 2,
          y: (size.height - textSize.height) / 2,
          width: textSize.width,
          height: textSize.height
        )
        label.draw(in: textRect, withAttributes: attributes)
      }
    }

    static func shouldPresentClusterList(
      coordinates: [CLLocationCoordinate2D], cameraDistance: CLLocationDistance
    ) -> Bool {
      guard coordinates.count > 1 else { return false }
      guard let first = coordinates.first else { return false }
      var minLat = first.latitude
      var maxLat = first.latitude
      var minLng = first.longitude
      var maxLng = first.longitude
      for coord in coordinates.dropFirst() {
        minLat = min(minLat, coord.latitude)
        maxLat = max(maxLat, coord.latitude)
        minLng = min(minLng, coord.longitude)
        maxLng = max(maxLng, coord.longitude)
      }
      return (maxLat - minLat < 0.0002 && maxLng - minLng < 0.0002) || cameraDistance < 250
    }

    func mapView(_ mapView: MKMapView, didSelect view: MKAnnotationView) {
      if let cluster = view.annotation as? MKClusterAnnotation {
        if !parent.isSelectingLocation {
          let memberPins = cluster.memberAnnotations.compactMap { $0 as? PlaceAnnotation }
          if Self.shouldPresentClusterList(
            coordinates: memberPins.map(\.coordinate),
            cameraDistance: mapView.camera.centerCoordinateDistance)
          {
            parent.onSelectCluster(memberPins.map(\.place))
          } else {
            mapView.showAnnotations(cluster.memberAnnotations, animated: parent.animated)
          }
        }
        mapView.deselectAnnotation(cluster, animated: false)
        return
      }
      guard let pin = view.annotation as? PlaceAnnotation else { return }
      if !parent.isSelectingLocation { parent.onSelect(pin.place) }
      mapView.deselectAnnotation(pin, animated: false)
    }
  }

  /// Minute-resolution bucket for the shared clock, so pins only rebuild their
  /// label when the status could actually have changed.
  static func minute(of date: Date) -> Int {
    Int(date.timeIntervalSince1970 / 60)
  }

  static func updateMargins(_ insets: UIEdgeInsets, on map: MKMapView) {
    guard map.layoutMargins != insets else { return }
    if map.userTrackingMode != .none {
      // Let MapKit keep the blue dot in the unobscured region. An explicit
      // camera correction here would compete with native user following.
      map.layoutMargins = insets
      return
    }
    guard map.bounds.width > 0, map.bounds.height > 0 else {
      map.layoutMargins = insets
      return
    }
    // MapKit anchors its camera to the unobscured region. Keep the geographic
    // point under the physical screen center fixed when that region changes.
    // Convert through MapKit so rotation and Mercator projection stay native.
    let anchor = CGPoint(x: map.bounds.midX, y: map.bounds.midY)
    let coordinate = map.convert(anchor, toCoordinateFrom: map)
    let camera = map.camera
    UIView.performWithoutAnimation {
      map.layoutMargins = insets
      map.layoutIfNeeded()
      let shiftedAnchor = map.convert(coordinate, toPointTo: map)
      let focus = map.convert(camera.centerCoordinate, toPointTo: map)
      let correctedFocus = CGPoint(
        x: focus.x + shiftedAnchor.x - anchor.x,
        y: focus.y + shiftedAnchor.y - anchor.y
      )
      camera.centerCoordinate = map.convert(correctedFocus, toCoordinateFrom: map)
      map.setCamera(camera, animated: false)
    }
  }
}
