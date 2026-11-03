import Combine
import Foundation

private actor SettingsRequests {
  var calls: [(String, [JSONValue])] = []
  var failure: String?
  var responses: [String: JSONValue] = [:]
  private var delayedMethod: String?
  private var continuation: CheckedContinuation<Void, Never>?
  var waiting: Bool { continuation != nil }
  func fail(_ method: String?) { failure = method }
  func respond(_ method: String, _ value: JSONValue) { responses[method] = value }
  func delay(_ method: String) { delayedMethod = method }
  func finish() {
    delayedMethod = nil
    continuation?.resume()
    continuation = nil
  }
  func request(_ method: String, _ args: [JSONValue]) async throws -> JSONValue {
    calls.append((method, args))
    if method == delayedMethod { await withCheckedContinuation { continuation = $0 } }
    if method == failure {
      throw NSError(domain: "synthetic", code: 1,
        userInfo: [NSLocalizedDescriptionKey: "합성 설정 실패"])
    }
    if let response = responses[method] { return response }
    if method == "default-comment-rules" { return .array([savedRule]) }
    if method == "comment-rules-preview" {
      return .object(["result": .object([
        "hidden": .bool(true), "matchedActor": .string("예시 작성자"),
        "hiddenReason": .string("blocklist"), "title": .string("합성 결과"),
        "description": .string("합성 설명"),
      ])])
    }
    return .null
  }
}

private let savedRule: JSONValue = .object([
  "id": .string("saved-rule"), "name": .string("저장된 규칙"), "enabled": .bool(true),
  "pattern": .string("(?<actor>.*)"), "flags": .string(" i "),
  "titleTemplate": .string("${actor}님이 언급했습니다"),
  "actorFilter": .object(["mode": .string("blocklist"), "names": .array([.string("예시 작성자")])]),
])
private func snapshot(rules: [JSONValue] = [savedRule]) -> JSONValue {
  .object([
    "accounts": .array([]), "notifications": .array([]),
    "settings": .object([
      "notificationRules": .array(rules), "hideOwnActivity": .bool(true),
      "desktopNotifications": .bool(false),
    ]),
  ])
}

