import SwiftUI

/// Use the same system Liquid Glass as the map tools on iOS 26+, falling back to
/// native material on iOS 18–25 and an opaque system fill when Reduce Transparency is enabled.
struct MapPanelSurface: ViewModifier {
  let shape: UnevenRoundedRectangle
  @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

  func body(content: Content) -> some View {
    if reduceTransparency {
      content.background(Color(.secondarySystemBackground), in: shape)
    } else if #available(iOS 26.0, *) {
      content.glassEffect(in: shape)
    } else {
      content.background(.regularMaterial, in: shape)
    }
  }
}

private struct LycorisGlassSurface<S: Shape>: ViewModifier {
  let shape: S
  @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

  func body(content: Content) -> some View {
    if reduceTransparency {
      content.background(Color(.secondarySystemBackground), in: shape)
    } else if #available(iOS 26.0, *) {
      content.glassEffect(in: shape)
    } else {
      content.background(.regularMaterial, in: shape)
    }
  }
}

private struct LycorisGlassButtonStyleModifier: ViewModifier {
  let prominent: Bool

  func body(content: Content) -> some View {
    if #available(iOS 26.0, *) {
      if prominent {
        content.buttonStyle(.glassProminent)
      } else {
        content.buttonStyle(.glass)
      }
    } else {
      if prominent {
        content.buttonStyle(.borderedProminent)
      } else {
        content.buttonStyle(.bordered)
      }
    }
  }
}

extension View {
  func lycorisGlassSurface<S: Shape>(in shape: S) -> some View {
    modifier(LycorisGlassSurface(shape: shape))
  }

  func lycorisGlassButtonStyle(prominent: Bool = false) -> some View {
    modifier(LycorisGlassButtonStyleModifier(prominent: prominent))
  }
}
