import XCTest

/// Run scripts/account-regression-fixture.py first. Uses controlled network delays,
/// not production credentials or writes. Rust auth has its own integration suite.
@MainActor final class AccountRegressionUITests: LocalBackendTestCase {
  override func setUp() { continueAfterFailure = false }

  func testColdEditShowsNativeLoadingWithoutOpeningContribution() async throws {
    try await configure(["reset": true])
    let app = launch()
    try await openPlace(app)
    try await configure(["detailDelay": 3])
    app.buttons["place.edit"].tap()
    XCTAssertTrue(app.activityIndicators["contribution.loading"].waitForExistence(timeout: 2))
    attach(app, "cold-edit-loading")
    let title = app.textFields["contribution.title"]
    XCTAssertTrue(title.waitForExistence(timeout: 8))
    XCTAssertEqual(title.value as? String, "Cold Edit Fixture")
    attach(app, "cold-edit-native-form")
    app.buttons["contribution.close"].tap()
    XCTAssertTrue(app.buttons["place.edit"].waitForExistence(timeout: 3))
  }

  func testBookmarkFillsBeforeDelayedOwnerCheckCompletes() async throws {
    try await configure(["reset": true])
    let app = launch()
    try await openPlace(app)
    try await configure(["identityDelay": 4])
    let bookmark = app.buttons["place.bookmark"]
    XCTAssertEqual(bookmark.label, "Bookmark place")
    bookmark.tap()
    let saved = XCTNSPredicateExpectation(
      predicate: NSPredicate(format: "label == %@", "Remove bookmark"), object: bookmark)
    let savedResult = await XCTWaiter.fulfillment(of: [saved], timeout: 2)
    XCTAssertEqual(savedResult, .completed)
    attach(app, "bookmark-blue-immediate-feedback")
    let ready = XCTNSPredicateExpectation(
      predicate: NSPredicate(format: "enabled == true"), object: bookmark)
    let readyResult = await XCTWaiter.fulfillment(of: [ready], timeout: 8)
    XCTAssertEqual(readyResult, .completed)
    bookmark.tap()
    let removed = XCTNSPredicateExpectation(
      predicate: NSPredicate(format: "label == %@", "Bookmark place"), object: bookmark)
    let removedResult = await XCTWaiter.fulfillment(of: [removed], timeout: 2)
    XCTAssertEqual(removedResult, .completed)
  }

  /// Register availability is covered by AccountTests: scripted typing into the simulator's
  /// new-password field keeps only the first character, so no valid password can be entered here.
  func testRegistrationExplainsTheUsernameRuleWhileTyping() async throws {
    try await configure(["reset": true, "anonymous": true])
    let app = launch()
    let account = app.buttons["map.account"]
    XCTAssertTrue(account.waitForExistence(timeout: 5))
    account.tap()
    let switchMode = app.buttons["auth.switch"]
    XCTAssertTrue(switchMode.waitForExistence(timeout: 8))
    switchMode.tap()
    let email = app.textFields["auth.email"]
    XCTAssertTrue(email.waitForExistence(timeout: 5))
    email.tap()
    email.typeText("new@example.invalid")
    XCTAssertFalse(app.secureTextFields["auth.password"].exists)
    app.buttons["auth.sendCode"].tap()
    XCTAssertTrue(app.staticTexts["auth.codeSent"].waitForExistence(timeout: 5))
    // The code input should have focus, with no need to tap it.
    app.typeText("123456")
    let rule = app.staticTexts["auth.usernameRule"]
    XCTAssertFalse(rule.exists)

    let username = app.textFields["auth.username"]
    XCTAssertTrue(username.waitForExistence(timeout: 3))
    let suggested = try XCTUnwrap(username.value as? String)
    XCTAssertTrue(suggested.hasPrefix("Lycoris_"))
    username.tap()
    username.typeText("@")
    XCTAssertTrue(rule.waitForExistence(timeout: 3))
    XCTAssertEqual(rule.label, "Usernames can't contain @.")
    XCTAssertFalse(app.buttons["auth.submit"].isEnabled)
    attach(app, "register-username-rule")

    username.typeText(XCUIKeyboardKey.delete.rawValue)
    XCTAssertEqual(username.value as? String, suggested)
    let cleared = XCTNSPredicateExpectation(
      predicate: NSPredicate(format: "exists == false"), object: rule)
    let clearedResult = await XCTWaiter.fulfillment(of: [cleared], timeout: 3)
    XCTAssertEqual(clearedResult, .completed)
    app.buttons["account.close"].tap()
  }

