import SwiftUI

struct AuthenticationView: View {
  @Bindable var store: AccountStore
  let onAuthenticated: () -> Void
  let onClose: () -> Void
  @State private var registering = false
  @State private var resetting = false

  var body: some View {
    NavigationStack {
      credentials(registering: false)
        .navigationDestination(isPresented: $resetting) {
          CredentialForm(
            store: store, registering: false, resetting: true,
            onSwitch: { resetting = false }, onForgot: {},
            onAuthenticated: onAuthenticated, onClose: onClose)
        }
        .navigationDestination(isPresented: $registering) {
          credentials(registering: true)
        }
    }
    .onChange(of: registering) { _, _ in store.message = nil }
    .onChange(of: resetting) { _, active in
      if active { store.message = nil }
    }
  }

  private func credentials(registering: Bool) -> some View {
    CredentialForm(
      store: store, registering: registering, resetting: false,
      onSwitch: { self.registering.toggle() }, onForgot: { resetting = true },
      onAuthenticated: onAuthenticated, onClose: onClose)
  }
}

private struct CredentialForm: View {
  @Bindable var store: AccountStore
  let registering: Bool
  let resetting: Bool
  let onSwitch: () -> Void
  let onForgot: () -> Void
  let onAuthenticated: () -> Void
  let onClose: () -> Void
  @State private var username = ""
  @State private var email = ""
  @State private var password = ""
  @State private var confirmation = ""
  @State private var code = ""
  @State private var sending = false
  @State private var codeExpiry: Date?
  @State private var codeError: String?
  @State private var requestID: String?
  @State private var submissionError: String?
  @State private var showingDetails = false
  @State private var now = Date()
  private var verification: Bool { registering || resetting }
  private var showCredentials: Bool { !registering || showingDetails }
  private var address: String { AccountValidation.normalizedEmail(email) }
  private var validEmail: Bool { AccountValidation.email(address) }
  private var timing: VerificationDeadlines { store.verificationTiming(for: address) }
  private var locked: Bool { verification && timing.lockedUntil > now }
  private var loginLocked: Bool { !verification && store.loginLockedUntil > now }
  private var loginLockSeconds: Int {
    max(0, Int(ceil(store.loginLockedUntil.timeIntervalSince(now))))
  }
  private var seconds: Int { max(0, Int(ceil(timing.nextSendAt.timeIntervalSince(now)))) }
  private var countdownEnd: Date {
    verification ? max(timing.nextSendAt, codeExpiry ?? .distantPast) : store.loginLockedUntil
  }
  @FocusState private var focus: Field?
  private enum Field { case email, username, password, code, confirmation }
  private var unavailable: Bool { store.isBusy || store.isChecking || sending }
  private var usernameRejected: Bool {
    registering && !AccountValidation.newUsername(username)
  }

