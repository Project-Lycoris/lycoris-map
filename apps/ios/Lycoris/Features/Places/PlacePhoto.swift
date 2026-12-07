import SwiftUI

/// Public photos load without cookies via `PlaceImageCache`; private photos arrive from the account-scoped store.
struct PlacePhoto: View {
  let place: PlacePresentation
  var authenticated = false
  var data: Data? = nil
  var photoFailed = false
  var loadPrivatePhoto: ((URL) async throws -> Data)? = nil
  @State private var loadedImage: UIImage?
  @State private var failed = false
  @State private var reloadToken = UUID()
  @State private var lightboxItem: LightboxItem?

  private struct LightboxItem: Identifiable {
    let id = UUID()
    let image: UIImage
    let title: String
  }

  private var resolvedImage: UIImage? {
    if let asset = place.photoAsset { return UIImage(named: asset) }
    if authenticated && loadPrivatePhoto == nil {
      return data.flatMap(UIImage.init(data:))
    }
    return loadedImage
  }

  var body: some View {
    Group {
      if let asset = place.photoAsset {
        Button {
          if let image = UIImage(named: asset) {
            lightboxItem = LightboxItem(image: image, title: place.title)
          }
        } label: {
          Image(asset).resizable().aspectRatio(353.0 / 198, contentMode: .fit)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Place photo")
        .accessibilityHint("Double tap to view full screen")
        .accessibilityIdentifier("place.photo")
      } else if let displayImage = resolvedImage {
        Button {
          lightboxItem = LightboxItem(image: displayImage, title: place.title)
        } label: {
          Rectangle().fill(.clear).aspectRatio(353.0 / 198, contentMode: .fit)
            .overlay { Image(uiImage: displayImage).resizable().scaledToFill() }.clipped()
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Place photo")
        .accessibilityHint("Double tap to view full screen")
        .accessibilityIdentifier("place.photo")
      } else if place.imageURL != nil {
        Rectangle().fill(.quaternary).aspectRatio(353.0 / 198, contentMode: .fit)
          .overlay {
            if failed || (loadPrivatePhoto == nil && (photoFailed || (authenticated && data != nil)))
            {
              VStack(spacing: 8) {
                Text("Photo unavailable").font(.subheadline).foregroundStyle(.secondary)
                if failed {
                  Button("Try again") { reloadToken = UUID() }
                    .font(.caption.weight(.medium))
                    .buttonStyle(.bordered)
                }
              }
            } else {
              ProgressView()
            }
          }
      }
    }
    .clipShape(RoundedRectangle(cornerRadius: 16))
    .fullScreenCover(item: $lightboxItem) { item in
      PhotoLightboxView(image: item.image, title: item.title)
    }
    .task(id: PhotoRequest(url: place.imageURL, authenticated: authenticated, token: reloadToken)) {
      loadedImage = nil
      failed = false
      guard let url = place.imageURL else { return }
      do {
        if authenticated {
          guard let loadPrivatePhoto else { return }
          let bytes = try await loadPrivatePhoto(url)
          try Task.checkCancellation()
          guard let image = UIImage(data: bytes) else { throw PlaceFailure.invalidResponse }
          loadedImage = image
        } else {
          let fallback = place.fallbackImageURLs[url]
          loadedImage = try await PlaceImageLoader.load(url, fallbackURL: fallback)
        }
      } catch {
        if !Task.isCancelled { failed = true }
      }
    }
  }

  private struct PhotoRequest: Hashable {
    let url: URL?
    let authenticated: Bool
    let token: UUID
  }
}

/// Full-screen zoomable lightbox for inspecting place photos closely.
struct PhotoLightboxView: View {
  let image: UIImage
  let title: String
  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var scale: CGFloat = 1
  @State private var lastScale: CGFloat = 1
  @State private var offset: CGSize = .zero
  @State private var lastOffset: CGSize = .zero

  var body: some View {
    NavigationStack {
      GeometryReader { geo in
        ZStack {
          Color.black.ignoresSafeArea()
          Image(uiImage: image)
            .resizable()
            .scaledToFit()
            .frame(width: geo.size.width, height: geo.size.height)
            .scaleEffect(scale)
            .offset(offset)
            .gesture(
              MagnifyGesture()
                .onChanged { value in
                  let next = min(max(1, lastScale * value.magnification), 4)
                  scale = next
                  offset = clampedOffset(offset, scale: next, in: geo.size)
                }
                .onEnded { _ in
                  lastScale = scale
                  offset = clampedOffset(offset, scale: scale, in: geo.size)
                  lastOffset = offset
                }
            )
            .simultaneousGesture(
              DragGesture(minimumDistance: 4)
                .onChanged { value in
                  guard scale > 1.01 else { return }
                  let proposed = CGSize(
                    width: lastOffset.width + value.translation.width,
                    height: lastOffset.height + value.translation.height
                  )
                  offset = clampedOffset(proposed, scale: scale, in: geo.size)
                }
                .onEnded { _ in
                  guard scale > 1.01 else { return }
                  lastOffset = offset
                }
            )
            .onTapGesture(count: 2) {
              withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
                if scale > 1.2 {
                  scale = 1
                  lastScale = 1
                  offset = .zero
                  lastOffset = .zero
                } else {
                  scale = 2.5
                  lastScale = 2.5
                  offset = .zero
                  lastOffset = .zero
                }
              }
            }
            .accessibilityLabel(title)
        }
      }
      .navigationTitle(title)
      .navigationBarTitleDisplayMode(.inline)
      .toolbarBackground(.black.opacity(0.6), for: .navigationBar)
      .toolbarBackgroundVisibility(.visible, for: .navigationBar)
      .toolbarColorScheme(.dark, for: .navigationBar)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button("Close") { dismiss() }
            .accessibilityIdentifier("place.photo.close")
        }
      }
    }
    .preferredColorScheme(.dark)
  }

  private func clampedOffset(_ proposed: CGSize, scale: CGFloat, in container: CGSize) -> CGSize {
    guard scale > 1.01 else { return .zero }
    let maxX = max(0, container.width * (scale - 1) / 2)
    let maxY = max(0, container.height * (scale - 1) / 2)
    return CGSize(
      width: min(max(proposed.width, -maxX), maxX),
      height: min(max(proposed.height, -maxY), maxY)
    )
  }
}