  func testUnconfirmedResendKeepsThePriorCodeAndPassword() async throws {
    try await configure(["reset": true, "anonymous": true])
    let app = launch()
    app.buttons["map.account"].tap()
    let register = app.buttons["auth.switch"]
    XCTAssertTrue(register.waitForExistence(timeout: 8))
    register.tap()
    let email = app.textFields["auth.email"]
    XCTAssertTrue(email.waitForExistence(timeout: 4))
    email.tap()
    email.typeText("retry@example.invalid")
    let send = app.buttons["auth.sendCode"]
    send.tap()
    XCTAssertTrue(app.staticTexts["auth.codeSent"].waitForExistence(timeout: 5))
    app.typeText("123456")
    let password = app.secureTextFields["auth.password"]
    XCTAssertTrue(password.waitForExistence(timeout: 3))
    password.tap()
    password.typeText("a")
    let masked = try XCTUnwrap(password.value as? String)
    XCTAssertFalse(masked.isEmpty || masked == password.placeholderValue)
    let passwordRule = app.staticTexts["auth.passwordRule"]
    XCTAssertTrue(passwordRule.waitForExistence(timeout: 3))
    XCTAssertEqual(passwordRule.label, "Password too short. Use at least 8 characters.")
    XCTAssertFalse(app.buttons["auth.submit"].isEnabled)
    try await configure(["uncertainDelivery": true])
    send.tap()
    let error = app.staticTexts["auth.codeError"]
    XCTAssertTrue(error.waitForExistence(timeout: 4))
    XCTAssertTrue(error.label.contains("previous code"))
    XCTAssertFalse(send.isEnabled)
    XCTAssertEqual(app.textFields["auth.verification"].value as? String, "123456")
    XCTAssertEqual(password.value as? String, masked)
    app.buttons["account.close"].tap()
  }

  func testMailFailureStaysOnRecoveryFormButCooldownFollowsEmail() async throws {
    try await configure(["reset": true, "anonymous": true])
    let app = launch()
    let account = app.buttons["map.account"]
    XCTAssertTrue(account.waitForExistence(timeout: 5))
    account.tap()
    let forgot = app.buttons["auth.forgot"]
    XCTAssertTrue(forgot.waitForExistence(timeout: 8))
    forgot.tap()
    let email = app.textFields["auth.email"]
    XCTAssertTrue(email.waitForExistence(timeout: 4))
    email.tap()
    email.typeText("unavailable@example.invalid")
    let send = app.buttons["auth.sendCode"]
    send.tap()
    let error = app.staticTexts["auth.codeError"]
    XCTAssertTrue(error.waitForExistence(timeout: 4))
    XCTAssertTrue(error.label.contains("temporarily unavailable"))
    XCTAssertFalse(send.isEnabled)
    // The 90-second header overrides the 5-second JSON hint. Each poll reads a single
    // accessibility snapshot so a 90 → 89 tick can't invalidate both alternatives.
    let countdown = XCTNSPredicateExpectation(
      predicate: NSPredicate(format: "label MATCHES %@", "Resend in (90|8[0-9])s"), object: send)
    let result = await XCTWaiter.fulfillment(of: [countdown], timeout: 3)
    XCTAssertEqual(result, .completed, send.label)
    app.navigationBars.buttons.element(boundBy: 0).tap()
    XCTAssertTrue(forgot.waitForExistence(timeout: 4))
    XCTAssertFalse(error.exists)
    XCTAssertFalse(app.staticTexts["account.message"].exists)
    app.buttons["auth.switch"].tap()
    XCTAssertTrue(email.waitForExistence(timeout: 4))
    email.tap()
    email.typeText("UNAVAILABLE@example.invalid")
    XCTAssertFalse(send.isEnabled)
    XCTAssertTrue(send.label.hasPrefix("Resend in "))
    XCTAssertFalse(error.exists)
    app.buttons["account.close"].tap()
  }

  private func launch() -> XCUIApplication {
    let app = XCUIApplication()
    app.launchArguments = [
      "-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-lycoris-test-center",
      "31.2304,121.4737", "-lycoris.language", "en",
    ]
    app.launch()
    XCTAssertTrue(app.buttons["map.panel.handle"].waitForExistence(timeout: 10))
    return app
  }

  private func openPlace(_ app: XCUIApplication) async throws {
    let search = app.textFields["map.search"]
    XCTAssertTrue(search.waitForExistence(timeout: 5))
    search.tap()
    search.typeText("Cold Edit Fixture")
    let row = app.buttons["place.row.1"]
    XCTAssertTrue(row.waitForExistence(timeout: 8))
    row.tap()
    let bookmark = app.buttons["place.bookmark"]
    XCTAssertTrue(bookmark.waitForExistence(timeout: 5))
    let ready = XCTNSPredicateExpectation(
      predicate: NSPredicate(format: "enabled == true"), object: bookmark)
    let readyResult = await XCTWaiter.fulfillment(of: [ready], timeout: 5)
    XCTAssertEqual(readyResult, .completed)
  }

  private func configure(_ fields: [String: Any]) async throws {
    let url = URL(string: "http://127.0.0.1:8080/__ui_fixture")!
    let session = URLSession(configuration: .ephemeral)
    let (data, response) = try await session.data(from: url)
    guard (response as? HTTPURLResponse)?.statusCode == 200,
      let fixture = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      fixture["fixture"] as? String == "lycoris-account-regression"
    else { throw XCTSkip("Start scripts/account-regression-fixture.py on loopback first") }
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.httpBody = try JSONSerialization.data(withJSONObject: fields)
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    let (_, updated) = try await session.data(for: request)
    XCTAssertEqual((updated as? HTTPURLResponse)?.statusCode, 200)
  }

  private func attach(_ app: XCUIApplication, _ name: String) {
    let attachment = XCTAttachment(screenshot: app.screenshot())
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
  }
}