  var body: some View {
    Form {
      if verification { emailSection }
      if showCredentials {
        credentialsSection
        submitSection
      }
      Section {
        Button(action: switchMode) {
          Text(
            resetting
              ? "Back to login"
              : registering ? "Already have an account? Login" : "No account? Register")
        }
        .disabled(unavailable)
        .accessibilityIdentifier("auth.switch")
        if !verification {
          Button("Forgot password?", action: onForgot).disabled(unavailable)
            .accessibilityIdentifier("auth.forgot")
        }
      }
    }
    .autocorrectionDisabled().textInputAutocapitalization(.never)
    .scrollDismissesKeyboard(.interactively)
    .navigationTitle(resetting ? "Reset Password" : registering ? "Register" : "Login")
    .onChange(of: address) { _, _ in
      code = ""
      codeExpiry = nil
      codeError = nil
      requestID = nil
      submissionError = nil
      showingDetails = false
      password = ""
      confirmation = ""
    }
    .task(id: countdownEnd) {
      // No periodic layout work while navigating between forms without an active timer.
      let end = countdownEnd
      now = Date()
      while !Task.isCancelled && now < end {
        do { try await Task.sleep(for: .seconds(1)) } catch { return }
        now = Date()
      }
    }
    .navigationBarTitleDisplayMode(.inline)
    .navigationBarBackButtonHidden(store.isBusy || sending)
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        Button("Close account", systemImage: "xmark", action: onClose)
          .labelStyle(.iconOnly)
          .disabled(store.isBusy || sending)
          .accessibilityIdentifier("account.close")
      }
      ToolbarItemGroup(placement: .keyboard) {
        Spacer()
        Button("Done") { focus = nil }
      }
    }
    .onDisappear {
      password = ""
      confirmation = ""
      code = ""
      focus = nil
    }
  }

  private var emailSection: some View {
    Section {
      TextField("Email", text: $email)
        .keyboardType(.emailAddress).textContentType(.emailAddress)
        .focused($focus, equals: .email).submitLabel(.next)
        .onSubmit { if validEmail { focus = .code } }
        .disabled(unavailable)
        .accessibilityIdentifier("auth.email")
      Button(action: sendCode) {
        if sending {
          HStack {
            ProgressView()
            Text("Sending code…")
          }
        } else if seconds > 0 {
          Text("Resend in \(seconds)s")
        } else {
          Text("Send code")
        }
      }
      .disabled(unavailable || seconds > 0 || !validEmail)
      .accessibilityIdentifier("auth.sendCode")
      TextField("Verification Code", text: $code)
        .keyboardType(.numberPad).textContentType(.oneTimeCode)
        .focused($focus, equals: .code)
        .onChange(of: codeExpiry) { _, expiry in
          // Focus only after SwiftUI re-enables the field following the send request.
          if expiry != nil && !unavailable { focus = .code }
        }
        .onChange(of: code) { _, value in
          let filtered = String(value.filter { $0.isASCII && $0.isNumber }.prefix(6))
          if filtered != value {
            code = filtered
            return
          }
          submissionError = nil
          guard code.count == 6, validEmail else { return }
          if registering, !showingDetails {
            if username.isEmpty { username = AccountValidation.suggestedUsername() }
            showingDetails = true
          } else {
            focus = .password
          }
        }
        .disabled(unavailable || locked || !validEmail)
        .accessibilityIdentifier("auth.verification")
    } footer: {
      VStack(alignment: .leading, spacing: 6) {
        if !email.isEmpty && !validEmail && focus != .email {
          Text("Enter a valid email address.")
        }
        if let codeError {
          Text(codeError).accessibilityIdentifier("auth.codeError")
          if let requestID {
            Text("Request ID: \(requestID)").textSelection(.enabled)
          }
        } else if let codeExpiry, !locked {
          let remaining = max(0, Int(ceil(codeExpiry.timeIntervalSince(now))))
          if remaining > 0 {
            let duration = String(format: "%d:%02d", remaining / 60, remaining % 60)
            Text("Code sent. Valid for \(duration).").accessibilityIdentifier("auth.codeSent")
          } else {
            Text("This code has expired. Request a new one.")
          }
        } else if registering && !showingDetails && !locked {
          Text("Enter the six-digit code to choose your username and password.")
        }
      }
    }
  }

  private var credentialsSection: some View {
    Section {
      if !resetting {
        TextField(registering ? "Username" : "Email or Username", text: $username)
          .textContentType(.username)
          .focused($focus, equals: .username).submitLabel(.next)
          .onSubmit { focus = .password }
          .onChange(of: username) { _, _ in submissionError = nil }
          .accessibilityIdentifier("auth.username")
      }
      SecureField(resetting ? "New password" : "Password", text: $password)
        .textContentType(verification ? .newPassword : .password)
        .focused($focus, equals: .password).submitLabel(resetting ? .next : .go)
        .onSubmit { if resetting { focus = .confirmation } else { submit() } }
        .onChange(of: password) { _, _ in submissionError = nil }
        .onAppear { if registering && focus == .code && code.count == 6 { focus = .password } }
        .accessibilityIdentifier("auth.password")
      if resetting {
        SecureField("Confirm password", text: $confirmation).textContentType(.newPassword)
          .focused($focus, equals: .confirmation).submitLabel(.go)
          .onSubmit(submit)
      }
    } footer: {
      VStack(alignment: .leading, spacing: 4) {
        if registering {
          if usernameRejected {
            Text("Usernames can't contain @.").accessibilityIdentifier("auth.usernameRule")
          } else {
            Text("You can edit the suggested username.")
          }
          Text("Use at least 8 characters and no more than 72 UTF-8 bytes.")
        } else if resetting {
          Text("Use at least 4 characters and no more than 72 UTF-8 bytes.")
          if !confirmation.isEmpty && password != confirmation {
            Text("The new passwords do not match.")
          }
        }
      }
    }
    .disabled(unavailable)
    .onChange(of: usernameRejected) { _, rejected in
      if rejected {
        AccessibilityNotification.Announcement(
          String(appLocalized: "Usernames can't contain @.")
        ).post()
      }
    }
  }

  private var submitSection: some View {
    Section {
      Button(action: submit) {
        HStack {
          Spacer(minLength: 0)
          if unavailable && !sending { ProgressView() }
          if loginLocked {
            Text("Try again in \(loginLockSeconds)s")
          } else {
            Text(resetting ? "Reset Password" : registering ? "Register" : "Login")
          }
          Spacer(minLength: 0)
        }
      }
      .disabled(!canSubmit || unavailable)
      .accessibilityIdentifier("auth.submit")
      if let message = verification ? submissionError : store.message {
        Text(message).foregroundStyle(.secondary).accessibilityIdentifier("account.message")
      }
    }
  }

  private var canSubmit: Bool {
    let identity = username.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !identity.isEmpty || resetting, !password.isEmpty, !locked, !loginLocked,
      !usernameRejected
    else { return false }
    if !verification { return true }
    guard validEmail, code.count == 6, identity.unicodeScalars.count <= 255 else { return false }
    return registering
      ? AccountValidation.registrationPassword(password)
      : password == confirmation && AccountValidation.password(password)
  }

  private func switchMode() {
    password = ""
    focus = nil
    onSwitch()
  }

  private func sendCode() {
    guard !unavailable, validEmail, seconds == 0 else { return }
    let recipient = address
    sending = true
    codeError = nil
    requestID = nil
    submissionError = nil
    Task {
      defer {
        now = Date()
        sending = false
      }
      do {
        let expiry = try await store.sendEmailCode(email: recipient, reset: resetting)
        guard recipient == address else { return }
        // Only an accepted delivery replaces the previous challenge. In particular,
        // 50322 must preserve both the prior code and the in-progress registration.
        codeExpiry = expiry
        code = ""
      } catch {
        guard recipient == address else { return }
        codeError = store.failureMessage(error)
        requestID = (error as? AccountFailure)?.requestID
      }
    }
  }

  private func submit() {
    guard canSubmit, !unavailable else { return }
    focus = nil
    submissionError = nil
    codeError = nil
    Task {
      if resetting {
        if await store.resetPassword(email: email, code: code, password: password) {
          password = ""
          confirmation = ""
          code = ""
          onSwitch()
        } else {
          submissionError = store.message
          store.message = nil
        }
      } else {
        let success = await store.authenticate(
          username: username, email: email, password: password,
          register: registering, verificationCode: code)
        if success {
          password = ""
          code = ""
          onAuthenticated()
        } else if registering {
          submissionError = store.message
          store.message = nil
          switch store.registrationFailureCode {
          case 4002:
            codeError = submissionError
            submissionError = nil
            requestID = nil
            codeExpiry = nil
            code = ""
            focus = .email
          case 4005, 4008: focus = .username
          case 4007: focus = .password
          case 40021: focus = .code
          default: break
          }
        }
      }
    }
  }
}
