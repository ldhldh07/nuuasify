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
@main struct StoreTests {
  @MainActor static func main() async {
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message)
      checked += 1
    }
    let requests = Requests()
    let store = AppStore(request: { try await requests.request($0, $1) }, openURL: { _, _ in })
    await store.start()
    expect(store.loaded && store.accounts.count == 1, "state hydrates named models")
    expect(store.notifications[0].serviceID == .number(42), "numeric provider IDs preserved")
    store.query = "본문 주체"
    expect(store.visibleNotifications.count == 1, "search includes description")
    store.query = "없는 검색"
    expect(store.visibleNotifications.isEmpty, "search excludes unrelated items")
    store.query = ""
    store.product = "gitlab"
    expect(store.visibleNotifications.isEmpty, "product filter")
    store.product = "all"
    store.accountFilter = "other"
    expect(store.visibleNotifications.isEmpty, "account filter")
    store.accountFilter = "all"
    store.product = "gitlab"
    store.accountFilter = "other"
    let readsBeforeNavigation = await requests.calls.filter { $0.0 == "read" }.count
    store.receive(
      frame: value(
        "{\"event\":\"navigation\",\"value\":{\"targets\":[{\"id\":42,\"accountId\":\"account\"}]}}"
      ))
    await Task.yield()
    expect(
      !store.unreadOnly && store.focusedNotificationID == "account:42"
        && store.visibleNotifications.count == 1,
      "notification tap reveals and focuses original row through filters")
    expect(
      await requests.calls.filter { $0.0 == "read" }.count == readsBeforeNavigation,
      "notification tap never marks original notification read")
    store.product = "gitlab"
    store.accountFilter = "other"
    store.navigateToUnreadInbox()
    expect(
      store.product == "all" && store.accountFilter == "all" && store.unreadOnly,
      "generic unread navigation resets filters")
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
        && keyboardStore.focusedNotificationID == "account:1",
      "expanded bundle keyboard navigation follows the flat rendered row order")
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