@MainActor
struct PlaceImageLoader {
  static func load(
    _ url: URL,
    fallbackURL: URL? = nil,
    session injectedSession: URLSession? = nil,
    cache: PlaceImageCache? = nil
  ) async throws -> UIImage {
    if let cache {
      return try await cache.load(url: url, fallbackURL: fallbackURL)
    }
    if injectedSession == nil {
      return try await PlaceImageCache.shared.load(url: url, fallbackURL: fallbackURL)
    }
    do {
      return try await fetchDirect(url, session: injectedSession!)
    } catch {
      if Task.isCancelled || error is CancellationError { throw error }
      guard let fallbackURL, fallbackURL != url else { throw error }
      return try await fetchDirect(fallbackURL, session: injectedSession!)
    }
  }

  private static func fetchDirect(_ url: URL, session: URLSession) async throws -> UIImage {
    let (data, response) = try await session.data(from: url)
    try Task.checkCancellation()
    guard (response as? HTTPURLResponse)?.statusCode == 200,
      let image = UIImage(data: data)
    else { throw PlaceFailure.invalidResponse }
    return image
  }
}

struct PlaceShareSheet: UIViewControllerRepresentable {
  let place: PlacePresentation
  func makeUIViewController(context: Context) -> UIActivityViewController {
    let items: [Any] = [place.title] + (place.shareURL.map { [$0] } ?? [])
    return UIActivityViewController(activityItems: items, applicationActivities: nil)
  }
  func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
