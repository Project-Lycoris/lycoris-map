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
  @State private var showsLightbox = false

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
          showsLightbox = true
        } label: {
          Image(asset).resizable().aspectRatio(353.0 / 198, contentMode: .fit)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Place photo")
        .accessibilityHint("Double tap to view full screen")
      } else if let displayImage = resolvedImage {
        Button {
          showsLightbox = true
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
              Text("Photo unavailable").font(.subheadline).foregroundStyle(.secondary)
            } else {
              ProgressView()
            }
          }
      }
    }
    .clipShape(RoundedRectangle(cornerRadius: 16))
    .fullScreenCover(isPresented: $showsLightbox) {
      if let image = resolvedImage {
        PhotoLightboxView(image: image, title: place.title)
      }
    }
    .task(id: PhotoRequest(url: place.imageURL, authenticated: authenticated)) {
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
  }
}

/// Full-screen zoomable lightbox for inspecting place photos closely.
struct PhotoLightboxView: View {
  let image: UIImage
  let title: String
  @Environment(\.dismiss) private var dismiss
  @State private var scale: CGFloat = 1
  @State private var lastScale: CGFloat = 1

  var body: some View {
    NavigationStack {
      ZStack {
        Color.black.ignoresSafeArea()
        Image(uiImage: image)
          .resizable()
          .scaledToFit()
          .scaleEffect(scale)
          .gesture(
            MagnifyGesture()
              .onChanged { value in
                scale = min(max(1, lastScale * value.magnification), 4)
              }
              .onEnded { _ in
                lastScale = scale
              }
          )
          .onTapGesture(count: 2) {
            withAnimation(.easeInOut(duration: 0.2)) {
              if scale > 1.2 {
                scale = 1
                lastScale = 1
              } else {
                scale = 2.5
                lastScale = 2.5
              }
            }
          }
          .accessibilityLabel(title)
      }
      .navigationTitle(title)
      .navigationBarTitleDisplayMode(.inline)
      .toolbarBackground(.black.opacity(0.6), for: .navigationBar)
      .toolbarColorScheme(.dark, for: .navigationBar)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button("Close") { dismiss() }
            .accessibilityIdentifier("place.photo.close")
        }
      }
    }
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