@main struct SettingsFlowTests {
  @MainActor static func main() async {
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message)
      checked += 1
    }
    let requests = SettingsRequests()
    let session = NativeSession()
    _ = session.applySnapshot(snapshot())
    let operations = NativeOperations(request: { try await requests.request($0, $1) }, openURL: { _, _ in })
    let preferences = SettingsStore(session: session, operations: operations)
    let rules = CommentRulesStore(session: session, operations: operations)

    await preferences.updateSetting("hideOwnActivity", false)
    let settingCall = await requests.calls.last
    expect(settingCall?.0 == "settings", "setting mutations use the existing Rust settings command")
    expect(settingCall?.1 == [.object(["hideOwnActivity": .bool(false)])], "only the changed setting is sent")
    expect(!preferences.isUpdating("hideOwnActivity"), "setting busy state ends after completion")
    expect(preferences.value(for: "hideOwnActivity"), "request completion does not replace ordered server state")
    expect(preferences.value(for: "missing", default: true), "missing settings retain their declared display default")

    var draft = CommentRuleDraft(savedRule)
    draft.actorNames = " 예시 작성자 \n\n 다른 작성자 "
    rules.drafts = [draft]
    expect(await rules.saveRules(), "successful rule save is acknowledged")
    let saveCall = await requests.calls.last
    expect(saveCall?.0 == "settings", "rule save shares the settings mutation boundary")
    expect(saveCall?.1.first?["notificationRules"].array.count == 1, "rule ordering and count are forwarded")
    expect(saveCall?.1.first?["notificationRules"].array.first?["flags"] == .string("i"), "flags trim at serialization")
    expect(saveCall?.1.first?["notificationRules"].array.first?["actorFilter"]["names"]
      == .array([.string("예시 작성자"), .string("다른 작성자")]), "actor names trim and omit blank lines")
    expect(rules.status == "규칙을 저장했어요." && session.snapshot == snapshot(),
      "save feedback does not copy draft or mutation responses into server state")
    rules.sample = "원본 댓글 전체"
    await rules.previewDrafts()
    expect(rules.preview?["hidden"] == .bool(true), "preview consumes the Rust decision")
    let previewCall = await requests.calls.last
    expect(previewCall?.0 == "comment-rules-preview", "preview uses the independent core preview operation")
    expect(previewCall?.1.first?["text"] == .string("원본 댓글 전체"), "preview sends the whole original comment")
    expect(rules.previewPresentation?.actorName == "예시 작성자"
      && rules.previewPresentation?.hiddenReason == "숨길 이름 목록에 있어요."
      && rules.previewPresentation?.title == "합성 결과"
      && rules.previewPresentation?.description == "합성 설명",
      "preview presentation exposes named values without rerunning core decisions")
    await rules.resetDrafts()
    expect(rules.drafts.first?.ruleID == "saved-rule", "default rules become named editable drafts")
    expect(rules.drafts.first?.id != draft.id, "default replacement creates independent editor identity")
    expect(!rules.hasPreview && rules.status == "기본 규칙을 불러왔어요. 적용하려면 저장하세요.",
      "reset hides the prior result and explains that saving is still required")
    await requests.fail("settings")
    let draftsBeforeFailure = rules.drafts.map(\.value)
    expect(!(await rules.saveRules()), "failed save reports failure")
    expect(operations.error == "합성 설정 실패", "failed save retains the recoverable error")
    expect(!rules.isBusy && rules.drafts.map(\.value) == draftsBeforeFailure,
      "failed save releases busy state and preserves the editable draft")
    await requests.fail(nil)

    let permissionRequests = SettingsRequests()
    let permissionOperations = NativeOperations(
      request: { try await permissionRequests.request($0, $1) }, openURL: { _, _ in })
    let permissionSettings = SettingsStore(session: session, operations: permissionOperations)
    await permissionRequests.delay("notification-enable")
    let enabling = Task { await permissionSettings.updateSetting("desktopNotifications", true) }
    while !(await permissionRequests.waiting) { await Task.yield() }
    expect(permissionSettings.isUpdating("desktopNotifications"), "permission waiting belongs to the setting operation lifetime")
    await permissionSettings.updateSetting("desktopNotifications", true)
    expect(await permissionRequests.calls.map(\.0) == ["notification-enable"],
      "duplicate enable cannot start another permission or settings request")
    await permissionRequests.finish()
    await enabling.value
    let permissionCalls = await permissionRequests.calls
    expect(permissionCalls.map(\.0) == ["notification-enable", "settings"],
      "notification permission succeeds before saving the enabled setting")
    expect(permissionCalls.last?.1 == [.object(["desktopNotifications": .bool(true)])],
      "successful permission saves the original intended value")
    expect(!permissionSettings.isUpdating("desktopNotifications"), "permission and save release the entire flow")
    expect(!permissionSettings.value(for: "desktopNotifications"), "permission completion cannot fabricate server acknowledgement")
    await permissionSettings.updateSetting("desktopNotifications", false)
    expect(await permissionRequests.calls.map(\.0) == ["notification-enable", "settings", "settings"],
      "turning notifications off skips permission and still saves the setting")
    await permissionRequests.fail("notification-enable")
    let beforePermissionFailure = await permissionRequests.calls.count
    await permissionSettings.updateSetting("desktopNotifications", true)
    expect(await permissionRequests.calls.count == beforePermissionFailure + 1,
      "permission failure never attempts the settings mutation")
    expect(permissionOperations.error == "합성 설정 실패" && !permissionSettings.isUpdating("desktopNotifications"),
      "permission failure surfaces its error and restores controls")
    expect(SettingUpdatePlan(key: "desktopNotifications", value: true) == .enableNotificationsThenSave
      && SettingUpdatePlan(key: "desktopNotifications", value: false) == .save
      && SettingUpdatePlan(key: "hideOwnActivity", value: true) == .save,
      "the complete permission decision is independent of request execution")

    await requests.delay("login")
    let login = Task { await preferences.setOpenAtLogin(true) }
    while !(await requests.waiting) { await Task.yield() }
    expect(preferences.isUpdatingLogin && !preferences.openAtLogin, "login preference changes only after host success")
    let loginCalls = await requests.calls.count
    await preferences.setOpenAtLogin(false)
    expect(await requests.calls.count == loginCalls, "duplicate login operation cannot overtake the pending setting")
    await requests.finish()
    await login.value
    expect(preferences.openAtLogin && !preferences.isUpdatingLogin, "successful login request updates its display state")
    await requests.fail("login")
    await preferences.setOpenAtLogin(false)
    expect(preferences.openAtLogin && operations.error == "합성 설정 실패", "failed login leaves the last acknowledged state")
    await requests.fail(nil)
    await requests.respond("install-cli", .object(["path": .string("/synthetic/bin/nuuasify")]))
    await preferences.installCLI()
    expect(preferences.cliPath == "/synthetic/bin/nuuasify" && operations.message.hasPrefix("CLI를 설치"),
      "CLI installation renders the structured path and success feedback")
    await requests.respond("install-cli", .string("/synthetic/legacy/nuuasify"))
    await preferences.installCLI()
    expect(preferences.cliPath == "/synthetic/legacy/nuuasify", "CLI installation retains the legacy string response")
    await requests.fail("install-cli")
    await preferences.installCLI()
    expect(preferences.cliPath == "/synthetic/legacy/nuuasify" && !preferences.isInstallingCLI,
      "failed CLI installation preserves the acknowledged path and releases busy state")
    await requests.fail(nil)
    await preferences.testNotification()
    expect(operations.message == "테스트 알림을 요청했어요. macOS 알림 설정과 배너를 확인하세요.",
      "test notification describes the request without claiming an observed banner")
    operations.message = "보존할 안내"
    await requests.fail("test-notification")
    await preferences.testNotification()
    expect(operations.message == "보존할 안내", "failed test notification does not show success feedback")
    await requests.fail(nil)
    await preferences.openNotificationSettings()
    expect(await requests.calls.last?.0 == "notification-settings", "notification settings delegates to the OS host")

    let editor = CommentRulesStore(session: session, operations: operations)
    expect(!editor.isEditing && editor.drafts.isEmpty, "rule drafts are unseeded before first editor entry")
    editor.openEditor()
    let initialIdentity = editor.drafts[0].id
    expect(editor.isEditing && editor.drafts[0].name == "저장된 규칙", "first editor entry derives its initial draft from saved rules")
    editor.drafts[0].name = "편집 중인 규칙"
    editor.drafts[0].ruleID = "edited-id"
    var refreshedRule = savedRule.object
    refreshedRule["name"] = .string("새로 동기화된 규칙")
    _ = session.applySnapshot(snapshot(rules: [.object(refreshedRule)]))
    editor.toggleEditor()
    editor.openEditor()
    expect(editor.drafts[0].name == "편집 중인 규칙" && editor.drafts[0].id == initialIdentity,
      "server refresh and editor reentry cannot replace edits or their stable identity")
    expect(editor.savedRules[0]["name"].string == "새로 동기화된 규칙" && editor.enabledSavedRuleCount == 1,
      "saved summary follows the ordered snapshot independently of drafts")
    editor.addRule()
    let secondIdentity = editor.drafts[1].id
    expect(editor.drafts.count == 2 && editor.drafts[1].ruleID.hasPrefix("rule-")
      && editor.drafts[1].titleTemplate == "${actor}님이 이 티켓을 언급했습니다",
      "new rule retains the existing defaults and independent editor identity")
    editor.moveRule(initialIdentity, by: -1)
    expect(editor.drafts[0].id == initialIdentity, "moving beyond the first boundary is a no-op")
    editor.moveRule(initialIdentity, by: 1)
    expect(editor.drafts.map(\.id) == [secondIdentity, initialIdentity], "moving a rule preserves draft identities and content")
    editor.moveRule(initialIdentity, by: 1)
    expect(editor.drafts.last?.id == initialIdentity, "moving beyond the last boundary is a no-op")
    editor.removeRule(secondIdentity)
    expect(editor.drafts.map(\.id) == [initialIdentity], "removal targets editor identity rather than editable rule ID")
    for _ in 0..<25 { editor.addRule() }
    expect(editor.drafts.count == 20 && !editor.canAddRule, "the same twenty-rule limit guards both UI and action")
    let identities = editor.drafts.map(\.id)
    expect(Set(identities).count == 20, "new rows never share editor identity")
    await editor.previewDrafts()
    let previousPreview = editor.preview
    let previousStatus = editor.status
    await requests.fail("comment-rules-preview")
    await editor.previewDrafts()
    expect(editor.hasPreview && editor.preview == previousPreview && editor.status == previousStatus,
      "failed preview preserves the last successful result and explanatory status")
    await requests.fail("default-comment-rules")
    await editor.resetDrafts()
    expect(editor.drafts.map(\.id) == identities && editor.hasPreview,
      "failed default lookup preserves edits and the last preview")
    await requests.fail(nil)
    let beforeDiscard = await requests.calls.count
    editor.discardDrafts()
    expect(editor.drafts.count == 1 && editor.drafts[0].name == "새로 동기화된 규칙"
      && editor.drafts[0].id != initialIdentity && !editor.hasPreview,
      "discard replaces only local drafts from the latest saved snapshot")
    expect(await requests.calls.count == beforeDiscard, "discard never saves or fetches settings")
    let beforeReset = await requests.calls.count
    await editor.resetDrafts()
    expect(editor.drafts[0].name == "저장된 규칙" && session.settings["notificationRules"].array[0]["name"].string == "새로 동기화된 규칙",
      "default reset only replaces the draft without mutating saved settings")
    expect(await requests.calls.dropFirst(beforeReset).map(\.0) == ["default-comment-rules"],
      "default reset performs one lookup and requires an explicit save")
    await requests.respond("comment-rules-preview", .object(["result": .null]))
    await editor.previewDrafts()
    expect(editor.hasPreview && editor.previewPresentation == nil,
      "an unmatched preview is an acknowledged empty result, not an unperformed preview")
    var displayDraft = draft
    expect(displayDraft.actorFilterSummary == "2개 이름 숨김", "rule summary counts nonempty actor names")
    displayDraft.actorMode = "all"
    expect(displayDraft.actorFilterSummary == "이름 필터 없음", "all-actor mode has no name-filter summary")
    displayDraft.actorMode = "allowlist"
    expect(displayDraft.actorFilterSummary == "2개 이름 만 표시", "allowlist summary preserves the original display text")

    await requests.delay("comment-rules-preview")
    let pendingPreview = Task { await editor.previewDrafts() }
    while !(await requests.waiting) { await Task.yield() }
    let pendingIdentity = editor.drafts[0].id
    let callsBeforeDuplicate = await requests.calls.count
    await editor.saveRules()
    editor.addRule()
    editor.removeRule(pendingIdentity)
    expect(editor.isBusy && editor.drafts.map(\.id) == [pendingIdentity],
      "preview and save share one editing operation lifetime and protect button mutations")
    expect(await requests.calls.count == callsBeforeDuplicate, "pending preview blocks duplicate save requests")
    await requests.finish()
    await pendingPreview.value
    expect(!editor.isBusy, "preview completion restores editor controls")

    var preferenceChanges = 0
    var editorChanges = 0
    let preferenceObservation = preferences.objectWillChange.sink { preferenceChanges += 1 }
    let editorObservation = editor.objectWillChange.sink { editorChanges += 1 }
    _ = session.applySnapshot(snapshot(rules: []))
    expect(preferenceChanges > 0 && editorChanges > 0 && editor.savedRules.isEmpty,
      "feature-observed views receive authoritative changes without observing the whole AppStore")
    withExtendedLifetime((preferenceObservation, editorObservation)) {}
    print("native settings/rules flow tests: \(checked) passed")
  }
}
