import SwiftUI

/// Horizontal map filter bar for quick multi-category and "Open now" filtering.
struct MapFilterBar: View {
  @Environment(\.lycorisAppLanguage) private var appLanguage
  let selectedCategories: Set<PlaceCategory>
  let openNowOnly: Bool
  let onToggleCategory: (PlaceCategory) -> Void
  let onToggleOpenNow: () -> Void
  let onClear: () -> Void

  private static let filterCategories: [PlaceCategory] = [.toilet, .nursing, .medical]

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        ForEach(Self.filterCategories, id: \.self) { category in
          let active = selectedCategories.contains(category)
          filterChip(
            title: PlaceAccessibility.categoryLabel(category, language: appLanguage),
            systemImage: symbolName(for: category),
            selected: active,
            identifier: "map.filter.\(category.rawValue)"
          ) {
            onToggleCategory(category)
          }
        }
        filterChip(
          title: String(appLocalized: "Open now", language: appLanguage),
          systemImage: "clock",
          selected: openNowOnly,
          identifier: "map.filter.openNow",
          action: onToggleOpenNow
        )
        if !selectedCategories.isEmpty || openNowOnly {
          Button {
            onClear()
          } label: {
            Label(
              String(appLocalized: "Clear", language: appLanguage),
              systemImage: "xmark.circle.fill"
            )
            .font(.subheadline.weight(.medium))
            .foregroundStyle(.primary)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .lycorisGlassSurface(in: Capsule())
            .frame(minHeight: 44)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("map.filter.clear")
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 4)
    }
  }

  private func filterChip(
    title: String,
    systemImage: String,
    selected: Bool,
    identifier: String,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 5) {
        Image(systemName: systemImage)
          .font(.caption.weight(.semibold))
        Text(title)
          .font(.subheadline.weight(.medium))
          .lineLimit(1)
      }
      .foregroundStyle(selected ? .white : .primary)
      .padding(.horizontal, 12)
      .padding(.vertical, 8)
      .background {
        if selected {
          Capsule().fill(Color.accentColor)
        } else {
          Capsule().fill(.clear).lycorisGlassSurface(in: Capsule())
        }
      }
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(selected ? [.isSelected] : [])
    .accessibilityIdentifier(identifier)
  }

  private func symbolName(for category: PlaceCategory) -> String {
    switch category {
    case .toilet: "figure.roll"
    case .nursing: "figure.and.child.holdinghands"
    case .medical: "cross.case"
    case .other: "mappin"
    }
  }
}
