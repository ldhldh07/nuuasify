import Foundation

private func value(_ string: String) -> JSONValue {
  try! JSONDecoder().decode(JSONValue.self, from: Data(string.utf8))
}
private let fixture = value(
  """
  {"accounts":[{"id":"account","name":"합성 계정","provider":"atlassian"}],"notifications":[{"id":42,"accountId":"account","product":"jira","read":false,"title":"합성 댓글","description":"본문 주체는 Rust에서 처리","url":"https://example.test/browse/TEST-1","timestamp":"2026-11-02T02:00:00Z"}],"settings":{"markAsReadOnOpen":true,"notificationRules":[]},"online":true}
  """)
private actor Requests {
  var calls: [(String, [JSONValue])] = []
  var activeReads = 0
  var maximumReads = 0
  var contextStarted = false
  var failFirstRead = false
  var failOpen = false
  func setOpenFailure(_ fail: Bool) { failOpen = fail }
  func setReadFailure() { failFirstRead = true }
  func request(_ method: String, _ args: [JSONValue]) async throws -> JSONValue {
    calls.append((method, args))
    if method == "open" && failOpen {
      throw NSError(
        domain: "synthetic", code: 2, userInfo: [NSLocalizedDescriptionKey: "합성 링크 열기 실패"])
    }
    if method == "full-context" {
      if args.first?["key"].string.hasPrefix("FAIL") == true {
        throw NSError(
          domain: "synthetic", code: 3, userInfo: [NSLocalizedDescriptionKey: "합성 상세 실패"])
      }
      contextStarted = true
      try await Task.sleep(nanoseconds: 60_000_000)
      return value("{\"description\":{\"text\":\"old account content\"}}")
    }
    if method == "read" {
      activeReads += 1
      maximumReads = max(maximumReads, activeReads)
      defer { activeReads -= 1 }
      try await Task.sleep(nanoseconds: 20_000_000)
      if failFirstRead {
        failFirstRead = false
        throw NSError(
          domain: "synthetic", code: 1, userInfo: [NSLocalizedDescriptionKey: "합성 읽음 실패"])
      }
      return fixture
    }
    if method == "comment-rules-preview" {
      return value("{\"result\":{\"hidden\":true,\"matchedActor\":\"본문 작성자\"},\"rules\":[]}")
    }
    if method == "state" { return fixture }
    return .null
  }
}
private actor DelayedResponse {
  var calls: [(String, [JSONValue])] = []
  let delayedMethod: String
  private var response: CheckedContinuation<JSONValue, Never>?
  var waiting: Bool { response != nil }
  init(_ method: String) { delayedMethod = method }
  func request(_ method: String, _ args: [JSONValue]) async -> JSONValue {
    calls.append((method, args))
    if method == delayedMethod { return await withCheckedContinuation { response = $0 } }
    if method == "state" { return fixture }
    return .null
  }
  func finish(_ value: JSONValue) {
    response?.resume(returning: value)
    response = nil
  }
}
private actor ControlledReads {
  private var replies: [CheckedContinuation<JSONValue, Error>] = []
  var calls: [[JSONValue]] = []
  var waiting: Bool { !replies.isEmpty }
  func request(_ method: String, _ args: [JSONValue]) async throws -> JSONValue {
    if method == "state" { return fixture }
    guard method == "read" else { return .null }
    calls.append(args)
    return try await withCheckedThrowingContinuation { replies.append($0) }
  }
  func finish(_ response: JSONValue = fixture) { replies.removeFirst().resume(returning: response) }
  func fail() {
    replies.removeFirst().resume(throwing: NSError(
      domain: "synthetic", code: 4, userInfo: [NSLocalizedDescriptionKey: "합성 읽음 거절"]))
  }
}
private actor ControlledNotificationReloads {
  private var replies: [CheckedContinuation<JSONValue, Error>] = []
  var calls: [(String, [JSONValue])] = []
  var waiting: Bool { !replies.isEmpty }
  func request(_ method: String, _ args: [JSONValue]) async throws -> JSONValue {
    calls.append((method, args))
    if method == "refresh" {
      return try await withCheckedThrowingContinuation { replies.append($0) }
    }
    if method == "read" {
      throw NSError(domain: "synthetic", code: 500,
        userInfo: [NSLocalizedDescriptionKey: "합성 읽음 실패"])
    }
    return .null
  }
  func finish() { replies.removeFirst().resume(returning: .null) }
  func fail() {
    replies.removeFirst().resume(throwing: NSError(domain: "synthetic", code: 500,
      userInfo: [NSLocalizedDescriptionKey: "합성 알림 조회 실패"]))
  }
}
@main struct StoreTests {
  @MainActor static func main() async {
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message)
      checked += 1
    }
    let accountProjection = NativeSession()
    _ = accountProjection.applySnapshot(fixture)
    accountProjection.setPendingReads(["account:42": .init(sequence: 1, isRead: true)])
    expect(accountProjection.accounts.map(\.id) == ["account"] && accountProjection.online
      && accountProjection.displayedSnapshot["notifications"].array[0]["read"].bool,
      "account and connection state remain independent of optimistic notification reads")
    accountProjection.demo = NativeDemoContent(snapshot: value(
      "{\"accounts\":[{\"id\":\"sample\"}],\"notifications\":[],\"online\":false}"), boards: [:])
    expect(accountProjection.accounts.map(\.id) == ["sample"] && !accountProjection.online
      && accountProjection.connectedAccounts.map(\.id) == ["account"],
      "account and online projections use demo values while real connected accounts retain their source")
    let figmaStore = AppStore(request: { _, _ in .null }, openURL: { _, _ in })
    let inbox = figmaStore.inbox
    expect(!inbox.availableProducts.contains("figma"), "Figma is absent until its account is connected")
    figmaStore.receive(frame: value(#"""
      {"event":"changed","value":{"accounts":[
        {"id":"atlassian","provider":"atlassian","hasOlder":true,"lastSyncAt":1},
        {"id":"figma","provider":"figma","lastSyncAt":1}
      ],"notifications":[
        {"id":"comment","accountId":"figma","product":"figma","title":"합성 Figma 댓글","url":"https://www.figma.com/design/test?comment-id=42"},
        {"id":"jira","accountId":"atlassian","product":"jira","title":"합성 Jira 알림"}
      ],"online":true}}
      """#))
    expect(inbox.availableProducts.contains("figma"),
      "Figma is available as a notification filter after connecting its account")
    inbox.product = "figma"
    expect(inbox.rows.map(\.id) == ["product:figma", "figma:comment"]
      && inbox.visibleNotifications.first?.destination == "https://www.figma.com/design/test?comment-id=42",
      "the Figma product filter shows its row with the original comment destination")
    inbox.setInboxMode(false)
    expect(inbox.rows.map(\.id) == ["product:figma"] && inbox.olderAccounts.isEmpty,
      "all mode collapses Figma and excludes other providers from Figma history")
    inbox.toggleProduct("figma")
    expect(inbox.rows.map(\.id) == ["product:figma", "figma:comment"],
      "a Figma disclosure expands independently")
    inbox.setProduct("figma", selected: true)
    figmaStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    expect(inbox.product == "all" && inbox.selectedProducts.isEmpty && !inbox.availableProducts.contains("figma"),
      "disconnecting the last Figma account removes its filter and selection")
    let disclosureRequests = Requests()
    let disclosureStore = AppStore(
      request: { try await disclosureRequests.request($0, $1) }, openURL: { _, _ in })
    expect(disclosureStore.work.expandedGroupIDs.isEmpty, "all work groups start collapsed, including new classifications")
    disclosureStore.work.toggleGroup("in-progress")
    expect(disclosureStore.work.expandedGroupIDs == ["in-progress"],
      "opening one work group leaves other groups collapsed")
    disclosureStore.work.toggleGroup("backlog")
    expect(disclosureStore.work.expandedGroupIDs == ["in-progress", "backlog"],
      "multiple work groups can be expanded independently")
    disclosureStore.work.toggleGroup("in-progress")
    expect(disclosureStore.work.expandedGroupIDs == ["backlog"],
      "closing a work group preserves the other group's choice")
    expect(await disclosureRequests.calls.isEmpty,
      "work disclosures are presentation state and never invoke the service")
    disclosureStore.selectPage(.accounts)
    disclosureStore.selectPage(.work)
    await disclosureStore.work.refreshWork()
    disclosureStore.receive(frame: value(#"{"event":"work-changed","value":{"loaded":true,"accounts":[]}}"#))
    await Task.yield()
    expect(disclosureStore.work.expandedGroupIDs == ["backlog"],
      "page navigation, refresh and work events preserve work disclosures")
    disclosureStore.work.selectMode("tickets")
    disclosureStore.query = "합성 검색"
    disclosureStore.work.selectMode("mine")
    disclosureStore.query = ""
    expect(disclosureStore.work.expandedGroupIDs == ["backlog"],
      "view and search changes preserve the selected work disclosures")
    let newSession = AppStore(request: { _, _ in .null }, openURL: { _, _ in })
    expect(newSession.work.expandedGroupIDs.isEmpty,
      "a new app session starts collapsed without persisting settings")
    let presentation = AppStore(request: { _, _ in .null }, openURL: { _, _ in })
    func showInbox(accounts: String, notifications: String = "[]", online: Bool = true) {
      presentation.receive(frame: value("""
        {"event":"changed","value":{"accounts":\(accounts),"notifications":\(notifications),"online":\(online)}}
        """))
    }
    expect(presentation.inbox.isInitialInboxLoading && presentation.inbox.inboxPresentationStatus == .loading,
      "unhydrated inbox shows loading instead of welcome")
    showInbox(accounts: "[]")
    expect(!presentation.inbox.isInitialInboxLoading && presentation.inbox.inboxPresentationStatus == .welcome
      && presentation.inbox.connectionDotStatus == .neutral,
      "hydrated accountless inbox welcomes with neutral connection status")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":null,"syncing":true}]"#)
    expect(presentation.inbox.isInitialInboxLoading && presentation.inbox.inboxPresentationStatus == .loading
      && presentation.inbox.connectionDotStatus == .neutral,
      "connected account awaiting first sync remains loading and neutral")
    showInbox(accounts: #"[{"id":"first","lastSyncAt":0,"syncing":true}]"#)
    expect(presentation.inbox.isInitialInboxLoading, "zero last-sync timestamp remains first-sync loading")
    presentation.operations.error = "Atlassian 서비스에 일시적인 오류가 발생했어요."
    expect(!presentation.inbox.isInitialInboxLoading && presentation.inbox.inboxPresentationStatus == .error,
      "a service error banner ends initial skeletons even before account flags catch up")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false,"loadingUnread":true}]"#)
    expect(!presentation.inbox.isInitialInboxLoading && presentation.inbox.inboxPresentationStatus == .error
      && presentation.inbox.canRetryUnread(presentation.session.accounts[0]),
      "a service error with an incomplete loaded feed exposes recovery rather than skeletons")
    presentation.operations.error = ""
    showInbox(accounts: #"[{"id":"first","error":"합성 연결 오류"}]"#)
    expect(!presentation.inbox.isInitialInboxLoading && presentation.inbox.inboxPresentationStatus == .error
      && presentation.inbox.connectionDotStatus == .error,
      "failed first sync displays account error without an empty success state")
    showInbox(accounts: #"[{"id":"first"}]"#, online: false)
    expect(!presentation.inbox.isInitialInboxLoading && presentation.inbox.inboxPresentationStatus == .error
      && presentation.inbox.connectionDotStatus == .error,
      "offline first sync does not wait indefinitely for a network result")
    showInbox(accounts: #"[{"id":"first","lastSyncAt":1},{"id":"second","syncing":true}]"#)
    expect(presentation.inbox.isInitialInboxLoading && presentation.inbox.connectionDotStatus == .neutral,
      "every connected account must finish its initial sync before connected status")
    showInbox(accounts: #"[{"id":"first","lastSyncAt":1},{"id":"second","error":"오류"}]"#)
    expect(!presentation.inbox.isInitialInboxLoading && presentation.inbox.inboxPresentationStatus == .error
      && presentation.inbox.connectionDotStatus == .error,
      "other account errors terminate initial loading and take precedence over empty state")
    showInbox(accounts: #"[{"id":"first","syncing":true}]"#,
      notifications: #"[{"id":"available","accountId":"first","product":"jira","read":false}]"#)
    expect(presentation.inbox.isInitialInboxLoading && presentation.inbox.inboxPresentationStatus == .ready,
      "existing unread notifications remain visible while initial sync is pending")
    showInbox(accounts: #"[{"id":"first","lastSyncAt":1}]"#)
    expect(!presentation.inbox.isInitialInboxLoading && presentation.inbox.inboxPresentationStatus == .empty
      && presentation.inbox.connectionDotStatus == .connected && !presentation.inbox.hasInboxFilters,
      "completed empty inbox has connected status and no active filter")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false,"loadingUnread":true}]"#)
    expect(!presentation.inbox.isInitialInboxLoading && String(describing: presentation.inbox.inboxPresentationStatus) == "checking",
      "an empty loaded feed checks older unread without an initial skeleton or false completion")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false,"unreadError":"합성 조회 실패"}]"#)
    expect(presentation.inbox.inboxPresentationStatus == .error,
      "failed exhaustive unread lookup cannot display an empty success state")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false,"loadingUnread":true}]"#,
      notifications: #"[{"id":"available","accountId":"first","product":"jira","read":false}]"#)
    expect(!presentation.inbox.isInitialInboxLoading && presentation.inbox.inboxPresentationStatus == .ready
      && presentation.inbox.visibleNotifications.map(\.id) == ["first:available"],
      "latest unread stays visible and selectors remain available during older unread lookup")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":true}]"#)
    expect(presentation.inbox.inboxPresentationStatus == .empty,
      "all checked is available after exhaustive unread lookup completes")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","unreadComplete":false,"syncing":false}]"#)
    expect(!presentation.inbox.isInitialInboxLoading
      && String(describing: presentation.inbox.inboxPresentationStatus) == "checking"
      && presentation.inbox.canRetryUnread(presentation.session.accounts[0]),
      "an idle first-feed account remains incomplete with recovery instead of an endless skeleton")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false,"unreadScanComplete":true,"unreadPendingComments":4,"unreadFailedComments":0,"loadingUnread":true}]"#)
    expect(String(describing: presentation.inbox.inboxPresentationStatus) == "checking"
      && presentation.inbox.canRetryUnread(presentation.session.accounts[0]),
      "a completed scan with pending policy checks is recoverable checking rather than completed or initial loading")
    presentation.operations.busy.insert("retry-first")
    expect(!presentation.inbox.canRetryUnread(presentation.session.accounts[0]),
      "an actual keyed retry operation disables duplicate recovery")
    presentation.operations.busy.remove("retry-first")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false,"unreadScanComplete":true,"unreadPendingComments":4,"unreadFailedComments":0,"loadingUnread":true,"syncing":true}]"#)
    expect(!presentation.inbox.canRetryUnread(presentation.session.accounts[0]),
      "an active account sync disables duplicate recovery")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":true}]"#)
    expect(presentation.inbox.inboxPresentationStatus == .empty,
      "a completed frame retires checking without a local timer")
    let legacyAccount = ConnectedAccount(raw: value(#"{"id":"legacy"}"#))
    expect(legacyAccount.unreadComplete && !legacyAccount.loadingUnread && legacyAccount.unreadError.isEmpty
      && legacyAccount.unreadUnavailableComments == 0,
      "legacy and sample account snapshots without exhaustive unread fields remain complete")
    let unavailableComment = #"[{"id":"missing-comment","accountId":"first","product":"jira","read":false,"title":"합성 티켓","description":"삭제되었거나 접근할 수 없는 댓글이에요.","url":"https://example.test/browse/TEST-1?focusedCommentId=101","timestamp":"2026-11-02T02:00:00Z","commentTextUnavailableStatus":404}]"#
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":true,"unreadUnavailableComments":1}]"#,
      notifications: unavailableComment)
    expect(presentation.inbox.inboxPresentationStatus == .ready && presentation.inbox.unreadAccounts.isEmpty,
      "a completed lookup shows the unavailable comment row without an account-level warning footer")
    let unavailableRow = presentation.inbox.visibleNotifications[0]
    expect(unavailableRow.id == "first:missing-comment" && unavailableRow.eventLabel == "댓글 확인 불가"
      && unavailableRow.title == "합성 티켓" && unavailableRow.description == "삭제되었거나 접근할 수 없는 댓글이에요."
      && unavailableRow.destination == "https://example.test/browse/TEST-1?focusedCommentId=101"
      && !unavailableRow.isRead,
      "unavailable Jira comments use a local badge while retaining the original notification identity and destination")
    let unavailableRequests = Requests()
    let unavailableStore = AppStore(
      request: { try await unavailableRequests.request($0, $1) }, openURL: { _, _ in })
    unavailableStore.receive(frame: value("""
      {"event":"changed","value":{"accounts":[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":true}],"notifications":\(unavailableComment),"settings":{"markAsReadOnOpen":true},"online":true}}
      """))
    await unavailableStore.inbox.open(unavailableStore.inbox.notifications[0], background: true)
    let unavailableOpen = await unavailableRequests.calls.first { $0.0 == "open" }
    let unavailableRead = await unavailableRequests.calls.first { $0.0 == "read" }
    expect(unavailableOpen?.1.first == .string(unavailableRow.url)
      && unavailableRead?.1.first?["accountId"] == .string("first")
      && unavailableRead?.1.first?["ids"] == .array([.string("missing-comment")])
      && unavailableRead?.1.first?["read"] == .bool(true),
      "unavailable comments open their original target and mark only their own notification read")
    expect(InboxNotification(raw: value(#"{"product":"jira","commentTextUnavailableStatus":403}"#)).eventLabel.isEmpty
      && InboxNotification(raw: value(#"{"product":"jira"}"#)).eventLabel.isEmpty
      && InboxNotification(raw: value(#"{"product":"gitlab","eventType":"review_submitted","commentTextUnavailableStatus":404}"#)).eventLabel == "리뷰 제출",
      "the unavailable badge only replaces Jira 404 comments and preserves unrelated event labels")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":true,"unreadUnavailableComments":1}]"#)
    expect(presentation.inbox.inboxPresentationStatus == .empty && presentation.inbox.unreadAccounts.isEmpty
      && presentation.inbox.emptyStateTitle == "모두 확인했어요",
      "a diagnostic unavailable count alone does not change the completed empty state")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false,"loadingUnread":true,"unreadUnavailableComments":1}]"#)
    expect(String(describing: presentation.inbox.inboxPresentationStatus) == "checking"
      && presentation.inbox.unreadStatusMessage(presentation.session.accounts[0]) == "Atlassian 미읽음 확인 대기 중"
      && presentation.inbox.canRetryUnread(presentation.session.accounts[0]),
      "backlog loading does not hide recovery while completion remains unknown")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false,"unreadUnavailableComments":1,"unreadError":"합성 권한 오류"}]"#)
    expect(presentation.inbox.inboxPresentationStatus == .error
      && presentation.inbox.unreadStatusMessage(presentation.session.accounts[0]) == "Atlassian 미읽음 확인을 완료하지 못했어요.",
      "a real lookup failure still displays the account-level error instead of a 404 completion")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":true,"unreadUnavailableComments":1}]"#,
      notifications: unavailableComment)
    presentation.inbox.selectedProducts = ["gitlab"]
    expect(presentation.inbox.unreadAccounts.isEmpty && presentation.inbox.inboxPresentationStatus == .empty,
      "unavailable Jira comment rows follow the ordinary product filter")
    expect(presentation.inbox.emptyStateTitle == "일치하는 알림이 없어요",
      "a scoped filter keeps its ordinary empty-result description")
    presentation.inbox.selectedProducts = []
    presentation.inbox.unreadOnly = false
    expect(presentation.inbox.unreadAccounts.isEmpty && presentation.inbox.visibleNotifications.count == 1,
      "unavailable comments remain normal rows in the all-notifications history")
    presentation.inbox.unreadOnly = true
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":true,"unreadUnavailableComments":1}]"#, online: false)
    expect(presentation.inbox.inboxPresentationStatus == .empty && presentation.inbox.unreadAccounts.isEmpty
      && !presentation.inbox.canRetryUnread(presentation.session.accounts[0]),
      "offline completed lookup does not revive an account-level unavailable warning or network retry")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","name":"비공개 합성 이름","lastSyncAt":1,"unreadComplete":false,"unreadError":"합성 조회 실패"}]"#)
    let incomplete = presentation.inbox.unreadAccounts[0]
    expect(presentation.inbox.unreadStatusMessage(incomplete) == "Atlassian 미읽음 확인을 완료하지 못했어요."
      && presentation.inbox.canRetryUnread(incomplete),
      "incomplete unread failure has service-only status and an available retry")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false,"loadingUnread":true,"unreadError":"합성 조회 실패"}]"#)
    expect(presentation.inbox.canRetryUnread(presentation.inbox.unreadAccounts[0]),
      "loadingUnread alone does not prove an active request or disable recovery")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false}]"#, online: false)
    expect(presentation.inbox.inboxPresentationStatus == .error
      && !presentation.inbox.canRetryUnread(presentation.inbox.unreadAccounts[0]),
      "offline incomplete unread stays incomplete without an enabled network retry")
    presentation.inbox.selectedProducts = ["gitlab"]
    expect(presentation.inbox.unreadAccounts.isEmpty && presentation.inbox.inboxPresentationStatus == .empty,
      "an unrelated service's catchup does not block a filtered empty inbox")
    presentation.inbox.selectedProducts = []
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":true}]"#)
    presentation.inbox.selectedProducts = ["gitlab"]
    expect(presentation.inbox.hasInboxFilters, "product-only filtering distinguishes filtered empty results")
    presentation.inbox.selectedProducts = []
    presentation.query = " "
    expect(presentation.inbox.hasInboxFilters, "original nonempty search draft counts as active filter")
    presentation.query = ""
    presentation.inbox.product = "confluence"
    expect(presentation.inbox.hasInboxFilters, "legacy single-product filter counts as active filter")
    presentation.inbox.product = "all"
    presentation.inbox.accountFilter = "first"
    expect(presentation.inbox.hasInboxFilters, "account-specific filter counts as active filter")
    presentation.session.demo = NativeDemoContent(snapshot: value(#"{"accounts":[{"id":"sample","lastSyncAt":1}],"notifications":[],"online":true}"#), boards: [:])
    presentation.session.loaded = false
    expect(!presentation.inbox.isInitialInboxLoading && presentation.inbox.inboxPresentationStatus == .empty
      && presentation.inbox.connectionDotStatus == .neutral,
      "demo has no network loading or connected indicator regardless of real hydration")
    presentation.session.demo = nil
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false,"loadingUnread":true,"unreadPendingComments":4,"unreadFailedComments":2}]"#)
    expect(presentation.inbox.unreadStatusMessage(presentation.session.accounts[0]) == "Atlassian 미읽음 확인 대기 중"
      && presentation.inbox.canRetryUnread(presentation.session.accounts[0])
      && presentation.inbox.unreadCountAccessibilityLabel == "미읽음 확인 대기 중, 현재 불러온 알림 0개",
      "idle legacy backlog shows waiting with recovery and an honest partial count announcement")
    expect(presentation.inbox.unreadStatusDetail(presentation.session.accounts[0]).contains("댓글 4개")
      && presentation.inbox.unreadStatusDetail(presentation.session.accounts[0]).contains("2개"),
      "waiting retains pending and failed comment counts")
    expect(!presentation.inbox.unreadStatus(presentation.session.accounts[0]).isWarning
      && !presentation.inbox.unreadStatus(presentation.session.accounts[0]).isChecking,
      "waiting is a neutral non-progress status")
    presentation.operations.busy.insert("retry-first")
    expect(presentation.inbox.unreadStatusMessage(presentation.session.accounts[0]) == "Atlassian 미읽음 알림 확인 중…"
      && !presentation.inbox.canRetryUnread(presentation.session.accounts[0]),
      "keyed retry ownership projects active checking and blocks duplicate dispatch")
    presentation.operations.busy.remove("retry-first")
    expect(presentation.inbox.unreadStatusMessage(presentation.session.accounts[0]) == "Atlassian 미읽음 확인 대기 중",
      "completed keyed retry returns incomplete idle work to waiting")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false,"checkingUnread":true,"unreadError":"합성 오류"}]"#)
    expect(presentation.inbox.unreadStatusMessage(presentation.session.accounts[0]) == "Atlassian 미읽음 알림 확인 중…"
      && !presentation.inbox.canRetryUnread(presentation.session.accounts[0]),
      "explicit backend ownership outranks an old account error and disables duplicate retry")
    expect(!presentation.inbox.unreadStatus(presentation.session.accounts[0]).isWarning
      && presentation.inbox.unreadStatus(presentation.session.accounts[0]).isChecking,
      "an active check is neutral even while the previous error remains in its snapshot")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false,"checkingUnread":false,"error":"합성 오류"}]"#)
    expect(presentation.inbox.unreadStatusMessage(presentation.session.accounts[0]) == "Atlassian 미읽음 확인을 완료하지 못했어요."
      && presentation.inbox.canRetryUnread(presentation.session.accounts[0]),
      "an idle account error is a failed recoverable lookup")
    expect(presentation.inbox.unreadStatus(presentation.session.accounts[0]).isWarning,
      "an idle account failure uses a warning status")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false,"checkingUnread":true,"unreadError":"합성 오류"}]"#, online: false)
    expect(presentation.inbox.unreadStatusMessage(presentation.session.accounts[0]) == "Atlassian 미읽음 확인이 중단됐어요. 연결되면 다시 확인해요."
      && !presentation.inbox.canRetryUnread(presentation.session.accounts[0]),
      "offline overrides both an active owner and an old failure")
    expect(presentation.inbox.unreadStatus(presentation.session.accounts[0]).isWarning
      && !presentation.inbox.unreadStatus(presentation.session.accounts[0]).isChecking,
      "offline is a warning without an active progress indicator")
    expect(!ConnectedAccount(raw: value(#"{"id":"legacy"}"#)).checkingUnread,
      "a missing additive owner field never implies activity")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":true}]"#)
    expect(presentation.inbox.unreadAccounts.isEmpty, "completion removes the status card without a local timer")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":1,"unreadComplete":false},{"id":"complete","provider":"gitlab","lastSyncAt":1,"unreadComplete":true,"syncing":true}]"#)
    expect(presentation.inbox.unreadCountAccessibilityLabel == "미읽음 확인 대기 중, 현재 불러온 알림 0개",
      "an unrelated completed account sync does not announce the unfinished account as active")
    print("unread status store regressions: ok")
    print("unread loading store regressions: ok")
    let requests = Requests()
    let store = AppStore(request: { try await requests.request($0, $1) }, openURL: { _, _ in })
    await store.start()
    expect(store.session.loaded && store.session.accounts.count == 1, "state hydrates named models")
    expect(store.inbox.notifications[0].serviceID == .number(42), "numeric provider IDs preserved")
    store.query = "본문 주체"
    expect(store.inbox.visibleNotifications.count == 1, "search includes description")
    store.query = "없는 검색"
    expect(store.inbox.visibleNotifications.isEmpty, "search excludes unrelated items")
    for query in ["jira", "example.test/browse/test-1"] {
      store.query = query
      expect(store.inbox.visibleNotifications.count == 1, "search includes product and original URL")
    }
    store.query = ""
    store.inbox.product = "gitlab"
    expect(store.inbox.visibleNotifications.isEmpty, "product filter")
    store.inbox.product = "all"
    store.inbox.accountFilter = "other"
    expect(store.inbox.visibleNotifications.isEmpty, "account filter")
    store.inbox.accountFilter = "all"
    store.inbox.product = "gitlab"
    store.inbox.accountFilter = "other"
    store.inbox.selectedProducts = ["gitlab"]
    let readsBeforeNavigation = await requests.calls.filter { $0.0 == "read" }.count
    store.receive(
      frame: value(
        "{\"event\":\"navigation\",\"value\":{\"targets\":[{\"id\":42,\"accountId\":\"account\"}]}}"
      ))
    await Task.yield()
    expect(
      !store.inbox.unreadOnly && store.inbox.focusedNotificationID == "account:42"
        && store.inbox.selectedProducts.isEmpty && store.inbox.visibleNotifications.count == 1,
      "notification tap reveals and focuses original row through filters")
    expect(
      await requests.calls.filter { $0.0 == "read" }.count == readsBeforeNavigation,
      "notification tap never marks original notification read")
    store.inbox.product = "gitlab"
    store.inbox.accountFilter = "other"
    store.inbox.selectedProducts = ["confluence"]
    store.inbox.collapsedProducts = ["jira"]
    store.navigateToUnreadInbox()
    expect(
      store.inbox.product == "all" && store.inbox.accountFilter == "all" && store.inbox.unreadOnly
        && store.inbox.selectedProducts.isEmpty && store.inbox.collapsedProducts.isEmpty,
      "generic unread navigation resets filters")
    store.query = "보존할 검색어"
    store.inbox.selectedProducts = ["jira", "confluence"]
    store.inbox.focusedNotificationID = "account:42"
    store.selectPage(.filters)
    store.selectPage(.accounts)
    expect(
      store.query == "보존할 검색어" && store.inbox.selectedProducts == ["jira", "confluence"]
        && store.inbox.focusedNotificationID == nil,
      "ordinary navigation preserves search and product choices while clearing row focus")
    store.query = ""
    store.inbox.selectedProducts = []
    store.inbox.focusedNotificationID = "account:42"
    store.inbox.setInboxMode(false)
    expect(
      !store.inbox.unreadOnly && store.inbox.collapsedProducts == ["jira", "gitlab", "confluence"]
        && store.inbox.focusedNotificationID == nil,
      "all mode starts with every product collapsed and no row focus")
    store.inbox.collapsedProducts.remove("jira")
    store.inbox.focusedNotificationID = "account:42"
    store.inbox.setInboxMode(false)
    expect(
      !store.inbox.collapsedProducts.contains("jira") && store.inbox.focusedNotificationID == "account:42",
      "selecting the same mode preserves explicit disclosure and focus choices")
    store.inbox.setInboxMode(true)
    expect(
      store.inbox.unreadOnly && store.inbox.collapsedProducts.isEmpty && store.inbox.focusedNotificationID == nil,
      "unread mode resets product disclosures to expanded and clears row focus")
    let filterStore = AppStore(
      request: { _, _ in .null }, openURL: { _, _ in })
    filterStore.receive(frame: value(
      """
      {"event":"changed","value":{"accounts":[{"id":"a","provider":"atlassian","hasOlder":true},{"id":"g","provider":"gitlab","hasOlder":true},{"id":"done","provider":"gitlab","hasOlder":false}],"notifications":[{"id":"gitlab","accountId":"g","product":"gitlab","eventType":"review_requested","read":false,"title":"독립 제목","url":"https://git.example.test/task/1"},{"id":"jira","accountId":"a","product":"jira","read":false,"title":"Jira 제목"}],"settings":{}}}
      """))
    filterStore.query = "리뷰 요청"
    expect(filterStore.inbox.visibleNotifications.map(\.id) == ["g:gitlab"], "search includes GitLab event labels")
    filterStore.query = ""
    filterStore.inbox.selectedProducts = ["jira", "gitlab"]
    expect(filterStore.inbox.visibleNotifications.count == 2, "product choices support multiple selections")
    expect(filterStore.inbox.olderAccounts.isEmpty,
      "unread view never exposes manual history pagination even when older pages exist")
    filterStore.inbox.setInboxMode(false)
    expect(filterStore.inbox.olderAccounts.isEmpty, "collapsed product groups hide their history controls")
    filterStore.inbox.toggleProduct("gitlab")
    expect(filterStore.inbox.olderAccounts.map(\.id) == ["g"], "expanding GitLab alone shows only GitLab history")
    filterStore.inbox.toggleProduct("jira")
    filterStore.inbox.selectedProducts = ["confluence"]
    expect(filterStore.inbox.olderAccounts.map(\.id) == ["a"], "an empty Confluence filter can still search Atlassian history")
    filterStore.inbox.selectedProducts = ["gitlab"]
    expect(filterStore.inbox.olderAccounts.map(\.id) == ["g"], "GitLab filter excludes unrelated older feeds")
    filterStore.inbox.selectedProducts = []
    expect(filterStore.inbox.olderAccounts.map(\.id) == ["a", "g"], "empty product selection includes every available older feed")
    filterStore.inbox.accountFilter = "g"
    expect(filterStore.inbox.olderAccounts.map(\.id) == ["g"], "history pagination respects the selected account")
    filterStore.inbox.accountFilter = "all"
    filterStore.inbox.setInboxMode(true)
    expect(filterStore.inbox.olderAccounts.isEmpty, "returning to unread hides history pagination again")
    let rule = CommentRuleDraft(
      value(
        "{\"id\":\"rule\",\"name\":\"합성 규칙\",\"pattern\":\"(?<actor>.*)\",\"titleTemplate\":\"${actor}\",\"actorFilter\":{\"mode\":\"blocklist\",\"names\":[\"본문 작성자\"]}}"
      ))
    store.rules.drafts = [rule]
    store.rules.drafts[0].name = "수정 중"
    store.rules.drafts[0].ruleID = "changed-id"
    store.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    store.selectPage(.accounts)
    store.selectPage(.settings)
    expect(
      store.rules.drafts[0].name == "수정 중" && store.rules.drafts[0].id == rule.id,
      "polling and navigation preserve draft and editor identity")
    let preview = await store.operations.perform("comment-rules-preview", .object(["rules": .array(store.rules.drafts.map(\.value)), "text": .string("본문 작성자 mentioned this issue")]))
    expect(preview?["result"]["matchedActor"].string == "본문 작성자", "preview uses core result")
    let previewCall = await requests.calls.last { $0.0 == "comment-rules-preview" }
    expect(
      previewCall?.1.first?["rules"].array.first?["actorFilter"]["names"].array == [
        .string("본문 작성자")
      ], "actor filter forwarded unchanged to Rust")
    expect(
      previewCall?.1.first?["text"].string == "본문 작성자 mentioned this issue",
      "full comment body forwarded")
    let optimisticReads = ControlledReads()
    let optimisticStore = AppStore(
      request: { try await optimisticReads.request($0, $1) }, openURL: { _, _ in })
    var optimisticHostSnapshots: [JSONValue] = []
    optimisticStore.onSnapshot = { optimisticHostSnapshots.append($0) }
    await optimisticStore.start()
    optimisticStore.query = "존재하지 않는 합성 검색어"
    expect(optimisticStore.inbox.visibleNotifications.isEmpty
      && optimisticHostSnapshots.last?["notifications"].array.contains { !$0["read"].bool } == true,
      "search hiding unread rows does not clear the real tray count")
    optimisticStore.query = ""
    let optimisticRead = Task { await optimisticStore.inbox.markRead(optimisticStore.inbox.notifications, read: true) }
    while !(await optimisticReads.waiting) { await Task.yield() }
    expect(
      optimisticStore.inbox.visibleNotifications.isEmpty && optimisticStore.inbox.unreadCount == 0
        && optimisticStore.operations.busy.contains("read"),
      "read intent immediately updates the inbox and disables repeated mark-all actions")
    expect(optimisticStore.session.snapshot == fixture, "optimistic read never mutates authoritative snapshot")
    expect(optimisticHostSnapshots.last?["notifications"].array.allSatisfy { $0["read"].bool } == true,
      "host tray snapshot clears unread immediately while its server request is still pending")
    expect(optimisticStore.session.displayedSnapshot["notifications"].array[0]["read"].bool,
      "the shared displayed snapshot projects pending reads for every feature")
    expect(!optimisticStore.inbox.isMarkingAllRead,
      "an individual read never blocks the distinct mark-all action")
    optimisticStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    expect(optimisticStore.inbox.notifications[0].isRead, "poll snapshots cannot flash an in-flight read back to unread")
    expect(optimisticHostSnapshots.last?["notifications"].array.allSatisfy { $0["read"].bool } == true,
      "stale polling cannot flash the tray dot back during a pending read")
    var incomingSnapshot = fixture.object
    var incomingItem = fixture["notifications"].array[0].object
    incomingItem["id"] = .string("new-during-read")
    incomingSnapshot["notifications"] = .array(fixture["notifications"].array + [.object(incomingItem)])
    optimisticStore.receive(frame: .object(["event": .string("changed"), "value": .object(incomingSnapshot)]))
    expect(optimisticHostSnapshots.last?["notifications"].array.filter { !$0["read"].bool }.count == 1,
      "new unrelated unread arrivals retain the tray dot during a pending read")
    optimisticStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    await optimisticReads.finish()
    await optimisticRead.value
    expect(
      optimisticStore.inbox.notifications[0].isRead && !optimisticStore.operations.busy.contains("read")
        && optimisticStore.session.snapshot == fixture,
      "successful request keeps its projection until ordered events acknowledge it without adopting response snapshots")
    var confirmedRead = fixture.object
    var confirmedItem = fixture["notifications"].array[0].object
    confirmedItem["read"] = .bool(true)
    confirmedRead["notifications"] = .array([.object(confirmedItem)])
    optimisticStore.receive(frame: .object(["event": .string("changed"), "value": .object(confirmedRead)]))
    optimisticStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    expect(!optimisticStore.inbox.notifications[0].isRead, "matching ordered acknowledgement retires the projection for later server changes")
    let allReads = ControlledReads()
    let allReadStore = AppStore(request: { try await allReads.request($0, $1) }, openURL: { _, _ in })
    await allReadStore.start()
    let allRead = Task { await allReadStore.inbox.markAllRead() }
    while !(await allReads.waiting) { await Task.yield() }
    expect(allReadStore.inbox.isMarkingAllRead, "mark-all owns a separate in-flight guard")
    let reopenDuringAll = Task { await allReadStore.inbox.markRead(allReadStore.inbox.notifications, read: false) }
    while allReadStore.inbox.notifications[0].isRead { await Task.yield() }
    await allReadStore.inbox.markAllRead()
    expect(await allReads.calls.count == 1, "a duplicate mark-all cannot overwrite a newer queued individual intent")
    await allReads.finish()
    await allRead.value
    while !(await allReads.waiting) { await Task.yield() }
    expect(!allReadStore.inbox.isMarkingAllRead && allReadStore.inbox.isReading
      && !allReadStore.inbox.notifications[0].isRead,
      "mark-all guard ends independently while the next individual request keeps its latest intent")
    await allReads.finish()
    await reopenDuringAll.value
    expect(await allReads.calls.count == 2, "accepted queued individual reads are neither dropped nor duplicated")
    let failedReads = ControlledReads()
    let failedReadStore = AppStore(
      request: { try await failedReads.request($0, $1) }, openURL: { _, _ in })
    var failedHostSnapshots: [JSONValue] = []
    failedReadStore.onSnapshot = { failedHostSnapshots.append($0) }
    await failedReadStore.start()
    let failedRead = Task { await failedReadStore.inbox.markRead(failedReadStore.inbox.notifications, read: true) }
    while !(await failedReads.waiting) { await Task.yield() }
    expect(failedHostSnapshots.last?["notifications"].array.allSatisfy { $0["read"].bool } == true,
      "tray hides its dot optimistically before a read can fail")
    await failedReads.fail()
    await failedRead.value
    expect(
      !failedReadStore.inbox.notifications[0].isRead && failedReadStore.session.snapshot == fixture
        && failedReadStore.operations.error == "합성 읽음 거절" && !failedReadStore.operations.busy.contains("read"),
      "failed latest read rolls back only its projection and exposes recovery without altering the snapshot")
    expect(failedHostSnapshots.last?["notifications"].array.contains { !$0["read"].bool } == true,
      "tray dot returns alongside inbox rollback when reading fails")
    let supersededReads = ControlledReads()
    let supersededStore = AppStore(
      request: { try await supersededReads.request($0, $1) }, openURL: { _, _ in })
    await supersededStore.start()
    let supersededRead = Task { await supersededStore.inbox.markRead(supersededStore.inbox.notifications, read: false) }
    while !(await supersededReads.waiting) { await Task.yield() }
    let latestRead = Task { await supersededStore.inbox.markRead(supersededStore.inbox.notifications, read: true) }
    while !supersededStore.inbox.notifications[0].isRead { await Task.yield() }
    await supersededReads.fail()
    await supersededRead.value
    while !(await supersededReads.waiting) { await Task.yield() }
    let supersededReadCount = await supersededReads.calls.count
    expect(
      supersededStore.inbox.notifications[0].isRead && supersededStore.operations.busy.contains("read")
        && supersededReadCount == 2,
      "failure of an earlier read cannot discard a newer queued intent or clear its busy state")
    supersededStore.receive(frame: .object(["event": .string("changed"), "value": .object(confirmedRead)]))
    await supersededReads.finish()
    await latestRead.value
    supersededStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    expect(
      !supersededStore.inbox.notifications[0].isRead && !supersededStore.operations.busy.contains("read"),
      "acknowledgement before completion also retires the latest successful intent")
    let removedReads = ControlledReads()
    let removedReadStore = AppStore(
      request: { try await removedReads.request($0, $1) }, openURL: { _, _ in })
    await removedReadStore.start()
    let removedRead = Task { await removedReadStore.inbox.markRead(removedReadStore.inbox.notifications, read: true) }
    while !(await removedReads.waiting) { await Task.yield() }
    let queuedRemovedRead = Task { await removedReadStore.inbox.markRead(removedReadStore.inbox.notifications, read: false) }
    while removedReadStore.inbox.notifications[0].isRead { await Task.yield() }
    let removedReadSnapshot = value("{\"accounts\":[],\"notifications\":[],\"settings\":{},\"online\":true}")
    removedReadStore.receive(frame: .object(["event": .string("changed"), "value": removedReadSnapshot]))
    expect(!removedReadStore.operations.busy.contains("read"), "account replacement clears obsolete read projections and busy state")
    await removedReads.fail()
    await removedRead.value
    await queuedRemovedRead.value
    let removedReadCount = await removedReads.calls.count
    expect(
      removedReadStore.session.snapshot == removedReadSnapshot && removedReadStore.inbox.notifications.isEmpty
        && removedReadStore.operations.error.isEmpty && removedReadCount == 1,
      "removed accounts reject queued writes and ignore late read failures and response snapshots")
    let replacementReads = ControlledReads()
    let replacementReadStore = AppStore(
      request: { try await replacementReads.request($0, $1) }, openURL: { _, _ in })
    await replacementReadStore.start()
    let oldProfileRead = Task { await replacementReadStore.inbox.markRead(replacementReadStore.inbox.notifications, read: false) }
    while !(await replacementReads.waiting) { await Task.yield() }
    replacementReadStore.receive(frame: .object(["event": .string("changed"), "value": removedReadSnapshot]))
    replacementReadStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    let replacementRead = Task { await replacementReadStore.inbox.markRead(replacementReadStore.inbox.notifications, read: true) }
    while !replacementReadStore.inbox.notifications[0].isRead { await Task.yield() }
    await replacementReads.fail()
    await oldProfileRead.value
    while !(await replacementReads.waiting) { await Task.yield() }
    expect(
      replacementReadStore.inbox.notifications[0].isRead && replacementReadStore.operations.busy.contains("read")
        && replacementReadStore.operations.error.isEmpty,
      "old profile completion cannot clear a replacement profile's pending projection, busy state or error")
    replacementReadStore.receive(frame: .object(["event": .string("changed"), "value": .object(confirmedRead)]))
    await replacementReads.finish(fixture)
    await replacementRead.value
    expect(
      replacementReadStore.session.snapshot == .object(confirmedRead) && !replacementReadStore.operations.busy.contains("read"),
      "stale response snapshot cannot roll back the replacement profile's newer ordered state")
    let chunkedReads = ControlledReads()
    let chunkedReadStore = AppStore(
      request: { try await chunkedReads.request($0, $1) }, openURL: { _, _ in })
    let chunkedItems = (0..<1001).map { index -> JSONValue in
      var item = fixture["notifications"].array[0].object
      item["id"] = .number(Double(index))
      return .object(item)
    }
    var chunkedSnapshot = fixture.object
    chunkedSnapshot["notifications"] = .array(chunkedItems)
    chunkedReadStore.receive(frame: .object(["event": .string("changed"), "value": .object(chunkedSnapshot)]))
    let chunkedRead = Task { await chunkedReadStore.inbox.markRead(chunkedReadStore.inbox.notifications, read: true) }
    while !(await chunkedReads.waiting) { await Task.yield() }
    expect(chunkedReadStore.inbox.unreadCount == 0, "large read action projects every chunk immediately")
    await chunkedReads.fail()
    while !(await chunkedReads.waiting) { await Task.yield() }
    expect(
      chunkedReadStore.inbox.unreadCount == 1000 && chunkedReadStore.operations.busy.contains("read"),
      "failed chunk rolls back only its IDs while remaining queued IDs keep their intent")
    await chunkedReads.finish()
    await chunkedRead.value
    let chunkedCalls = await chunkedReads.calls
    expect(
      chunkedCalls.map { $0.first?["ids"].array.count ?? 0 } == [1000, 1]
        && chunkedReadStore.inbox.unreadCount == 1000 && !chunkedReadStore.operations.busy.contains("read"),
      "mixed chunk outcomes preserve the existing 1000-ID request bound and successful projection")
    let demoRequests = Requests()
    let demoStore = AppStore(
      request: { try await demoRequests.request($0, $1) }, openURL: { _, _ in })
    var demoHostSnapshots: [JSONValue] = []
    demoStore.onSnapshot = { demoHostSnapshots.append($0) }
    await demoStore.start()
    var sampleState = fixture.object
    sampleState["accounts"] = value("[{\"id\":\"sample\",\"name\":\"샘플 계정\",\"provider\":\"atlassian\"}]")
    var sampleItem = fixture["notifications"].array[0].object
    sampleItem["accountId"] = .string("sample")
    sampleState["notifications"] = .array([.object(sampleItem)])
    let sampleWork = value("{\"loaded\":true,\"accounts\":[{\"accountId\":\"sample\"}]}")
    sampleState["work"] = sampleWork
    let sampleBoard = value("{\"cards\":[{\"id\":\"sample-ticket\",\"key\":\"TEST-1\",\"title\":\"샘플 업무\",\"url\":\"https://example.test/browse/TEST-1\"}],\"mine\":1,\"reviews\":0,\"total\":1}")
    let sampleContent = NativeDemoContent(snapshot: .object(sampleState), boards: ["mine": sampleBoard])
    let searchableDemo = NativeDemoContent(snapshot: .object(sampleState), boards: ["mine": value(#"{"cards":[{"key":"DEMO-1","relationships":["assignee","reporter","reference","watcher"],"issue":{"parent":{"key":"DEMO-0","title":"합성 부모"}}}]}"#)])
    for query in ["담당자", "보고자", "참조자", "지켜보는 중", "DEMO-0", "합성 부모"] {
      expect(searchableDemo.board(mode: "mine", query: query)["cards"].array.count == 1,
        "demo work search includes original relationship labels and parent identity")
    }
    demoStore.query = "보존한 검색"
    demoStore.inbox.selectedProducts = ["jira"]
    demoStore.startDemo(sampleContent)
    expect(
      demoStore.session.isDemo && demoStore.page == .inbox && demoStore.inbox.unreadOnly
        && demoStore.session.accounts.map(\.id) == ["sample"]
        && demoStore.session.connectedAccounts.map(\.id) == ["account"]
        && demoStore.query == "보존한 검색" && demoStore.inbox.selectedProducts == ["jira"],
      "entering demo projects sample accounts while preserving real account management and original search choices")
    demoStore.query = ""
    expect(
      demoStore.work.displayedWork == sampleWork && demoStore.work.displayedBoard == sampleBoard
        && demoStore.work.cards.map(\.id) == ["sample-ticket"] && demoStore.session.snapshot == fixture,
      "demo work and card projections never replace real authoritative state")
    let providerMethods: Set<String> = ["refresh", "work", "workboard", "full-context", "read", "open"]
    let providerCallsBeforeDemoActions = await demoRequests.calls.filter { providerMethods.contains($0.0) }.count
    demoStore.selectPage(.work)
    await demoStore.refresh()
    await demoStore.work.refreshWork()
    await demoStore.work.loadBoard()
    await demoStore.work.loadContext(WorkCard(raw: sampleBoard["cards"].array[0]))
    await demoStore.inbox.open(demoStore.inbox.notifications[0], background: true)
    await Task.yield()
    expect(
      await demoRequests.calls.filter { providerMethods.contains($0.0) }.count == providerCallsBeforeDemoActions,
      "demo navigation, refresh, details, open and read never invoke real provider or browser boundaries")
    expect(
      demoStore.inbox.notifications[0].isRead && demoStore.session.snapshot == fixture
        && demoStore.operations.message.hasPrefix("샘플 알림"),
      "demo opens only show sample guidance and apply mark-on-open in memory")
    expect(demoHostSnapshots.last == fixture,
      "demo read actions never clear the real profile's tray unread state")
    await demoStore.inbox.markRead(demoStore.inbox.notifications, read: false)
    demoStore.receive(frame: .object(["event": .string("changed"), "value": .object(confirmedRead)]))
    expect(
      !demoStore.inbox.notifications[0].isRead && demoStore.session.snapshot == .object(confirmedRead)
        && demoStore.session.settings == fixture["settings"],
      "real ordered snapshots update independently without replacing sample read choices or real settings")
    expect(demoHostSnapshots.last == .object(confirmedRead),
      "real ordered tray updates stay independent of unread demo notifications")
    demoStore.inbox.selectedProducts = ["gitlab"]
    demoStore.query = "샘플"
    demoStore.endDemo()
    expect(
      !demoStore.session.isDemo && demoStore.page == .work && demoStore.query.isEmpty
        && demoStore.inbox.selectedProducts.isEmpty && demoStore.session.accounts.map(\.id) == ["account"]
        && demoStore.inbox.notifications[0].isRead && demoStore.work.cards.isEmpty,
      "ending demo preserves the current page and restores current real data while clearing demo filters")
    demoStore.startDemo(sampleContent)
    demoStore.receive(frame: value("{\"event\":\"navigation\",\"value\":{\"targets\":[{\"id\":42,\"accountId\":\"account\"}]}}"))
    expect(
      !demoStore.session.isDemo && demoStore.inbox.focusedNotificationID == "account:42" && !demoStore.inbox.unreadOnly,
      "real notification navigation leaves demo and finds the target in live data")
    let item = store.inbox.notifications[0]
    await requests.setReadFailure()
    let first = Task { await store.inbox.markRead([item], read: true) }
    await Task.yield()
    let second = Task { await store.inbox.markRead([item], read: false) }
    await first.value
    await second.value
    let reads = await requests.calls.filter { $0.0 == "read" }
    expect(await requests.maximumReads == 1, "per-account reads serialize")
    expect(
      reads.count == 2 && reads.last?.1.first?["read"] == .bool(false),
      "latest read intent survives earlier failure")
    expect(
      !store.operations.busy.contains("read") && store.operations.error == "합성 읽음 실패",
      "failure is visible and busy recovers")
    let staleReadsBeforeReload = await requests.calls.filter { $0.0 == "read" }.count
    expect(store.inbox.failedReadRecovery == nil, "an older failed read has no replayable recovery after the newer intent")
    await store.reloadNotificationsAfterError()
    let staleReadsAfterReload = await requests.calls.filter { $0.0 == "read" }.count
    expect(staleReadsBeforeReload == staleReadsAfterReload,
      "generic recovery after a stale read failure never replays the previous read intent")
    let readsBeforeOpen = await requests.calls.filter { $0.0 == "read" }.count
    await requests.setOpenFailure(true)
    await store.inbox.open(item, background: true)
    expect(
      await requests.calls.filter { $0.0 == "read" }.count == readsBeforeOpen,
      "failed link open does not mark notification read")
    expect(store.operations.error == "합성 링크 열기 실패", "failed link open surfaces recovery error")
    await requests.setOpenFailure(false)
    await store.inbox.open(item, background: true)
    expect(
      await requests.calls.filter { $0.0 == "read" }.count == readsBeforeOpen + 1,
      "successful link open marks read after opener resolves")
    let opener = await requests.calls.last { $0.0 == "open" }
    expect(
      opener?.1.last?["background"] == .bool(true), "background link intent crosses native boundary"
    )
    let card = WorkCard(
      raw: value(
        "{\"id\":\"ticket\",\"key\":\"TEST-1\",\"url\":\"https://example.test/browse/TEST-1\",\"issue\":{\"accountId\":\"account\"}}"
      ))
    let context = Task { await store.work.loadContext(card) }
    while !(await requests.contextStarted) { await Task.yield() }
    store.receive(
      frame: .object([
        "event": .string("changed"),
        "value": value("{\"accounts\":[],\"notifications\":[],\"settings\":{},\"online\":true}"),
      ]))
    await context.value
    let contextCall = await requests.calls.last { $0.0 == "full-context" }
    expect(
      contextCall?.1.first?["accountId"].string == "account",
      "context routes exact account even when multiple accounts share host")
    expect(store.work.contexts.isEmpty, "removed account cannot publish late context")
    for index in 0..<27 {
      let cachedCard = WorkCard(
        raw: .object([
          "id": .string("cached-\(index)"), "key": .string("TEST-\(index)"),
          "url": .string("https://example.test/browse/TEST-\(index)"),
        ]))
      await store.work.loadContext(cachedCard)
    }
    expect(
      store.work.contexts.count == 25 && store.work.contexts["cached-0"] == nil,
      "full comment bodies are bounded to 25 recent contexts")
    for index in 0..<27 {
      let failedCard = WorkCard(
        raw: .object([
          "id": .string("failed-\(index)"), "key": .string("FAIL-\(index)"),
          "url": .string("https://example.test/browse/FAIL-\(index)"),
        ]))
      await store.work.loadContext(failedCard)
    }
    expect(
      store.work.contextErrors.count == 25 && store.work.contexts.isEmpty,
      "context errors and bodies share the same bounded lifetime")
    let raw: [JSONValue] = [0, 25, 50].enumerated().map { index, seconds in
      value(
        "{\"id\":\"\(index)\",\"accountId\":\"account\",\"product\":\"jira\",\"actorName\":\"작성자\",\"title\":\"작성자님이 업무 항목에 댓글을 추가했습니다\",\"url\":\"https://example.test/browse/TEST-1?focusedCommentId=\(index)\",\"timestamp\":\"2026-11-02T02:00:\(String(format:"%02d",seconds))Z\"}"
      )
    }
    let bundles = bundleInbox(raw.map(InboxNotification.init))
    expect(
      bundles.count == 2 && bundles.flatMap(\.items).count == 3,
      "bundle window anchors first event and preserves all members")
    let initialBundle = bundleInbox(Array(raw.prefix(2)).map(InboxNotification.init))[0]
    let activityTitle = "작성자님이 댓글에서 나를 언급하고 첨부파일 2개를 추가했습니다"
    let activityMetadata: JSONValue = .object([
      "id": .string("comment-attachment"), "correlation": .string("proximity"),
      "attachmentCount": .number(2), "hasMention": .bool(true), "title": .string(activityTitle),
    ])
    var mentionedComment = raw[0].object
    mentionedComment["id"] = .string("mentioned-comment")
    mentionedComment["title"] = .string("작성자님이 댓글에서 나를 언급했습니다")
    mentionedComment["eventType"] = .string("mentioned")
    mentionedComment["subjectTitle"] = .string("합성 이슈 제목")
    mentionedComment["jiraActivity"] = activityMetadata
    var attachedFiles = mentionedComment
    attachedFiles["id"] = .number(100)
    attachedFiles["title"] = .string("작성자님이 첨부파일을 변경했습니다")
    attachedFiles["eventType"] = .string("updated")
    attachedFiles["url"] = .string("https://example.test/browse/TEST-1")
    attachedFiles["timestamp"] = .string("2026-11-02T02:00:00.300Z")
    let activityItems = [mentionedComment, attachedFiles].map { InboxNotification(raw: .object($0)) }
    let activityBundles = bundleInbox(activityItems)
    expect(activityBundles.count == 1 && activityBundles[0].items.map(\.serviceID) == [.number(100), .string("mentioned-comment")],
      "comment mention and attachment activity groups preserve all original provider IDs")
    let activityBundle = activityBundles[0]
    expect(activityBundle.title == activityTitle && activityBundle.description.contains("동시 활동")
      && activityBundle.description.contains("합성 이슈 제목"),
      "activity summary retains the mention and describes proximity without asserting the same comment")
    let arrival = InboxArrivalPresentation(items: activityItems.map(\.raw))
    expect(arrival.count == 1 && arrival.targets.array.map { $0["id"] } == [.string("mentioned-comment"), .number(100)],
      "one activity banner retains every original notification navigation target")
    expect(InboxArrivalPresentation(items: []).count == 0,
      "empty arrivals do not invent a logical notification")
    var separateActivityAccount = attachedFiles
    separateActivityAccount["accountId"] = .string("another-account")
    let differentAccountItems = activityItems + [InboxNotification(raw: .object(separateActivityAccount))]
    expect(bundleInbox(differentAccountItems).count == 2
      && InboxArrivalPresentation(items: differentAccountItems.map(\.raw)).count == 2,
      "activity IDs never merge notifications or banners across accounts")
    var independentAttachment = attachedFiles
    independentAttachment.removeValue(forKey: "jiraActivity")
    expect(bundleInbox([activityItems[0], InboxNotification(raw: .object(independentAttachment))]).count == 2,
      "matching timestamps and titles alone cannot create a client-side attachment relationship")
    var readAttachment = attachedFiles
    readAttachment["read"] = .bool(true)
    let partiallyReadActivity = bundleInbox([activityItems[0], InboxNotification(raw: .object(readAttachment))])[0]
    expect(!partiallyReadActivity.isRead && partiallyReadActivity.id == activityBundle.id,
      "one unread activity member keeps the stable bundle unread")
    let unreadActivityItems = partiallyReadActivity.items.filter { !$0.isRead }
    expect(bundleInbox(unreadActivityItems)[0].items.count == 1
      && bundleInbox(unreadActivityItems)[0].id == activityItems[0].id,
      "filtering a read member retains the original remaining notification identity")
    let activityRows = inboxRows(
      notifications: activityItems, accounts: fixture["accounts"].array.map(ConnectedAccount.init),
      collapsedProducts: [], expandedBundleIDs: [activityBundle.id])
    expect(activityRows.compactMap { row -> String? in
      if case .notification(let item) = row { return item.id }
      return nil
    } == activityBundle.items.map(\.id),
      "expanded activity bundles expose the original rows to focus and read-exit animation")
    expect(notificationReadBatches(activityBundle.items).first?.items.map(\.serviceID)
      == activityBundle.items.map(\.serviceID),
      "activity read requests address both originals through the existing account boundary")
    expect(activityBundle.openTarget?.serviceID == .string("mentioned-comment"),
      "activity header prefers the comment anchor over its newer attachment event")
    expect(initialBundle.openTarget?.serviceID == .string("1"),
      "ordinary comment headers open their newest navigable member")
    expect(InboxBundle(items: [], identity: "empty").openTarget == nil,
      "empty bundles do not invent an external destination")
    var noAnchor = mentionedComment
    noAnchor["url"] = .string("https://example.test/browse/TEST-1?focusedCommentId=")
    let noAnchorBundle = InboxBundle(
      items: [InboxNotification(raw: .object(attachedFiles)), InboxNotification(raw: .object(noAnchor))],
      identity: "empty-comment-anchor")
    expect(noAnchorBundle.openTarget?.serviceID == .number(100),
      "an empty focusedCommentId never outranks the newest navigable member")
    let workflowSummary = [
      "QA 상태: 검토 중 → 확인 완료", "상태: 진행 중 → 완료",
      "댓글에서 회원님을 언급했습니다", "첨부파일 1개 추가",
    ]
    let workflowMetadata: JSONValue = .object([
      "id": .string("jira-activity-window:account:workflow-comment"),
      "correlation": .string("activity-window"),
      "title": .string("작성자님이 QA 상태, 상태, 댓글과 첨부파일을 변경했습니다"),
      "summary": .array(workflowSummary.map(JSONValue.string)),
      "attachmentCount": .number(1), "hasMention": .bool(true), "changeCount": .number(4),
    ])
    let workflowItems = [
      ("workflow-comment", "작성자님이 댓글에서 회원님을 언급했습니다", "mentioned", "?focusedCommentId=10"),
      ("workflow-qa", "작성자님이 QA 상태 항목을 변경했습니다", "updated", ""),
      ("workflow-status", "작성자님이 상태 항목을 변경했습니다", "updated", ""),
      ("workflow-attachment", "작성자님이 첨부파일 항목을 변경했습니다", "updated", ""),
    ].enumerated().map { index, activity -> InboxNotification in
      var item = mentionedComment
      item["id"] = .string(activity.0)
      item["title"] = .string(activity.1)
      item["eventType"] = .string(activity.2)
      item["url"] = .string("https://example.test/browse/TEST-1" + activity.3)
      item["timestamp"] = .string("2026-11-02T02:00:0\(index)Z")
      item["jiraActivity"] = workflowMetadata
      return InboxNotification(raw: .object(item))
    }
    let workflowBundle = bundleInbox(workflowItems)[0]
    expect(workflowBundle.description.contains("연속 활동"),
      "general Jira workflow bundles describe consecutive activity without claiming one comment")
    func makeBundleStore(_ calls: Requests, items: [InboxNotification], markOnOpen: Bool = true) async -> AppStore {
      let result = AppStore(request: { try await calls.request($0, $1) }, openURL: { _, _ in })
      await result.start()
      var snapshot = fixture.object
      snapshot["notifications"] = .array(items.map(\.raw))
      snapshot["settings"] = .object(["markAsReadOnOpen": .bool(markOnOpen)])
      result.receive(frame: .object(["event": .string("changed"), "value": .object(snapshot)]))
      return result
    }
    expect(bundleInbox(workflowItems).count == 1
      && workflowBundle.items.map(\.serviceID) == workflowItems.reversed().map(\.serviceID),
      "one Jira workflow bundle retains the four original comment, QA, status and attachment IDs")
    expect(workflowBundle.activitySummary == workflowSummary
      && workflowBundle.title == workflowMetadata["title"].string,
      "collapsed workflow summary retains QA and status transitions, mention and attachment detail")
    let workflowArrival = InboxArrivalPresentation(items: workflowItems.map(\.raw))
    expect(workflowArrival.count == 1
      && workflowArrival.targets.array.map { $0["id"] } == workflowItems.map(\.serviceID),
      "one workflow arrival keeps every original navigation target")
    let closedWorkflowRows = inboxRows(notifications: workflowItems,
      accounts: fixture["accounts"].array.map(ConnectedAccount.init),
      collapsedProducts: [], expandedBundleIDs: [])
    expect(closedWorkflowRows.count == 2 && closedWorkflowRows.last?.id == workflowBundle.id,
      "collapsed workflow exposes one summary header without requiring its original rows")
    let expandedWorkflowRows = inboxRows(notifications: workflowItems,
      accounts: fixture["accounts"].array.map(ConnectedAccount.init),
      collapsedProducts: [], expandedBundleIDs: [workflowBundle.id])
    expect(expandedWorkflowRows.compactMap { row -> String? in
      if case .notification(let item) = row { return item.id }
      return nil
    } == workflowBundle.items.map(\.id),
      "expanding a workflow preserves the QA, status, comment and attachment original rows")
    var noSummaryMetadata = workflowMetadata.object
    noSummaryMetadata.removeValue(forKey: "summary")
    let noSummaryBundle = InboxBundle(items: workflowBundle.items.map { item in
      var raw = item.raw.object
      raw["jiraActivity"] = .object(noSummaryMetadata)
      return InboxNotification(raw: .object(raw))
    }, identity: "no-summary")
    expect(noSummaryBundle.activitySummary.isEmpty && noSummaryBundle.title == workflowBundle.title,
      "missing workflow summary never invents QA results or changes the supplied title")
    expect(workflowBundle.openTarget?.serviceID == .string("workflow-comment"),
      "newer QA, status and attachment changes cannot replace a workflow's comment destination")
    for suffix in ["?commentId=10", "#comment-10"] {
      let referencedBundle = InboxBundle(items: workflowBundle.items.map { item in
        guard item.serviceID == .string("workflow-comment") else { return item }
        var raw = item.raw.object
        raw["url"] = .string("https://example.test/browse/TEST-1" + suffix)
        return InboxNotification(raw: .object(raw))
      }, identity: "comment-reference")
      expect(referencedBundle.openTarget?.serviceID == .string("workflow-comment"),
        "a validated alternate comment reference remains the representative workflow destination: \(suffix)")
    }
    let templateTitle = "합성 커밋 작성자님이 커밋에서 이 티켓을 언급했습니다 (3개)"
    let templateItems: [InboxNotification] = (0..<3).map { index in
      var item = raw[0].object
      item["id"] = .string("template-\(index)")
      item["actorName"] = .string("합성 연동 봇")
      item["title"] = .string("합성 커밋 작성자님이 커밋에서 이 티켓을 언급했습니다")
      item["description"] = .string("합성 커밋 \(index + 1)")
      item["subjectTitle"] = .string("합성 티켓")
      item["read"] = .bool(false)
      item["url"] = .string("https://example.test/browse/TEST-1?focusedCommentId=\(100 + index)")
      item["timestamp"] = .string("2026-11-02T02:00:\(String(format: "%02d", index * 15))Z")
      item["jiraActivity"] = .object([
        "id": .string("template-window:synthetic"), "correlation": .string("template-window"),
        "actorName": .string("합성 커밋 작성자"), "title": .string(templateTitle), "changeCount": .number(3),
      ])
      return InboxNotification(raw: .object(item))
    }
    let templateBundle = bundleInbox(templateItems)[0]
    let unresolvedTemplateItems = templateItems.map { item in
      var raw = item.raw.object
      raw.removeValue(forKey: "jiraActivity")
      raw["commentRuleId"] = .string("custom-rule-without-body-actor")
      raw["title"] = .string("합성 연동 봇님이 댓글을 추가했습니다")
      return InboxNotification(raw: .object(raw))
    }
    expect(bundleInbox(unresolvedTemplateItems).count == 3,
      "legacy comment fallback cannot regroup templates when the service lacks body-actor evidence")
    expect(templateBundle.items.count == 3 && templateBundle.title == templateTitle
      && templateBundle.description == "합성 커밋 작성자, 합성 티켓, 연속 언급",
      "template bundles present the body actor and supplied title without attributing them to the integration bot")
    let templateRows = inboxRows(notifications: templateItems, accounts: fixture["accounts"].array.map(ConnectedAccount.init),
      collapsedProducts: [], expandedBundleIDs: [templateBundle.id])
    expect(templateRows.compactMap { row -> String? in
      if case .notification(let item) = row { return item.id }
      return nil
    } == templateBundle.items.map(\.id), "expanded template bundle keeps every original commit row")
    let templateRequests = Requests()
    let templateStore = await makeBundleStore(templateRequests, items: templateBundle.items)
    await templateStore.inbox.open(templateBundle, background: true)
    let templateCalls = await templateRequests.calls
    expect(templateCalls.filter { $0.0 == "open" }.count == 1
      && templateCalls.last { $0.0 == "open" }?.1.first?.string == templateBundle.openTarget?.destination
      && templateCalls.last { $0.0 == "open" }?.1.last?["background"] == .bool(true)
      && templateCalls.filter { $0.0 == "read" }.count == 1
      && templateCalls.last { $0.0 == "read" }?.1.first?["ids"].array == templateBundle.items.map(\.serviceID)
      && templateStore.inbox.unreadCount == 0,
      "template header opens once with Command-click intent and reads all three original notifications together")
    print("template bundle presentation and grouped open/read: passed")
    let workflowRequests = Requests()
    let workflowStore = await makeBundleStore(workflowRequests, items: workflowItems)
    await workflowStore.inbox.open(workflowBundle, background: true)
    let workflowCalls = await workflowRequests.calls
    expect(workflowCalls.filter { $0.0 == "open" }.count == 1
      && workflowCalls.last { $0.0 == "open" }?.1.first?.string
        == workflowItems[0].url
      && workflowCalls.last { $0.0 == "open" }?.1.last?["background"] == .bool(true),
      "workflow header opens its original comment once and preserves the window-keeping option")
    expect(workflowCalls.filter { $0.0 == "read" }.count == 1
      && workflowCalls.last { $0.0 == "read" }?.1.first?["ids"].array
        == workflowBundle.items.map(\.serviceID)
      && workflowStore.inbox.unreadCount == 0,
      "opening one workflow reads all four original IDs through the existing account batch")
    let workflowReads = ControlledReads()
    let failedWorkflowStore = AppStore(request: { try await workflowReads.request($0, $1) },
      openURL: { _, _ in })
    var workflowHostSnapshots: [JSONValue] = []
    failedWorkflowStore.onSnapshot = { workflowHostSnapshots.append($0) }
    await failedWorkflowStore.start()
    var workflowSnapshot = fixture.object
    workflowSnapshot["notifications"] = .array(workflowItems.map(\.raw))
    failedWorkflowStore.receive(frame: .object(["event": .string("changed"), "value": .object(workflowSnapshot)]))
    let workflowReadTask = Task { await failedWorkflowStore.inbox.open(workflowBundle) }
    while !(await workflowReads.waiting) { await Task.yield() }
    expect(failedWorkflowStore.inbox.unreadCount == 0
      && workflowHostSnapshots.last?["notifications"].array.allSatisfy { $0["read"].bool } == true,
      "pending workflow read immediately clears its four inbox rows and the menu bar dot together")
    await workflowReads.fail()
    await workflowReadTask.value
    expect(failedWorkflowStore.inbox.unreadCount == 4
      && workflowHostSnapshots.last?["notifications"].array.allSatisfy { !$0["read"].bool } == true
      && failedWorkflowStore.operations.error == "합성 읽음 거절",
      "a failed workflow read restores all four original notifications and the menu bar dot")
    let lateWorkflowRequests = Requests()
    let lateWorkflowStore = await makeBundleStore(lateWorkflowRequests, items: workflowItems)
    lateWorkflowStore.inbox.toggleBundle(workflowBundle.id)
    var laterActivity = workflowItems[2].raw.object
    laterActivity["id"] = .string("workflow-later-status")
    laterActivity["timestamp"] = .string("2026-11-02T02:00:04Z")
    var laterWorkflowMetadata = workflowMetadata.object
    laterWorkflowMetadata["changeCount"] = .number(5)
    let laterWorkflowItems = (workflowItems + [InboxNotification(raw: .object(laterActivity))]).map { item in
      var raw = item.raw.object
      raw["jiraActivity"] = .object(laterWorkflowMetadata)
      return InboxNotification(raw: .object(raw))
    }
    workflowSnapshot["notifications"] = .array(laterWorkflowItems.map(\.raw))
    lateWorkflowStore.receive(frame: .object(["event": .string("changed"), "value": .object(workflowSnapshot)]))
    let laterWorkflowBundle = bundleInbox(lateWorkflowStore.inbox.notifications)[0]
    expect(laterWorkflowBundle.id == workflowBundle.id
      && lateWorkflowStore.inbox.expandedBundleIDs.contains(workflowBundle.id)
      && laterWorkflowBundle.items.count == 5
      && laterWorkflowBundle.activitySummary == workflowSummary,
      "a later server-correlated activity preserves the workflow's identity, disclosure and summary")
    lateWorkflowStore.inbox.toggleBundle(workflowBundle.id)
    expect(!lateWorkflowStore.inbox.expandedBundleIDs.contains(workflowBundle.id)
      && lateWorkflowStore.inbox.notifications.allSatisfy { !$0.isRead }
      && lateWorkflowStore.inbox.rows.contains { $0.id == workflowBundle.id },
      "collapsing a workflow keeps its summary and unread originals without navigation or mutation")
    var unresolvedWorkflowMetadata = workflowMetadata.object
    unresolvedWorkflowMetadata["id"] = .string("jira-activity-window:account:workflow-qa")
    let unresolvedWorkflowItems = Array(workflowItems[1...2]).map { item in
      var raw = item.raw.object
      raw["jiraActivity"] = .object(unresolvedWorkflowMetadata)
      return InboxNotification(raw: .object(raw))
    }
    let unresolvedWorkflowBundle = bundleInbox(unresolvedWorkflowItems)[0]
    let resolvedNavigationRequests = Requests()
    let resolvedNavigationStore = await makeBundleStore(resolvedNavigationRequests, items: unresolvedWorkflowItems)
    resolvedNavigationStore.inbox.toggleBundle(unresolvedWorkflowBundle.id)
    resolvedNavigationStore.inbox.focusedNotificationID = unresolvedWorkflowBundle.id
    workflowSnapshot["notifications"] = .array(workflowItems.map(\.raw))
    resolvedNavigationStore.receive(frame: .object(["event": .string("changed"), "value": .object(workflowSnapshot)]))
    expect(unresolvedWorkflowBundle.id != workflowBundle.id
      && resolvedNavigationStore.inbox.expandedBundleIDs.contains(workflowBundle.id)
      && !resolvedNavigationStore.inbox.expandedBundleIDs.contains(unresolvedWorkflowBundle.id)
      && resolvedNavigationStore.inbox.focusedNotificationID == workflowBundle.id,
      "a resolved earlier comment migrates the expanded and focused workflow by overlapping original identities")
    expect(resolvedNavigationStore.inbox.handleInboxKey("enter", background: true),
      "the migrated workflow header remains available to keyboard activation")
    for _ in 0..<100 where await resolvedNavigationRequests.calls.allSatisfy({ $0.0 != "read" }) {
      try? await Task.sleep(nanoseconds: 1_000_000)
    }
    let resolvedNavigationCalls = await resolvedNavigationRequests.calls
    expect(resolvedNavigationCalls.filter { $0.0 == "open" }.count == 1
      && resolvedNavigationCalls.last { $0.0 == "open" }?.1.first?.string == workflowItems[0].url
      && resolvedNavigationCalls.last { $0.0 == "read" }?.1.first?["ids"].array
        == workflowBundle.items.map(\.serviceID),
      "Enter after comment resolution opens its comment once and reads all four resolved originals")
    let singletonNavigationRequests = Requests()
    let singletonNavigationStore = await makeBundleStore(singletonNavigationRequests, items: unresolvedWorkflowItems)
    singletonNavigationStore.inbox.toggleBundle(unresolvedWorkflowBundle.id)
    singletonNavigationStore.inbox.focusedNotificationID = unresolvedWorkflowBundle.id
    var remainingWorkflowItem = unresolvedWorkflowItems[0].raw.object
    remainingWorkflowItem.removeValue(forKey: "jiraActivity")
    workflowSnapshot["notifications"] = .array([.object(remainingWorkflowItem)])
    singletonNavigationStore.receive(frame: .object(["event": .string("changed"), "value": .object(workflowSnapshot)]))
    expect(singletonNavigationStore.inbox.focusedNotificationID == unresolvedWorkflowItems[0].id
      && singletonNavigationStore.inbox.expandedBundleIDs.isEmpty,
      "a workflow reduced to one original moves focus to that notification and retires stale disclosure")
    let removedNavigationRequests = Requests()
    let removedNavigationStore = await makeBundleStore(removedNavigationRequests, items: unresolvedWorkflowItems)
    removedNavigationStore.inbox.toggleBundle(unresolvedWorkflowBundle.id)
    removedNavigationStore.inbox.focusedNotificationID = unresolvedWorkflowBundle.id
    workflowSnapshot["notifications"] = .array([])
    removedNavigationStore.receive(frame: .object(["event": .string("changed"), "value": .object(workflowSnapshot)]))
    expect(removedNavigationStore.inbox.focusedNotificationID == nil
      && removedNavigationStore.inbox.expandedBundleIDs.isEmpty,
      "a removed workflow clears focus and disclosure without retaining an invisible keyboard target")
    let isolatedNavigationRequests = Requests()
    let isolatedNavigationStore = await makeBundleStore(isolatedNavigationRequests, items: unresolvedWorkflowItems)
    var otherNavigationAccount = fixture["accounts"].array[0].object
    otherNavigationAccount["id"] = .string("second-account")
    var isolatedNavigationSnapshot = fixture.object
    isolatedNavigationSnapshot["accounts"] = .array(fixture["accounts"].array + [.object(otherNavigationAccount)])
    isolatedNavigationSnapshot["notifications"] = .array(unresolvedWorkflowItems.map(\.raw))
    isolatedNavigationStore.receive(frame: .object(["event": .string("changed"), "value": .object(isolatedNavigationSnapshot)]))
    isolatedNavigationStore.inbox.toggleBundle(unresolvedWorkflowBundle.id)
    isolatedNavigationStore.inbox.focusedNotificationID = unresolvedWorkflowBundle.id
    isolatedNavigationSnapshot["notifications"] = .array(unresolvedWorkflowItems.map { item in
      var raw = item.raw.object
      raw["accountId"] = .string("second-account")
      var metadata = unresolvedWorkflowMetadata
      metadata["id"] = .string("jira-activity-window:second-account:workflow-qa")
      raw["jiraActivity"] = .object(metadata)
      return .object(raw)
    })
    isolatedNavigationStore.receive(frame: .object(["event": .string("changed"), "value": .object(isolatedNavigationSnapshot)]))
    expect(isolatedNavigationStore.inbox.focusedNotificationID == nil
      && isolatedNavigationStore.inbox.expandedBundleIDs.isEmpty
      && isolatedNavigationStore.inbox.notifications.count == 2,
      "same provider IDs and display names in another unchanged connected account cannot inherit navigation")
    let bundleOpenRequests = Requests()
    let bundleOpenStore = await makeBundleStore(bundleOpenRequests, items: activityBundle.items)
    await bundleOpenStore.inbox.open(activityBundle, background: true)
    let bundleOpenCalls = await bundleOpenRequests.calls
    let bundleOpened = bundleOpenCalls.filter { $0.0 == "open" }
    expect(bundleOpened.count == 1 && bundleOpened[0].1.first?.string == mentionedComment["url"]?.string
      && bundleOpened[0].1.last?["background"] == .bool(true),
      "one bundle activation opens its comment URL once and preserves Command-click background intent")
    let openedBundleReads = bundleOpenCalls.filter { $0.0 == "read" }
    expect(openedBundleReads.count == 1
      && openedBundleReads[0].1.first?["ids"].array == activityBundle.items.map(\.serviceID),
      "opening the activity sends both original unread IDs through one account read batch")
    expect(bundleOpenStore.inbox.notifications.allSatisfy(\.isRead),
      "bundle activation projects every member read in the shared inbox state")
    var readComment = mentionedComment
    readComment["read"] = .bool(true)
    let partialOpenBundle = InboxBundle(
      items: [InboxNotification(raw: .object(attachedFiles)), InboxNotification(raw: .object(readComment))],
      identity: "partial")
    let partialOpenRequests = Requests()
    let partialOpenStore = await makeBundleStore(partialOpenRequests, items: partialOpenBundle.items)
    await partialOpenStore.inbox.open(partialOpenBundle)
    let partialCalls = await partialOpenRequests.calls
    expect(partialCalls.last { $0.0 == "open" }?.1.first?.string == mentionedComment["url"]?.string
      && partialCalls.last { $0.0 == "read" }?.1.first?["ids"].array == [.number(100)],
      "an already-read representative still opens the comment and reads its unread attachment sibling")
    let noMarkRequests = Requests()
    let noMarkStore = await makeBundleStore(noMarkRequests, items: activityBundle.items, markOnOpen: false)
    await noMarkStore.inbox.open(activityBundle)
    let noMarkCalls = await noMarkRequests.calls
    expect(noMarkCalls.filter { $0.0 == "open" }.count == 1
      && noMarkCalls.allSatisfy { $0.0 != "read" } && noMarkStore.inbox.unreadCount == 2,
      "disabled mark-on-open keeps both bundle members unread while still opening one URL")
    let bundleFailureRequests = Requests()
    await bundleFailureRequests.setOpenFailure(true)
    let bundleFailureStore = await makeBundleStore(bundleFailureRequests, items: activityBundle.items)
    await bundleFailureStore.inbox.open(activityBundle)
    expect(await bundleFailureRequests.calls.allSatisfy { $0.0 != "read" },
      "failed bundle navigation never consumes either notification")
    expect(bundleFailureStore.inbox.unreadCount == 2
      && bundleFailureStore.operations.error == "합성 링크 열기 실패",
      "failed bundle navigation leaves both unread and surfaces the existing recovery error")
    let missingBundle = InboxBundle(items: activityBundle.items.map { item in
      var raw = item.raw.object
      raw["url"] = .string("")
      return InboxNotification(raw: .object(raw))
    }, identity: "missing-url")
    let missingRequests = Requests()
    let missingStore = await makeBundleStore(missingRequests, items: missingBundle.items)
    await missingStore.inbox.open(missingBundle)
    expect(await missingRequests.calls.allSatisfy { $0.0 != "open" && $0.0 != "read" },
      "bundles without a destination never invoke opener or read mutations")
    expect(missingStore.inbox.unreadCount == 2 && !missingStore.operations.error.isEmpty,
      "missing bundle destinations preserve unread state and explain why they cannot open")
    let bundleReadFailureRequests = Requests()
    await bundleReadFailureRequests.setReadFailure()
    let bundleReadFailureStore = await makeBundleStore(bundleReadFailureRequests, items: activityBundle.items)
    await bundleReadFailureStore.inbox.open(activityBundle)
    expect(bundleReadFailureStore.inbox.unreadCount == 2
      && bundleReadFailureStore.operations.error == "합성 읽음 실패",
      "a failed bundled read restores every original unread member after navigation succeeds")
    let sampleBundleRequests = Requests()
    let sampleBundleStore = await makeBundleStore(sampleBundleRequests, items: activityBundle.items)
    var sampleBundleSnapshot = fixture.object
    sampleBundleSnapshot["notifications"] = .array(activityBundle.items.map(\.raw))
    sampleBundleStore.startDemo(NativeDemoContent(snapshot: .object(sampleBundleSnapshot), boards: [:]))
    let sampleCallsBefore = await sampleBundleRequests.calls.filter { ["open", "read"].contains($0.0) }.count
    await sampleBundleStore.inbox.open(activityBundle)
    expect(await sampleBundleRequests.calls.filter { ["open", "read"].contains($0.0) }.count == sampleCallsBefore,
      "sample bundle activation never sends a real opener or read mutation")
    expect(sampleBundleStore.inbox.notifications.allSatisfy(\.isRead)
      && sampleBundleStore.session.snapshot["notifications"].array.allSatisfy { !$0["read"].bool },
      "sample bundle activation reads sample members without changing the real profile")
    let delayedBundleOpen = DelayedResponse("open")
    let staleBundleStore = AppStore(
      request: { await delayedBundleOpen.request($0, $1) }, openURL: { _, _ in })
    await staleBundleStore.start()
    var delayedBundleSnapshot = fixture.object
    delayedBundleSnapshot["notifications"] = .array(activityBundle.items.map(\.raw))
    staleBundleStore.receive(frame: .object(["event": .string("changed"), "value": .object(delayedBundleSnapshot)]))
    let staleBundleOpen = Task { await staleBundleStore.inbox.open(activityBundle) }
    while !(await delayedBundleOpen.waiting) { await Task.yield() }
    staleBundleStore.receive(frame: value(#"{"event":"changed","value":{"accounts":[],"notifications":[],"settings":{},"online":true}}"#))
    await delayedBundleOpen.finish(.null)
    await staleBundleOpen.value
    expect(await delayedBundleOpen.calls.allSatisfy { $0.0 != "read" },
      "an old bundle opener cannot mark notifications read after its account is removed")
    let keyboardOpenRequests = Requests()
    let keyboardOpenStore = await makeBundleStore(keyboardOpenRequests, items: activityBundle.items)
    keyboardOpenStore.inbox.focusedNotificationID = activityBundle.id
    expect(keyboardOpenStore.inbox.handleInboxKey("enter", background: true),
      "Enter activates a rendered bundle header")
    for _ in 0..<100 where await keyboardOpenRequests.calls.allSatisfy({ $0.0 != "read" }) {
      try? await Task.sleep(nanoseconds: 1_000_000)
    }
    let keyboardOpenCalls = await keyboardOpenRequests.calls
    expect(keyboardOpenCalls.filter { $0.0 == "open" }.count == 1
      && keyboardOpenCalls.last { $0.0 == "read" }?.1.first?["ids"].array == activityBundle.items.map(\.serviceID)
      && keyboardOpenStore.inbox.expandedBundleIDs.isEmpty,
      "Enter opens and reads the entire bundle while leaving disclosure state unchanged")
    expect(initialBundle.description == "작성자, 연속된 댓글 알림"
      && initialBundle.timestamp == "2026-11-02T02:00:25Z",
      "comment bundle summarizes actor and newest time rather than first comment body")
    var titled = raw[0].object
    titled["subjectTitle"] = .string("합성 이슈 제목")
    expect(InboxBundle(items: [InboxNotification(raw: .object(titled))], identity: "test").description
      == "작성자, 합성 이슈 제목", "comment bundle preserves original subject title")
    let pageItems = ["첫 페이지", "두 번째 페이지", "첫 페이지"].enumerated().map { index, title in
      InboxNotification(raw: .object(["id": .number(Double(index)), "product": .string("confluence"),
        "url": .string("https://example.test/wiki/spaces/TEAM/pages/\(index)"),
        "subjectTitle": .string(title)]))
    }
    expect(InboxBundle(items: pageItems, identity: "test").description == "TEAM, 첫 페이지, 두 번째 페이지",
      "page bundle shows ordered unique page names in its space")
    expect(InboxBundle(items: [], identity: "empty").description.isEmpty,
      "empty synthetic bundle has no invented content")
    var incoming = raw[2].object
    incoming["timestamp"] = .string("2026-11-02T02:00:26Z")
    let updatedBundle = bundleInbox(
      (Array(raw.prefix(2)) + [.object(incoming)]).map(InboxNotification.init))[0]
    expect(
      initialBundle.id == updatedBundle.id,
      "newer bundle members preserve disclosure identity and expansion")
    let projectionAccounts = fixture["accounts"].array.map(ConnectedAccount.init)
    let bundledItems = (Array(raw.prefix(2)) + [.object(incoming)]).map(InboxNotification.init)
    let collapsedRows = inboxRows(
      notifications: bundledItems, accounts: projectionAccounts,
      collapsedProducts: ["jira"], expandedBundleIDs: [updatedBundle.id])
    expect(
      collapsedRows.count == 1 && collapsedRows.first?.id == "product:jira",
      "collapsed products keep their header and hide individual rows")
    let closedBundleRows = inboxRows(
      notifications: bundledItems, accounts: projectionAccounts,
      collapsedProducts: [], expandedBundleIDs: [])
    expect(
      closedBundleRows.count == 2 && closedBundleRows.last?.id == updatedBundle.id,
      "closed bundles expose one stable header without creating member rows")
    let expandedRows = inboxRows(
      notifications: bundledItems, accounts: projectionAccounts,
      collapsedProducts: [], expandedBundleIDs: [initialBundle.id])
    let expandedNotifications = expandedRows.compactMap { row -> InboxNotification? in
      if case .notification(let item) = row { return item }
      return nil
    }
    expect(
      expandedNotifications.map(\.id) == updatedBundle.items.map(\.id),
      "expanded bundle members are direct rows with original scroll and focus identifiers")
    var anotherAccount = fixture["accounts"].array[0].object
    anotherAccount["id"] = .string("second-account")
    let twoAccounts = projectionAccounts + [ConnectedAccount(raw: .object(anotherAccount))]
    var anotherNotification = raw[0].object
    anotherNotification["accountId"] = .string("second-account")
    let separateAccountRows = inboxRows(
      notifications: [
        InboxNotification(raw: raw[0]), InboxNotification(raw: .object(anotherNotification)),
      ],
      accounts: twoAccounts, collapsedProducts: [], expandedBundleIDs: [])
    expect(
      separateAccountRows.map(\.id).contains("account:jira:account")
        && separateAccountRows.map(\.id).contains("account:jira:second-account")
        && Set(separateAccountRows.map(\.id)).count == separateAccountRows.count,
      "same-provider accounts keep separate headings and collision-free row identities")
    let largeFeed = (0..<500).map { index -> InboxNotification in
      var item = raw[0].object
      item["id"] = .string("large-\(index)")
      item["title"] = .string("예시 작성자님이 커밋에서 이 티켓을 언급했습니다")
      return InboxNotification(raw: .object(item))
    }
    let largeRows = inboxRows(
      notifications: largeFeed, accounts: projectionAccounts,
      collapsedProducts: [], expandedBundleIDs: [])
    let largeNotificationCount = largeRows.filter { row in
      if case .notification = row { return true }
      return false
    }.count
    expect(
      largeNotificationCount == 500 && largeRows.count == 501,
      "large unbundled feeds project every notification as an individual lazy-container row")
    expect(
      parsedNotificationDate("2026-11-02T02:00:00.125Z")
        == parsedNotificationDate("2026-11-02T11:00:00.125+09:00"),
      "date parsing preserves fractional seconds and timezone identity")
    expect(
      formattedDate("not-a-timestamp") == "not-a-timestamp",
      "invalid date display preserves the original source value")
    let keyboardStore = AppStore(
      request: { try await requests.request($0, $1) }, openURL: { _, _ in })
    var outsideProduct = raw[0].object
    outsideProduct["id"] = .string("outside-product")
    outsideProduct["product"] = .string("confluence")
    var keyboardSnapshot = fixture.object
    keyboardSnapshot["notifications"] = .array(raw + [.object(outsideProduct)])
    keyboardStore.receive(
      frame: .object(["event": .string("changed"), "value": .object(keyboardSnapshot)]))
    keyboardStore.inbox.collapsedProducts = ["jira"]
    keyboardStore.inbox.focusedNotificationID = "account:0"
    expect(
      !keyboardStore.inbox.handleInboxKey("enter", background: false)
        && !keyboardStore.inbox.handleInboxKey("e", background: false),
      "collapsed product members cannot open or mark read through a stale keyboard focus")
    expect(
      keyboardStore.inbox.handleInboxKey("down", background: false)
        && keyboardStore.inbox.focusedNotificationID == "account:outside-product",
      "keyboard navigation skips collapsed products and focuses a rendered row")
    keyboardStore.inbox.collapsedProducts = []
    keyboardStore.inbox.focusedNotificationID = "account:0"
    expect(
      !keyboardStore.inbox.handleInboxKey("enter", background: false)
        && !keyboardStore.inbox.handleInboxKey("e", background: false),
      "collapsed bundle members cannot open or mark read through a stale keyboard focus")
    expect(
      keyboardStore.inbox.handleInboxKey("j", background: false)
        && keyboardStore.inbox.focusedNotificationID == "account:2",
      "keyboard navigation skips collapsed bundle members")
    keyboardStore.inbox.expandedBundleIDs = [initialBundle.id]
    expect(
      keyboardStore.inbox.handleInboxKey("down", background: false)
        && keyboardStore.inbox.focusedNotificationID == initialBundle.id,
      "keyboard navigation visits the bundle header before its expanded members")
    expect(
      keyboardStore.inbox.handleInboxKey("down", background: false)
        && keyboardStore.inbox.focusedNotificationID == "account:1",
      "expanded bundle keyboard navigation follows the flat rendered row order")
    keyboardStore.inbox.focusedNotificationID = initialBundle.id
    let opensBeforeBundleToggle = await requests.calls.filter { $0.0 == "open" }.count
    expect(
      keyboardStore.inbox.handleInboxKey(" ", background: false)
        && !keyboardStore.inbox.expandedBundleIDs.contains(initialBundle.id),
      "Space on a bundle header collapses it without opening a member")
    expect(
      keyboardStore.inbox.handleInboxKey(" ", background: false)
        && keyboardStore.inbox.expandedBundleIDs.contains(initialBundle.id),
      "Space on a collapsed bundle expands it")
    expect(
      await requests.calls.filter { $0.0 == "open" }.count == opensBeforeBundleToggle,
      "bundle disclosure never requests an external URL")
    let bundleReadsBefore = await requests.calls.filter { $0.0 == "read" }.count
    expect(keyboardStore.inbox.handleInboxKey("e", background: false), "bundle header accepts the read shortcut")
    while await requests.calls.filter({ $0.0 == "read" }).count == bundleReadsBefore { await Task.yield() }
    while keyboardStore.operations.busy.contains("read") { await Task.yield() }
    let bundleRead = await requests.calls.last { $0.0 == "read" }
    expect(
      bundleRead?.1.first?["ids"].array == initialBundle.items.map(\.serviceID)
        && bundleRead?.1.first?["read"] == .bool(true),
      "read shortcut sends every bundle member through the serialized account read boundary")
    let confluence = InboxNotification(
      raw: value(
        "{\"product\":\"confluence\",\"title\":\"작성자님이 페이지를 업데이트했습니다\",\"url\":\"https://example.test/wiki/spaces/TEAM/pages/123/title\"}"
      ))
    expect(
      confluence.destination == "https://example.test/wiki/spaces/TEAM/history/123/title",
      "Confluence updates open history")
    let latestPage = InboxNotification(raw: value(
      #"{"id":"latest-page","product":"confluence","title":"작성자님이 페이지를 업데이트했습니다","url":"https://example.test/wiki/spaces/TEAM/pages/456/latest"}"#))
    let pageOpenBundle = InboxBundle(items: [latestPage, confluence], identity: "page-open")
    expect(pageOpenBundle.openTarget?.destination == "https://example.test/wiki/spaces/TEAM/history/456/latest",
      "page bundle headers retain the latest page's existing history destination")
    let commented = InboxNotification(
      raw: value(
        "{\"product\":\"confluence\",\"title\":\"댓글 mention\",\"url\":\"https://example.test/wiki/spaces/TEAM/pages/123#comment\"}"
      ))
    expect(commented.destination == commented.url, "explicit comment target preserved")
    let searchOnly = InboxNotification(raw: value(
      #"{"product":"confluence","searchUrl":"https://example.test/wiki/search?text=Sample"}"#))
    if case .open(let target) = notificationOpenDecision(searchOnly, original: false, isDemo: false) {
      expect(target == searchOnly.searchURL, "a first-view alert with only a title opens its search link")
    } else {
      expect(false, "the Confluence search fallback is actionable")
    }
    if case .unavailable = notificationOpenDecision(searchOnly, original: true, isDemo: false) {} else {
      expect(false, "a search result is never presented as the original document")
    }
    let removedAccountSnapshot = value(
      "{\"accounts\":[],\"notifications\":[],\"settings\":{\"desktopNotifications\":false},\"online\":true}"
    )
    let delayedHydration = DelayedResponse("state")
    let hydratingStore = AppStore(
      request: { await delayedHydration.request($0, $1) }, openURL: { _, _ in })
    let hydration = Task { await hydratingStore.start() }
    while !(await delayedHydration.waiting) { await Task.yield() }
    hydratingStore.receive(
      frame: .object(["event": .string("changed"), "value": removedAccountSnapshot]))
    await delayedHydration.finish(fixture)
    await hydration.value
    expect(
      hydratingStore.session.snapshot == removedAccountSnapshot,
      "late initial state cannot overwrite a newer changed event")
    for method in ["settings", "read", "account-add"] {
      let delayed = DelayedResponse(method)
      let delayedStore = AppStore(request: { await delayed.request($0, $1) }, openURL: { _, _ in })
      await delayedStore.start()
      let pending = Task {
        if method == "read" {
          await delayedStore.inbox.markRead(delayedStore.inbox.notifications, read: true)
        } else if method == "account-add" {
          try! await delayedStore.connectAccount(.object([:]))
        } else {
          _ = await delayedStore.operations.perform(method, .object(["desktopNotifications": .bool(true)]))
        }
      }
      while !(await delayed.waiting) { await Task.yield() }
      delayedStore.receive(
        frame: .object(["event": .string("changed"), "value": removedAccountSnapshot]))
      await delayed.finish(fixture)
      await pending.value
      expect(
        delayedStore.session.snapshot == removedAccountSnapshot,
        "late \(method) response cannot roll back settings or resurrect a removed account")
    }
    let delayedWork = DelayedResponse("work")
    let workStore = AppStore(request: { await delayedWork.request($0, $1) }, openURL: { _, _ in })
    _ = workStore.session.applySnapshot(fixture)
    let refreshing = Task { await workStore.work.refreshWork() }
    while !(await delayedWork.waiting) { await Task.yield() }
    let currentWork = value("{\"loaded\":true,\"online\":true,\"accounts\":[]}")
    workStore.receive(frame: .object(["event": .string("work-changed"), "value": currentWork]))
    await delayedWork.finish(value("{\"accounts\":[{\"accountId\":\"removed\"}]}"))
    await refreshing.value
    expect(workStore.work.snapshot == currentWork, "late work request cannot overwrite newer work events")
    // Recovery retains only failed batches and keeps the original mutation direction.
    let recoveryReads = ControlledReads()
    let recoveryStore = AppStore(request: { try await recoveryReads.request($0, $1) }, openURL: { _, _ in })
    let recoveryFixture = value("""
      {"online":true,"accounts":[{"id":"account","provider":"atlassian","lastSyncAt":1},{"id":"other","provider":"atlassian","lastSyncAt":1}],"notifications":[{"id":42,"accountId":"account","product":"jira","read":false},{"id":43,"accountId":"other","product":"jira","read":false}]}
      """)
    recoveryStore.receive(frame: .object(["event": .string("changed"), "value": recoveryFixture]))
    let mixedRead = Task { await recoveryStore.inbox.markRead(recoveryStore.inbox.notifications, read: true) }
    while !(await recoveryReads.waiting) { await Task.yield() }
    let failedAccount = (await recoveryReads.calls)[0][0]["accountId"].string
    await recoveryReads.fail()
    while !(await recoveryReads.waiting) { await Task.yield() }
    await recoveryReads.finish()
    await mixedRead.value
    expect(recoveryStore.inbox.failedReadRecovery?.items.count == 1
      && recoveryStore.inbox.failedReadRecovery?.items.first?.accountID == failedAccount,
      "only the failed account batch remains recoverable after a partial success")
    expect(recoveryStore.inbox.failedReadRecovery?.retryTitle == "읽음 처리 다시 시도"
      && recoveryStore.inbox.notifications.contains { $0.accountID == failedAccount && !$0.isRead },
      "failed read restores its row and exposes an explicitly owned read recovery")
    let retryRead = Task { await recoveryStore.inbox.retryFailedRead() }
    while !(await recoveryReads.waiting) { await Task.yield() }
    await recoveryStore.inbox.retryFailedRead()
    let recoveryCalls = await recoveryReads.calls
    expect(recoveryCalls.count == 3 && recoveryCalls.last?[0]["accountId"].string == failedAccount
      && recoveryCalls.last?[0]["read"].bool == true,
      "manual retry sends the failed batch once and excludes successful batches")
    await recoveryReads.fail()
    await retryRead.value
    expect(recoveryStore.inbox.failedReadRecovery != nil && !recoveryStore.inbox.isRetryingFailedRead,
      "final manual failure keeps a usable recovery and ends its busy lifetime")
    let successRetry = Task { await recoveryStore.inbox.retryFailedRead() }
    while !(await recoveryReads.waiting) { await Task.yield() }
    await recoveryReads.finish()
    await successRetry.value
    expect(recoveryStore.inbox.failedReadRecovery == nil && recoveryStore.operations.error.isEmpty,
      "successful manual read removes its owned notice and error")

    let staleReads = ControlledReads()
    let staleStore = AppStore(request: { try await staleReads.request($0, $1) }, openURL: { _, _ in })
    staleStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    let failingRead = Task { await staleStore.inbox.markRead(staleStore.inbox.notifications, read: true) }
    while !(await staleReads.waiting) { await Task.yield() }
    await staleReads.fail(); await failingRead.value
    let newerUnread = Task { await staleStore.inbox.markRead(staleStore.inbox.notifications, read: false) }
    while !(await staleReads.waiting) { await Task.yield() }
    expect(staleStore.inbox.failedReadRecovery == nil, "a newer user intent invalidates the old read recovery immediately")
    await staleReads.fail(); await newerUnread.value
    expect(staleStore.inbox.failedReadRecovery?.retryTitle == "미읽음 복원 다시 시도",
      "unread restoration recovery preserves the opposite user intent")
    staleStore.inbox.dismissFailedRead()
    expect(staleStore.inbox.failedReadRecovery == nil && !staleStore.inbox.notifications[0].isRead,
      "dismissing the failure only clears its notice and does not mark the notification read")
    let generationFailure = Task { await staleStore.inbox.markRead(staleStore.inbox.notifications, read: true) }
    while !(await staleReads.waiting) { await Task.yield() }
    await staleReads.fail(); await generationFailure.value
    staleStore.receive(frame: .object(["event": .string("changed"), "value": value("{\"accounts\":[],\"notifications\":[],\"online\":true}")]))
    let callsBeforeStaleRetry = await staleReads.calls.count
    await staleStore.inbox.retryFailedRead()
    let callsAfterStaleRetry = await staleReads.calls.count
    expect(staleStore.inbox.failedReadRecovery == nil && callsAfterStaleRetry == callsBeforeStaleRetry,
      "account generation change discards failed targets without issuing a stale request")
    for resolved in [false, true] {
      let validationReads = ControlledReads()
      let validationStore = AppStore(request: { try await validationReads.request($0, $1) }, openURL: { _, _ in })
      validationStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
      let original = Task { await validationStore.inbox.markRead(validationStore.inbox.notifications, read: true) }
      while !(await validationReads.waiting) { await Task.yield() }
      await validationReads.fail(); await original.value
      var offline = fixture.object
      offline["online"] = .bool(false)
      validationStore.receive(frame: .object(["event": .string("changed"), "value": .object(offline)]))
      await validationStore.inbox.retryFailedRead()
      let offlineCalls = await validationReads.calls.count
      expect(offlineCalls == 1 && validationStore.inbox.failedReadRecovery != nil,
        "offline recovery stays available without sending requests")
      var refreshed = fixture.object
      if resolved {
        var item = fixture["notifications"].array[0].object
        item["read"] = .bool(true)
        refreshed["notifications"] = .array([.object(item)])
      } else { refreshed["notifications"] = .array([]) }
      validationStore.receive(frame: .object(["event": .string("changed"), "value": .object(refreshed)]))
      await validationStore.inbox.retryFailedRead()
      let validatedCalls = await validationReads.calls.count
      expect(validatedCalls == 1 && validationStore.inbox.failedReadRecovery == nil,
        "missing or already resolved authoritative targets cannot replay a stale read")
    }
    let repeatedReads = ControlledReads()
    let repeatedStore = AppStore(request: { try await repeatedReads.request($0, $1) }, openURL: { _, _ in })
    repeatedStore.receive(frame: .object(["event": .string("changed"), "value": recoveryFixture]))
    let twoFailures = Task { await repeatedStore.inbox.markRead(repeatedStore.inbox.notifications, read: true) }
    for _ in 0..<2 {
      while !(await repeatedReads.waiting) { await Task.yield() }
      await repeatedReads.fail()
    }
    await twoFailures.value
    expect(repeatedStore.inbox.failedReadRecovery?.items.count == 2,
      "one intent retains both failed account batches")
    let mixedRetry = Task { await repeatedStore.inbox.retryFailedRead() }
    while !(await repeatedReads.waiting) { await Task.yield() }
    await repeatedReads.finish()
    while !(await repeatedReads.waiting) { await Task.yield() }
    await repeatedReads.fail(); await mixedRetry.value
    expect(repeatedStore.inbox.failedReadRecovery?.items.count == 1,
      "retry success then failure retains one failed target without duplicate recovery entries")
    print("manual read retry store regressions: ok")
    let reloadRequests = ControlledNotificationReloads()
    let reloadStore = AppStore(request: { try await reloadRequests.request($0, $1) }, openURL: { _, _ in })
    reloadStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    reloadStore.receive(frame: .object(["event": .string("runtime-error"), "value": .string("합성 조회 오류")]))
    let firstErrorRevision = reloadStore.operations.errorRevision
    reloadStore.operations.error = "합성 조회 오류"
    expect(reloadStore.operations.errorRevision > firstErrorRevision,
      "every generic error assignment advances ownership even when its message is unchanged")
    reloadStore.navigation.page = .work
    let reloading = Task { await reloadStore.reloadNotificationsAfterError() }
    while !(await reloadRequests.waiting) { await Task.yield() }
    expect(reloadStore.isReloadingNotificationsAfterError && !reloadStore.canReloadNotificationsAfterError,
      "a pending notification reload exposes busy state and blocks duplicate requests")
    await reloadStore.reloadNotificationsAfterError()
    let pendingReloadCalls = await reloadRequests.calls
    expect(pendingReloadCalls.count == 1 && pendingReloadCalls[0].0 == "refresh"
      && pendingReloadCalls[0].1.isEmpty,
      "generic recovery reloads notifications without read arguments or work-tab routing")
    await reloadRequests.finish(); await reloading.value
    expect(reloadStore.operations.error.isEmpty && !reloadStore.isReloadingNotificationsAfterError,
      "successful current-owner notification reload clears its generic error and busy state")
    for _ in 0..<2 {
      reloadStore.operations.error = "합성 조회 오류"
      let failingReload = Task { await reloadStore.reloadNotificationsAfterError() }
      while !(await reloadRequests.waiting) { await Task.yield() }
      await reloadRequests.fail(); await failingReload.value
      expect(reloadStore.operations.error == "합성 알림 조회 실패"
        && reloadStore.canReloadNotificationsAfterError && !reloadStore.isReloadingNotificationsAfterError,
        "repeated notification reload failure preserves an actionable error and releases busy state")
    }
    for fails in [false, true] {
      reloadStore.operations.error = "같은 새 오류"
      let guardedReload = Task { await reloadStore.reloadNotificationsAfterError() }
      while !(await reloadRequests.waiting) { await Task.yield() }
      reloadStore.operations.error = "같은 새 오류"
      let newerRevision = reloadStore.operations.errorRevision
      if fails { await reloadRequests.fail() } else { await reloadRequests.finish() }
      await guardedReload.value
      expect(reloadStore.operations.error == "같은 새 오류" && reloadStore.operations.errorRevision == newerRevision,
        "a newer same-message error survives a late notification reload success or failure")
    }
    await reloadStore.inbox.markRead(reloadStore.inbox.notifications, read: true)
    let preservedReadRecovery = reloadStore.inbox.failedReadRecovery!
    reloadStore.operations.error = "합성 조회 오류"
    let recoveryReload = Task { await reloadStore.reloadNotificationsAfterError() }
    while !(await reloadRequests.waiting) { await Task.yield() }
    await reloadRequests.finish(); await recoveryReload.value
    expect(reloadStore.inbox.failedReadRecovery?.sequence == preservedReadRecovery.sequence
      && reloadStore.inbox.failedReadRecovery?.items.map(\.id) == preservedReadRecovery.items.map(\.id)
      && reloadStore.inbox.failedReadRecovery?.isRead == preservedReadRecovery.isRead
      && reloadStore.inbox.failedReadRecovery?.message == preservedReadRecovery.message,
      "notification reload never clears or modifies the separately owned failed read recovery")
    let readReplayCount = await reloadRequests.calls.filter { $0.0 == "read" }.count
    expect(readReplayCount == 1, "generic notification reload never replays a stored failed read mutation")
    for busyKey in ["refresh", "work", "read"] {
      reloadStore.operations.error = "합성 조회 오류"
      reloadStore.operations.busy.insert(busyKey)
      expect(!reloadStore.canReloadNotificationsAfterError, "existing refresh/work/read ownership blocks duplicate reload")
      let beforeBlockedReload = await reloadRequests.calls.count
      await reloadStore.reloadNotificationsAfterError()
      let afterBlockedReload = await reloadRequests.calls.count
      expect(beforeBlockedReload == afterBlockedReload, "blocked reload issues no request")
      reloadStore.operations.busy.remove(busyKey)
    }
    for context in ["offline", "demo", "no-account"] {
      let invalidRequests = ControlledNotificationReloads()
      let invalidStore = AppStore(request: { try await invalidRequests.request($0, $1) }, openURL: { _, _ in })
      var invalidSnapshot = fixture.object
      if context == "offline" { invalidSnapshot["online"] = .bool(false) }
      if context == "no-account" { invalidSnapshot["accounts"] = .array([]) }
      invalidStore.receive(frame: .object(["event": .string("changed"), "value": .object(invalidSnapshot)]))
      if context == "demo" { invalidStore.session.demo = NativeDemoContent(snapshot: fixture, boards: [:]) }
      invalidStore.operations.error = "보존할 오류"
      expect(!invalidStore.canReloadNotificationsAfterError, "invalid offline/demo/account context disables generic reload")
      await invalidStore.reloadNotificationsAfterError()
      let invalidCalls = await invalidRequests.calls.count
      expect(invalidCalls == 0 && invalidStore.operations.error == "보존할 오류", "invalid context is a side-effect-free no-op")
    }
    for fails in [false, true] {
      let changedRequests = ControlledNotificationReloads()
      let changedStore = AppStore(request: { try await changedRequests.request($0, $1) }, openURL: { _, _ in })
      changedStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
      changedStore.operations.error = "이전 계정의 오류"
      let changedReload = Task { await changedStore.reloadNotificationsAfterError() }
      while !(await changedRequests.waiting) { await Task.yield() }
      var removedSnapshot = fixture.object
      removedSnapshot["accounts"] = .array([])
      removedSnapshot["notifications"] = .array([])
      changedStore.receive(frame: .object(["event": .string("changed"), "value": .object(removedSnapshot)]))
      let changedRevision = changedStore.operations.errorRevision
      if fails { await changedRequests.fail() } else { await changedRequests.finish() }
      await changedReload.value
      expect(changedStore.operations.error == "이전 계정의 오류" && changedStore.operations.errorRevision == changedRevision
        && !changedStore.isReloadingNotificationsAfterError,
        "a late reload response from a replaced account generation cannot mutate current error ownership")
    }
    for context in ["offline", "demo"] {
      for fails in [false, true] {
        let contextRequests = ControlledNotificationReloads()
        let contextStore = AppStore(request: { try await contextRequests.request($0, $1) }, openURL: { _, _ in })
        contextStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
        contextStore.operations.error = "현재 문맥 오류"
        let contextReload = Task { await contextStore.reloadNotificationsAfterError() }
        while !(await contextRequests.waiting) { await Task.yield() }
        if context == "offline" {
          var disconnected = fixture.object
          disconnected["online"] = .bool(false)
          contextStore.receive(frame: .object(["event": .string("changed"), "value": .object(disconnected)]))
        } else { contextStore.session.demo = NativeDemoContent(snapshot: fixture, boards: [:]) }
        let contextRevision = contextStore.operations.errorRevision
        if fails { await contextRequests.fail() } else { await contextRequests.finish() }
        await contextReload.value
        expect(contextStore.operations.error == "현재 문맥 오류" && contextStore.operations.errorRevision == contextRevision
          && !contextStore.isReloadingNotificationsAfterError,
          "entering offline or demo while awaiting prevents late reload feedback from changing current context")
      }
    }
    let accountErrorRequests = ControlledNotificationReloads()
    let accountErrorStore = AppStore(request: { try await accountErrorRequests.request($0, $1) }, openURL: { _, _ in })
    accountErrorStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    accountErrorStore.operations.error = "이전 조회 오류"
    let accountErrorReload = Task { await accountErrorStore.reloadNotificationsAfterError() }
    while !(await accountErrorRequests.waiting) { await Task.yield() }
    var failedAccountSnapshot = fixture.object
    var accountWithQueryError = fixture["accounts"].array[0].object
    accountWithQueryError["error"] = .string("합성 계정 조회 오류")
    failedAccountSnapshot["accounts"] = .array([.object(accountWithQueryError)])
    accountErrorStore.receive(frame: .object(["event": .string("changed"), "value": .object(failedAccountSnapshot)]))
    await accountErrorRequests.finish(); await accountErrorReload.value
    expect(accountErrorStore.operations.error.isEmpty && accountErrorStore.session.connectedAccounts[0].error == "합성 계정 조회 오류",
      "refresh completion clears only its generic error while preserving the newly published account error snapshot")
    print("generic notification reload store regressions: ok")
    let roundtrip = try! JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(fixture))
    expect(
      roundtrip == fixture && (try! JSONValue(any: fixture.foundationValue)) == fixture,
      "JSON boundary round trips")
    print("native store/model tests: \(checked) passed")
  }
}
