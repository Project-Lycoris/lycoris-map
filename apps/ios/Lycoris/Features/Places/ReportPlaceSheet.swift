import SwiftUI

struct ReportPlaceSheet: View {
  @Environment(\.dismiss) private var dismiss
  @Environment(\.lycorisAppLanguage) private var appLanguage
  let place: PlacePresentation
  let account: AccountStore
  let onSubmitted: () -> Void
  let onSessionExpired: (String) -> Void

  @State private var selectedReason: PlaceReportReason?
  @State private var detail = ""
  @State private var submitting = false
  @State private var errorMessage: String?
  @State private var now = Date()

  private var lockUntil: Date {
    account.activeReportLockUntil()
  }

  private var remainingSeconds: Int {
    max(0, Int(ceil(lockUntil.timeIntervalSince(now))))
  }

  private var isLocked: Bool {
    remainingSeconds > 0
  }

  private var detailScalarCount: Int {
    detail.unicodeScalars.count
  }

  private var needsDetail: Bool {
    selectedReason == .other
  }

  private var canSubmit: Bool {
    guard !submitting, !isLocked, let reason = selectedReason else { return false }
    let trimmed = detail.trimmingCharacters(in: .whitespacesAndNewlines)
    if reason == .other && trimmed.isEmpty { return false }
    return detailScalarCount <= PlaceReportReason.detailMaxScalars
  }

  var body: some View {
    NavigationStack {
      Form {
        Section {
          Text(
            String(
              format: String(
                appLocalized: "Report “%@” for administrator review.",
                language: appLanguage),
              place.detailTitle)
          )
          .font(.subheadline)
          .foregroundStyle(.secondary)
          .listRowBackground(Color.clear)
          .listRowInsets(EdgeInsets(top: 4, leading: 4, bottom: 4, trailing: 4))
        }

        Section(header: Text(String(appLocalized: "What is wrong with this place?", language: appLanguage))) {
          ForEach(PlaceReportReason.allCases) { reason in
            let selected = selectedReason == reason
            Button {
              selectedReason = reason
              errorMessage = nil
            } label: {
              HStack(spacing: 12) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                  .foregroundStyle(selected ? Color.accentColor : Color.secondary)
                  .imageScale(.medium)
                Text(reason.localizedLabel(language: appLanguage))
                  .foregroundStyle(.primary)
                  .multilineTextAlignment(.leading)
                Spacer()
              }
              .frame(minHeight: 44)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(submitting)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityIdentifier("report.reason.\(reason.rawValue)")
          }
        }

        Section(
          header: Text(
            needsDetail
              ? String(appLocalized: "Details (required)", language: appLanguage)
              : String(appLocalized: "Additional details (optional)", language: appLanguage)
          ),
          footer: HStack {
            Spacer()
            Text("\(detailScalarCount) / \(PlaceReportReason.detailMaxScalars)")
              .font(.caption)
              .monospacedDigit()
              .foregroundStyle(.secondary)
          }
        ) {
          TextField(
            String(
              appLocalized: "Share what changed or what needs correction…",
              language: appLanguage),
            text: $detail,
            axis: .vertical
          )
          .lineLimit(3...6)
          .disabled(submitting)
          .accessibilityIdentifier("report.detail")
          .onChange(of: detail) { _, next in
            if next.unicodeScalars.count > PlaceReportReason.detailMaxScalars {
              detail = String(next.unicodeScalars.prefix(PlaceReportReason.detailMaxScalars))
            }
            if errorMessage != nil { errorMessage = nil }
          }
        }

        if let errorMessage {
          Section {
            Text(
              isLocked
                ? "\(errorMessage) (\(String(format: String(appLocalized: "Try again in %ds", language: appLanguage), remainingSeconds)))"
                : errorMessage
            )
            .font(.subheadline)
            .foregroundStyle(.red)
            .accessibilityIdentifier("report.error")
          }
        }
      }
      .navigationTitle(String(appLocalized: "Report an issue", language: appLanguage))
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(String(appLocalized: "Cancel", language: appLanguage)) {
            dismiss()
          }
          .disabled(submitting)
          .accessibilityIdentifier("report.cancel")
        }
        ToolbarItem(placement: .confirmationAction) {
          Button {
            Task { await submit() }
          } label: {
            if submitting {
              ProgressView()
            } else if isLocked {
              Text(
                String(
                  format: String(appLocalized: "Try again in %ds", language: appLanguage),
                  remainingSeconds))
            } else {
              Text(String(appLocalized: "Submit report", language: appLanguage))
            }
          }
          .disabled(!canSubmit)
          .accessibilityIdentifier("report.submit")
        }
      }
    }
    .interactiveDismissDisabled(submitting)
    .task(id: lockUntil) {
      now = Date()
      while lockUntil > Date() {
        try? await Task.sleep(for: .seconds(1))
        guard !Task.isCancelled else { return }
        now = Date()
      }
    }
  }

  private func submit() async {
    guard !submitting, !isLocked else { return }
    guard let markerID = Int64(place.id) else {
      errorMessage = String(
        appLocalized: "This place is no longer available to report.", language: appLanguage)
      return
    }
    guard let reason = selectedReason else {
      errorMessage = String(
        appLocalized: "Please select a reason for your report.", language: appLanguage)
      return
    }
    let trimmed = detail.trimmingCharacters(in: .whitespacesAndNewlines)
    if reason == .other && trimmed.isEmpty {
      errorMessage = String(
        appLocalized: "Please describe the issue when selecting Other.", language: appLanguage)
      return
    }

    submitting = true
    errorMessage = nil
    let result = await account.reportPlace(
      markerID: markerID, reason: reason, detail: trimmed.isEmpty ? nil : trimmed)
    submitting = false

    switch result {
    case .submitted:
      dismiss()
      onSubmitted()
    case .failed(let message):
      errorMessage = message
    case .rateLimited(let message, _):
      now = Date()
      errorMessage = message
    case .sessionExpired(let message):
      dismiss()
      onSessionExpired(message)
    }
  }
}
