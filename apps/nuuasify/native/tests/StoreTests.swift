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
  let delayedMethod: String
  private var response: CheckedContinuation<JSONValue, Never>?
  var waiting: Bool { response != nil }
  init(_ method: String) { delayedMethod = method }
  func request(_ method: String, _ args: [JSONValue]) async -> JSONValue {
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
@main struct StoreTests {
  @MainActor static func main() async {
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message)
      checked += 1
    }
    let disclosureRequests = Requests()
    let disclosureStore = AppStore(
      request: { try await disclosureRequests.request($0, $1) }, openURL: { _, _ in })
    expect(disclosureStore.collapsedWorkGroupIDs.isEmpty, "work groups start expanded")
    disclosureStore.toggleWorkGroup("in-progress")
    expect(disclosureStore.collapsedWorkGroupIDs == ["in-progress"],
      "closing one work group leaves other groups expanded")
    disclosureStore.toggleWorkGroup("backlog")
    expect(disclosureStore.collapsedWorkGroupIDs == ["in-progress", "backlog"],
      "multiple work groups can be collapsed independently")
    disclosureStore.toggleWorkGroup("in-progress")
    expect(disclosureStore.collapsedWorkGroupIDs == ["backlog"],
      "reopening a work group preserves the other group's choice")
    expect(await disclosureRequests.calls.isEmpty,
      "work disclosures are presentation state and never invoke the service")
    disclosureStore.selectPage(.accounts)
    disclosureStore.selectPage(.work)
    await disclosureStore.refreshWork()
    disclosureStore.receive(frame: value(#"{"event":"work-changed","value":{"loaded":true,"accounts":[]}}"#))
    await Task.yield()
    expect(disclosureStore.collapsedWorkGroupIDs == ["backlog"],
      "page navigation, refresh and work events preserve work disclosures")
    disclosureStore.workMode = "tickets"
    disclosureStore.query = "합성 검색"
    disclosureStore.workMode = "mine"
    disclosureStore.query = ""
    expect(disclosureStore.collapsedWorkGroupIDs == ["backlog"],
      "view and search changes preserve the selected work disclosures")
    let newSession = AppStore(request: { _, _ in .null }, openURL: { _, _ in })
    expect(newSession.collapsedWorkGroupIDs.isEmpty,
      "a new app session starts expanded without persisting settings")
    let presentation = AppStore(request: { _, _ in .null }, openURL: { _, _ in })
    func showInbox(accounts: String, notifications: String = "[]", online: Bool = true) {
      presentation.receive(frame: value("""
        {"event":"changed","value":{"accounts":\(accounts),"notifications":\(notifications),"online":\(online)}}
        """))
    }
    expect(presentation.isInitialInboxLoading && presentation.inboxPresentationStatus == .loading,
      "unhydrated inbox shows loading instead of welcome")
    showInbox(accounts: "[]")
    expect(!presentation.isInitialInboxLoading && presentation.inboxPresentationStatus == .welcome
      && presentation.connectionDotStatus == .neutral,
      "hydrated accountless inbox welcomes with neutral connection status")
    showInbox(accounts: #"[{"id":"first","provider":"atlassian","lastSyncAt":null}]"#)
    expect(presentation.isInitialInboxLoading && presentation.inboxPresentationStatus == .loading
      && presentation.connectionDotStatus == .neutral,
      "connected account awaiting first sync remains loading and neutral")
    showInbox(accounts: #"[{"id":"first","lastSyncAt":0}]"#)
    expect(presentation.isInitialInboxLoading, "zero last-sync timestamp remains first-sync loading")
    showInbox(accounts: #"[{"id":"first","error":"합성 연결 오류"}]"#)
    expect(!presentation.isInitialInboxLoading && presentation.inboxPresentationStatus == .error
      && presentation.connectionDotStatus == .error,
      "failed first sync displays account error without an empty success state")
    showInbox(accounts: #"[{"id":"first"}]"#, online: false)
    expect(!presentation.isInitialInboxLoading && presentation.inboxPresentationStatus == .empty
      && presentation.connectionDotStatus == .error,
      "offline first sync does not wait indefinitely for a network result")
    showInbox(accounts: #"[{"id":"first","lastSyncAt":1},{"id":"second"}]"#)
    expect(presentation.isInitialInboxLoading && presentation.connectionDotStatus == .neutral,
      "every connected account must finish its initial sync before connected status")
    showInbox(accounts: #"[{"id":"first","lastSyncAt":1},{"id":"second","error":"오류"}]"#)
    expect(!presentation.isInitialInboxLoading && presentation.inboxPresentationStatus == .error
      && presentation.connectionDotStatus == .error,
      "other account errors terminate initial loading and take precedence over empty state")
    showInbox(accounts: #"[{"id":"first"}]"#,
      notifications: #"[{"id":"available","accountId":"first","product":"jira","read":false}]"#)
    expect(presentation.isInitialInboxLoading && presentation.inboxPresentationStatus == .ready,
      "existing unread notifications remain visible while initial sync is pending")
    showInbox(accounts: #"[{"id":"first","lastSyncAt":1}]"#)
    expect(!presentation.isInitialInboxLoading && presentation.inboxPresentationStatus == .empty
      && presentation.connectionDotStatus == .connected && !presentation.hasInboxFilters,
      "completed empty inbox has connected status and no active filter")
    presentation.selectedProducts = ["gitlab"]
    expect(presentation.hasInboxFilters, "product-only filtering distinguishes filtered empty results")
    presentation.selectedProducts = []
    presentation.query = " "
    expect(presentation.hasInboxFilters, "original nonempty search draft counts as active filter")
    presentation.query = ""
    presentation.product = "confluence"
    expect(presentation.hasInboxFilters, "legacy single-product filter counts as active filter")
    presentation.product = "all"
    presentation.accountFilter = "first"
    expect(presentation.hasInboxFilters, "account-specific filter counts as active filter")
    presentation.demo = NativeDemoContent(snapshot: value(#"{"accounts":[{"id":"sample","lastSyncAt":1}],"notifications":[],"online":true}"#), boards: [:])
    presentation.loaded = false
    expect(!presentation.isInitialInboxLoading && presentation.inboxPresentationStatus == .empty
      && presentation.connectionDotStatus == .neutral,
      "demo has no network loading or connected indicator regardless of real hydration")
    let requests = Requests()
    let store = AppStore(request: { try await requests.request($0, $1) }, openURL: { _, _ in })
    await store.start()
    expect(store.loaded && store.accounts.count == 1, "state hydrates named models")
    expect(store.notifications[0].serviceID == .number(42), "numeric provider IDs preserved")
    store.query = "본문 주체"
    expect(store.visibleNotifications.count == 1, "search includes description")
    store.query = "없는 검색"
    expect(store.visibleNotifications.isEmpty, "search excludes unrelated items")
    for query in ["jira", "example.test/browse/test-1"] {
      store.query = query
      expect(store.visibleNotifications.count == 1, "search includes product and original URL")
    }
    store.query = ""
    store.product = "gitlab"
    expect(store.visibleNotifications.isEmpty, "product filter")
    store.product = "all"
    store.accountFilter = "other"
    expect(store.visibleNotifications.isEmpty, "account filter")
    store.accountFilter = "all"
    store.product = "gitlab"
    store.accountFilter = "other"
    store.selectedProducts = ["gitlab"]
    let readsBeforeNavigation = await requests.calls.filter { $0.0 == "read" }.count
    store.receive(
      frame: value(
        "{\"event\":\"navigation\",\"value\":{\"targets\":[{\"id\":42,\"accountId\":\"account\"}]}}"
      ))
    await Task.yield()
    expect(
      !store.unreadOnly && store.focusedNotificationID == "account:42"
        && store.selectedProducts.isEmpty && store.visibleNotifications.count == 1,
      "notification tap reveals and focuses original row through filters")
    expect(
      await requests.calls.filter { $0.0 == "read" }.count == readsBeforeNavigation,
      "notification tap never marks original notification read")
    store.product = "gitlab"
    store.accountFilter = "other"
    store.selectedProducts = ["confluence"]
    store.collapsedProducts = ["jira"]
    store.navigateToUnreadInbox()
    expect(
      store.product == "all" && store.accountFilter == "all" && store.unreadOnly
        && store.selectedProducts.isEmpty && store.collapsedProducts.isEmpty,
      "generic unread navigation resets filters")
    store.query = "보존할 검색어"
    store.selectedProducts = ["jira", "confluence"]
    store.focusedNotificationID = "account:42"
    store.selectPage(.filters)
    store.selectPage(.accounts)
    expect(
      store.query == "보존할 검색어" && store.selectedProducts == ["jira", "confluence"]
        && store.focusedNotificationID == nil,
      "ordinary navigation preserves search and product choices while clearing row focus")
    store.query = ""
    store.selectedProducts = []
    store.focusedNotificationID = "account:42"
    store.setInboxMode(false)
    expect(
      !store.unreadOnly && store.collapsedProducts == ["jira", "gitlab", "confluence"]
        && store.focusedNotificationID == nil,
      "all mode starts with every product collapsed and no row focus")
    store.collapsedProducts.remove("jira")
    store.focusedNotificationID = "account:42"
    store.setInboxMode(false)
    expect(
      !store.collapsedProducts.contains("jira") && store.focusedNotificationID == "account:42",
      "selecting the same mode preserves explicit disclosure and focus choices")
    store.setInboxMode(true)
    expect(
      store.unreadOnly && store.collapsedProducts.isEmpty && store.focusedNotificationID == nil,
      "unread mode resets product disclosures to expanded and clears row focus")
    let filterStore = AppStore(
      request: { _, _ in .null }, openURL: { _, _ in })
    filterStore.receive(frame: value(
      """
      {"event":"changed","value":{"accounts":[{"id":"a","provider":"atlassian","hasOlder":true},{"id":"g","provider":"gitlab","hasOlder":true},{"id":"done","provider":"gitlab","hasOlder":false}],"notifications":[{"id":"gitlab","accountId":"g","product":"gitlab","eventType":"review_requested","read":false,"title":"독립 제목","url":"https://git.example.test/task/1"},{"id":"jira","accountId":"a","product":"jira","read":false,"title":"Jira 제목"}],"settings":{}}}
      """))
    filterStore.query = "리뷰 요청"
    expect(filterStore.visibleNotifications.map(\.id) == ["g:gitlab"], "search includes GitLab event labels")
    filterStore.query = ""
    filterStore.selectedProducts = ["jira", "gitlab"]
    expect(filterStore.visibleNotifications.count == 2, "product choices support multiple selections")
    filterStore.selectedProducts = ["confluence"]
    expect(filterStore.olderAccounts.map(\.id) == ["a"], "Confluence filter keeps only Atlassian older feeds")
    filterStore.selectedProducts = ["gitlab"]
    expect(filterStore.olderAccounts.map(\.id) == ["g"], "GitLab filter excludes unrelated older feeds")
    filterStore.selectedProducts = []
    expect(filterStore.olderAccounts.map(\.id) == ["a", "g"], "empty product selection includes every available older feed")
    let rule = CommentRuleDraft(
      value(
        "{\"id\":\"rule\",\"name\":\"합성 규칙\",\"pattern\":\"(?<actor>.*)\",\"titleTemplate\":\"${actor}\",\"actorFilter\":{\"mode\":\"blocklist\",\"names\":[\"본문 작성자\"]}}"
      ))
    store.ruleDrafts = [rule]
    store.ruleDrafts[0].name = "수정 중"
    store.ruleDrafts[0].ruleID = "changed-id"
    store.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    store.selectPage(.accounts)
    store.selectPage(.settings)
    expect(
      store.ruleDrafts[0].name == "수정 중" && store.ruleDrafts[0].id == rule.id,
      "polling and navigation preserve draft and editor identity")
    let preview = await store.previewRules(store.ruleDrafts, text: "본문 작성자 mentioned this issue")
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
    await optimisticStore.start()
    let optimisticRead = Task { await optimisticStore.markRead(optimisticStore.notifications, read: true) }
    while !(await optimisticReads.waiting) { await Task.yield() }
    expect(
      optimisticStore.visibleNotifications.isEmpty && optimisticStore.unreadCount == 0
        && optimisticStore.busy.contains("read"),
      "read intent immediately updates the inbox and disables repeated mark-all actions")
    expect(optimisticStore.snapshot == fixture, "optimistic read never mutates authoritative snapshot")
    optimisticStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    expect(optimisticStore.notifications[0].isRead, "poll snapshots cannot flash an in-flight read back to unread")
    await optimisticReads.finish()
    await optimisticRead.value
    expect(
      optimisticStore.notifications[0].isRead && !optimisticStore.busy.contains("read")
        && optimisticStore.snapshot == fixture,
      "successful request keeps its projection until ordered events acknowledge it without adopting response snapshots")
    var confirmedRead = fixture.object
    var confirmedItem = fixture["notifications"].array[0].object
    confirmedItem["read"] = .bool(true)
    confirmedRead["notifications"] = .array([.object(confirmedItem)])
    optimisticStore.receive(frame: .object(["event": .string("changed"), "value": .object(confirmedRead)]))
    optimisticStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    expect(!optimisticStore.notifications[0].isRead, "matching ordered acknowledgement retires the projection for later server changes")
    let failedReads = ControlledReads()
    let failedReadStore = AppStore(
      request: { try await failedReads.request($0, $1) }, openURL: { _, _ in })
    await failedReadStore.start()
    let failedRead = Task { await failedReadStore.markRead(failedReadStore.notifications, read: true) }
    while !(await failedReads.waiting) { await Task.yield() }
    await failedReads.fail()
    await failedRead.value
    expect(
      !failedReadStore.notifications[0].isRead && failedReadStore.snapshot == fixture
        && failedReadStore.error == "합성 읽음 거절" && !failedReadStore.busy.contains("read"),
      "failed latest read rolls back only its projection and exposes recovery without altering the snapshot")
    let supersededReads = ControlledReads()
    let supersededStore = AppStore(
      request: { try await supersededReads.request($0, $1) }, openURL: { _, _ in })
    await supersededStore.start()
    let supersededRead = Task { await supersededStore.markRead(supersededStore.notifications, read: false) }
    while !(await supersededReads.waiting) { await Task.yield() }
    let latestRead = Task { await supersededStore.markRead(supersededStore.notifications, read: true) }
    while !supersededStore.notifications[0].isRead { await Task.yield() }
    await supersededReads.fail()
    await supersededRead.value
    while !(await supersededReads.waiting) { await Task.yield() }
    let supersededReadCount = await supersededReads.calls.count
    expect(
      supersededStore.notifications[0].isRead && supersededStore.busy.contains("read")
        && supersededReadCount == 2,
      "failure of an earlier read cannot discard a newer queued intent or clear its busy state")
    supersededStore.receive(frame: .object(["event": .string("changed"), "value": .object(confirmedRead)]))
    await supersededReads.finish()
    await latestRead.value
    supersededStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    expect(
      !supersededStore.notifications[0].isRead && !supersededStore.busy.contains("read"),
      "acknowledgement before completion also retires the latest successful intent")
    let removedReads = ControlledReads()
    let removedReadStore = AppStore(
      request: { try await removedReads.request($0, $1) }, openURL: { _, _ in })
    await removedReadStore.start()
    let removedRead = Task { await removedReadStore.markRead(removedReadStore.notifications, read: true) }
    while !(await removedReads.waiting) { await Task.yield() }
    let queuedRemovedRead = Task { await removedReadStore.markRead(removedReadStore.notifications, read: false) }
    while removedReadStore.notifications[0].isRead { await Task.yield() }
    let removedReadSnapshot = value("{\"accounts\":[],\"notifications\":[],\"settings\":{},\"online\":true}")
    removedReadStore.receive(frame: .object(["event": .string("changed"), "value": removedReadSnapshot]))
    expect(!removedReadStore.busy.contains("read"), "account replacement clears obsolete read projections and busy state")
    await removedReads.fail()
    await removedRead.value
    await queuedRemovedRead.value
    let removedReadCount = await removedReads.calls.count
    expect(
      removedReadStore.snapshot == removedReadSnapshot && removedReadStore.notifications.isEmpty
        && removedReadStore.error.isEmpty && removedReadCount == 1,
      "removed accounts reject queued writes and ignore late read failures and response snapshots")
    let replacementReads = ControlledReads()
    let replacementReadStore = AppStore(
      request: { try await replacementReads.request($0, $1) }, openURL: { _, _ in })
    await replacementReadStore.start()
    let oldProfileRead = Task { await replacementReadStore.markRead(replacementReadStore.notifications, read: false) }
    while !(await replacementReads.waiting) { await Task.yield() }
    replacementReadStore.receive(frame: .object(["event": .string("changed"), "value": removedReadSnapshot]))
    replacementReadStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    let replacementRead = Task { await replacementReadStore.markRead(replacementReadStore.notifications, read: true) }
    while !replacementReadStore.notifications[0].isRead { await Task.yield() }
    await replacementReads.fail()
    await oldProfileRead.value
    while !(await replacementReads.waiting) { await Task.yield() }
    expect(
      replacementReadStore.notifications[0].isRead && replacementReadStore.busy.contains("read")
        && replacementReadStore.error.isEmpty,
      "old profile completion cannot clear a replacement profile's pending projection, busy state or error")
    replacementReadStore.receive(frame: .object(["event": .string("changed"), "value": .object(confirmedRead)]))
    await replacementReads.finish(fixture)
    await replacementRead.value
    expect(
      replacementReadStore.snapshot == .object(confirmedRead) && !replacementReadStore.busy.contains("read"),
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
    let chunkedRead = Task { await chunkedReadStore.markRead(chunkedReadStore.notifications, read: true) }
    while !(await chunkedReads.waiting) { await Task.yield() }
    expect(chunkedReadStore.unreadCount == 0, "large read action projects every chunk immediately")
    await chunkedReads.fail()
    while !(await chunkedReads.waiting) { await Task.yield() }
    expect(
      chunkedReadStore.unreadCount == 1000 && chunkedReadStore.busy.contains("read"),
      "failed chunk rolls back only its IDs while remaining queued IDs keep their intent")
    await chunkedReads.finish()
    await chunkedRead.value
    let chunkedCalls = await chunkedReads.calls
    expect(
      chunkedCalls.map { $0.first?["ids"].array.count ?? 0 } == [1000, 1]
        && chunkedReadStore.unreadCount == 1000 && !chunkedReadStore.busy.contains("read"),
      "mixed chunk outcomes preserve the existing 1000-ID request bound and successful projection")
    let demoRequests = Requests()
    let demoStore = AppStore(
      request: { try await demoRequests.request($0, $1) }, openURL: { _, _ in })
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
    demoStore.selectedProducts = ["jira"]
    demoStore.startDemo(sampleContent)
    expect(
      demoStore.isDemo && demoStore.page == .inbox && demoStore.unreadOnly
        && demoStore.accounts.map(\.id) == ["sample"]
        && demoStore.connectedAccounts.map(\.id) == ["account"]
        && demoStore.query == "보존한 검색" && demoStore.selectedProducts == ["jira"],
      "entering demo projects sample accounts while preserving real account management and original search choices")
    demoStore.query = ""
    expect(
      demoStore.displayedWork == sampleWork && demoStore.displayedBoard == sampleBoard
        && demoStore.cards.map(\.id) == ["sample-ticket"] && demoStore.snapshot == fixture,
      "demo work and card projections never replace real authoritative state")
    let providerMethods: Set<String> = ["refresh", "work", "workboard", "full-context", "read", "open"]
    let providerCallsBeforeDemoActions = await demoRequests.calls.filter { providerMethods.contains($0.0) }.count
    demoStore.selectPage(.work)
    await demoStore.refresh()
    await demoStore.refreshWork()
    await demoStore.loadBoard()
    await demoStore.loadContext(WorkCard(raw: sampleBoard["cards"].array[0]))
    await demoStore.open(demoStore.notifications[0], background: true)
    await Task.yield()
    expect(
      await demoRequests.calls.filter { providerMethods.contains($0.0) }.count == providerCallsBeforeDemoActions,
      "demo navigation, refresh, details, open and read never invoke real provider or browser boundaries")
    expect(
      demoStore.notifications[0].isRead && demoStore.snapshot == fixture
        && demoStore.message.hasPrefix("샘플 알림"),
      "demo opens only show sample guidance and apply mark-on-open in memory")
    await demoStore.markRead(demoStore.notifications, read: false)
    demoStore.receive(frame: .object(["event": .string("changed"), "value": .object(confirmedRead)]))
    expect(
      !demoStore.notifications[0].isRead && demoStore.snapshot == .object(confirmedRead)
        && demoStore.settings == fixture["settings"],
      "real ordered snapshots update independently without replacing sample read choices or real settings")
    demoStore.selectedProducts = ["gitlab"]
    demoStore.query = "샘플"
    demoStore.endDemo()
    expect(
      !demoStore.isDemo && demoStore.page == .work && demoStore.query.isEmpty
        && demoStore.selectedProducts.isEmpty && demoStore.accounts.map(\.id) == ["account"]
        && demoStore.notifications[0].isRead && demoStore.cards.isEmpty,
      "ending demo preserves the current page and restores current real data while clearing demo filters")
    demoStore.startDemo(sampleContent)
    demoStore.receive(frame: value("{\"event\":\"navigation\",\"value\":{\"targets\":[{\"id\":42,\"accountId\":\"account\"}]}}"))
    expect(
      !demoStore.isDemo && demoStore.focusedNotificationID == "account:42" && !demoStore.unreadOnly,
      "real notification navigation leaves demo and finds the target in live data")
    let item = store.notifications[0]
    await requests.setReadFailure()
    let first = Task { await store.markRead([item], read: true) }
    await Task.yield()
    let second = Task { await store.markRead([item], read: false) }
    await first.value
    await second.value
    let reads = await requests.calls.filter { $0.0 == "read" }
    expect(await requests.maximumReads == 1, "per-account reads serialize")
    expect(
      reads.count == 2 && reads.last?.1.first?["read"] == .bool(false),
      "latest read intent survives earlier failure")
    expect(
      !store.busy.contains("read") && store.error == "합성 읽음 실패",
      "failure is visible and busy recovers")
    let readsBeforeOpen = await requests.calls.filter { $0.0 == "read" }.count
    await requests.setOpenFailure(true)
    await store.open(item, background: true)
    expect(
      await requests.calls.filter { $0.0 == "read" }.count == readsBeforeOpen,
      "failed link open does not mark notification read")
    expect(store.error == "합성 링크 열기 실패", "failed link open surfaces recovery error")
    await requests.setOpenFailure(false)
    await store.open(item, background: true)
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
    let context = Task { await store.loadContext(card) }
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
    expect(store.contexts.isEmpty, "removed account cannot publish late context")
    for index in 0..<27 {
      let cachedCard = WorkCard(
        raw: .object([
          "id": .string("cached-\(index)"), "key": .string("TEST-\(index)"),
          "url": .string("https://example.test/browse/TEST-\(index)"),
        ]))
      await store.loadContext(cachedCard)
    }
    expect(
      store.contexts.count == 25 && store.contexts["cached-0"] == nil,
      "full comment bodies are bounded to 25 recent contexts")
    for index in 0..<27 {
      let failedCard = WorkCard(
        raw: .object([
          "id": .string("failed-\(index)"), "key": .string("FAIL-\(index)"),
          "url": .string("https://example.test/browse/FAIL-\(index)"),
        ]))
      await store.loadContext(failedCard)
    }
    expect(
      store.contextErrors.count == 25 && store.contexts.isEmpty,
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
    keyboardStore.collapsedProducts = ["jira"]
    keyboardStore.focusedNotificationID = "account:0"
    expect(
      !keyboardStore.handleInboxKey("enter", background: false)
        && !keyboardStore.handleInboxKey("e", background: false),
      "collapsed product members cannot open or mark read through a stale keyboard focus")
    expect(
      keyboardStore.handleInboxKey("down", background: false)
        && keyboardStore.focusedNotificationID == "account:outside-product",
      "keyboard navigation skips collapsed products and focuses a rendered row")
    keyboardStore.collapsedProducts = []
    keyboardStore.focusedNotificationID = "account:0"
    expect(
      !keyboardStore.handleInboxKey("enter", background: false)
        && !keyboardStore.handleInboxKey("e", background: false),
      "collapsed bundle members cannot open or mark read through a stale keyboard focus")
    expect(
      keyboardStore.handleInboxKey("j", background: false)
        && keyboardStore.focusedNotificationID == "account:2",
      "keyboard navigation skips collapsed bundle members")
    keyboardStore.expandedBundleIDs = [initialBundle.id]
    expect(
      keyboardStore.handleInboxKey("down", background: false)
        && keyboardStore.focusedNotificationID == initialBundle.id,
      "keyboard navigation visits the bundle header before its expanded members")
    expect(
      keyboardStore.handleInboxKey("down", background: false)
        && keyboardStore.focusedNotificationID == "account:1",
      "expanded bundle keyboard navigation follows the flat rendered row order")
    keyboardStore.focusedNotificationID = initialBundle.id
    let opensBeforeBundleToggle = await requests.calls.filter { $0.0 == "open" }.count
    expect(
      keyboardStore.handleInboxKey("enter", background: false)
        && !keyboardStore.expandedBundleIDs.contains(initialBundle.id),
      "Enter on a bundle header collapses it without opening a member")
    expect(
      keyboardStore.handleInboxKey("enter", background: false)
        && keyboardStore.expandedBundleIDs.contains(initialBundle.id),
      "Enter on a collapsed bundle expands it")
    expect(
      await requests.calls.filter { $0.0 == "open" }.count == opensBeforeBundleToggle,
      "bundle activation never requests an external URL")
    let bundleReadsBefore = await requests.calls.filter { $0.0 == "read" }.count
    expect(keyboardStore.handleInboxKey("e", background: false), "bundle header accepts the read shortcut")
    while await requests.calls.filter({ $0.0 == "read" }).count == bundleReadsBefore { await Task.yield() }
    while keyboardStore.busy.contains("read") { await Task.yield() }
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
    let commented = InboxNotification(
      raw: value(
        "{\"product\":\"confluence\",\"title\":\"댓글 mention\",\"url\":\"https://example.test/wiki/spaces/TEAM/pages/123#comment\"}"
      ))
    expect(commented.destination == commented.url, "explicit comment target preserved")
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
      hydratingStore.snapshot == removedAccountSnapshot,
      "late initial state cannot overwrite a newer changed event")
    for method in ["settings", "read", "account-add"] {
      let delayed = DelayedResponse(method)
      let delayedStore = AppStore(request: { await delayed.request($0, $1) }, openURL: { _, _ in })
      await delayedStore.start()
      let pending = Task {
        if method == "read" {
          await delayedStore.markRead(delayedStore.notifications, read: true)
        } else if method == "account-add" {
          try! await delayedStore.connectAccount(.object([:]))
        } else {
          _ = await delayedStore.perform(method, .object(["desktopNotifications": .bool(true)]))
        }
      }
      while !(await delayed.waiting) { await Task.yield() }
      delayedStore.receive(
        frame: .object(["event": .string("changed"), "value": removedAccountSnapshot]))
      await delayed.finish(fixture)
      await pending.value
      expect(
        delayedStore.snapshot == removedAccountSnapshot,
        "late \(method) response cannot roll back settings or resurrect a removed account")
    }
    let delayedWork = DelayedResponse("work")
    let workStore = AppStore(request: { await delayedWork.request($0, $1) }, openURL: { _, _ in })
    let refreshing = Task { await workStore.refreshWork() }
    while !(await delayedWork.waiting) { await Task.yield() }
    let currentWork = value("{\"loaded\":true,\"online\":true,\"accounts\":[]}")
    workStore.receive(frame: .object(["event": .string("work-changed"), "value": currentWork]))
    await delayedWork.finish(value("{\"accounts\":[{\"accountId\":\"removed\"}]}"))
    await refreshing.value
    expect(workStore.work == currentWork, "late work request cannot overwrite newer work events")
    let roundtrip = try! JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(fixture))
    expect(
      roundtrip == fixture && (try! JSONValue(any: fixture.foundationValue)) == fixture,
      "JSON boundary round trips")
    print("native store/model tests: \(checked) passed")
  }
}
