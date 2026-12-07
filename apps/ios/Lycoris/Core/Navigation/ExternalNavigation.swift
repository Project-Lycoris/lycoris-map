import CoreLocation
import Foundation
import MapKit
import UIKit

/// Approximate GCJ-02 -> BD-09 datum conversion used only when launching Baidu Maps in mainland China.
enum BD09 {
  private static let xPi = Double.pi * 3000.0 / 180.0

  static func fromGCJ02(_ point: GeoPoint) -> GeoPoint {
    let z = sqrt(point.longitude * point.longitude + point.latitude * point.latitude)
      + 0.00002 * sin(point.latitude * xPi)
    let theta = atan2(point.latitude, point.longitude) + 0.000003 * cos(point.longitude * xPi)
    let lng = z * cos(theta) + 0.0065
    let lat = z * sin(theta) + 0.006
    return GeoPoint(latitude: lat, longitude: lng) ?? point
  }
}

enum NavigationApp: String, CaseIterable, Identifiable, Sendable {
  case apple
  case amap
  case baidu
  case google

  var id: String { rawValue }

  var schemeURL: URL? {
    switch self {
    case .apple: nil
    case .amap: URL(string: "iosamap://")
    case .baidu: URL(string: "baidumap://")
    case .google: URL(string: "comgooglemaps://")
    }
  }

  func title(language: AppLanguage) -> String {
    switch self {
    case .apple: String(appLocalized: "Apple Maps", language: language)
    case .amap: String(appLocalized: "AMap", language: language)
    case .baidu: String(appLocalized: "Baidu Maps", language: language)
    case .google: String(appLocalized: "Google Maps", language: language)
    }
  }
}

/// Destination-only external navigation launcher.
/// Never passes the user's current GPS coordinates into any external URL scheme.
enum ExternalNavigation {
  static func orderedApps(for point: GeoPoint, language: AppLanguage) -> [NavigationApp] {
    let preferMainland = MainlandCoverage.contains(point) || language == .chinese
    return preferMainland ? [.amap, .baidu, .apple, .google] : [.apple, .google, .amap, .baidu]
  }

  static func availableApps(
    for point: GeoPoint,
    language: AppLanguage,
    canOpenURL: (URL) -> Bool
  ) -> [NavigationApp] {
    orderedApps(for: point, language: language).filter { app in
      guard let schemeURL = app.schemeURL else { return true }
      return canOpenURL(schemeURL)
    }
  }

  @MainActor
  static func installedApps(for point: GeoPoint, language: AppLanguage) -> [NavigationApp] {
    availableApps(for: point, language: language) { UIApplication.shared.canOpenURL($0) }
  }

  private static let queryValueAllowed: CharacterSet = {
    var set = CharacterSet.urlQueryAllowed
    set.remove(charactersIn: "+&=#;")
    return set
  }()

  static func url(for app: NavigationApp, destination point: GeoPoint, title: String) -> URL? {
    let inMainland = MainlandCoverage.contains(point)
    let cleanTitle = sanitizeTitle(title)
    switch app {
    case .apple:
      return nil
    case .amap:
      let target = inMainland ? GCJ02.forward(point) : point
      var components = URLComponents()
      components.scheme = "iosamap"
      components.host = "path"
      components.percentEncodedQueryItems = encodedQueryItems([
        ("sourceApplication", "Lycoris"),
        ("dlat", format(target.latitude)),
        ("dlon", format(target.longitude)),
        ("dname", cleanTitle),
        ("dev", "0"),
        ("t", "2"),
      ])
      return components.url
    case .baidu:
      let target = inMainland ? BD09.fromGCJ02(GCJ02.forward(point)) : point
      let coordType = inMainland ? "bd09ll" : "wgs84"
      let baiduTitle = sanitizeBaiduTitle(cleanTitle)
      let rawDest =
        baiduTitle.isEmpty
        ? "\(format(target.latitude)),\(format(target.longitude))"
        : "name:\(baiduTitle)|latlng:\(format(target.latitude)),\(format(target.longitude))"
      var components = URLComponents()
      components.scheme = "baidumap"
      components.host = "map"
      components.path = "/direction"
      components.percentEncodedQueryItems = encodedQueryItems([
        ("destination", rawDest),
        ("coord_type", coordType),
        ("mode", "walking"),
        ("src", "com.lycoris.maps"),
      ])
      return components.url
    case .google:
      var components = URLComponents()
      components.scheme = "comgooglemaps"
      components.host = ""
      components.percentEncodedQueryItems = encodedQueryItems([
        ("daddr", "\(format(point.latitude)),\(format(point.longitude))"),
        ("directionsmode", "walking"),
      ])
      return components.url
    }
  }

  @MainActor
  static func open(
    _ app: NavigationApp,
    destination point: GeoPoint,
    title: String,
    coordinateSpace: MapCoordinateSpace,
    completion: @escaping @MainActor (Bool) -> Void
  ) {
    if app == .apple {
      guard let coordinate = coordinateSpace.coordinate(for: point) else {
        completion(false)
        return
      }
      let item: MKMapItem
      if #available(iOS 26.0, *) {
        item = MKMapItem(
          location: CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude),
          address: nil)
      } else {
        item = MKMapItem(placemark: MKPlacemark(coordinate: coordinate))
      }
      item.name = title
      let opened = item.openInMaps(launchOptions: [
        MKLaunchOptionsDirectionsModeKey: MKLaunchOptionsDirectionsModeWalking
      ])
      completion(opened)
      return
    }
    guard let url = url(for: app, destination: point, title: title) else {
      completion(false)
      return
    }
    UIApplication.shared.open(url, options: [:]) { success in
      Task { @MainActor in completion(success) }
    }
  }

  private static func encodedQueryItems(_ pairs: [(String, String)]) -> [URLQueryItem]? {
    var items: [URLQueryItem] = []
    items.reserveCapacity(pairs.count)
    for (key, value) in pairs {
      guard let encodedKey = key.addingPercentEncoding(withAllowedCharacters: queryValueAllowed),
        let encodedValue = value.addingPercentEncoding(withAllowedCharacters: queryValueAllowed)
      else { return nil }
      items.append(URLQueryItem(name: encodedKey, value: encodedValue))
    }
    return items
  }

  private static func sanitizeTitle(_ title: String) -> String {
    let stripped = title.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }
    return String(String.UnicodeScalarView(stripped))
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func sanitizeBaiduTitle(_ title: String) -> String {
    let replaced = title.map { ch -> Character in
      ch == "|" || ch == ":" ? " " : ch
    }
    return String(replaced)
      .split(whereSeparator: \.isWhitespace)
      .joined(separator: " ")
  }

  private static func format(_ value: Double) -> String {
    String(format: "%.6f", value)
  }
}
