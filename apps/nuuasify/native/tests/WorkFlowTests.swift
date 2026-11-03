import Foundation

private let projectionFixture: JSONValue = .object([
  "accounts": .array([.object(["id": .string("a"), "provider": .string("atlassian")])]),
  "notifications": .array([.object(["id": .number(42), "accountId": .string("a"),
    "product": .string("jira"), "eventType": .string("mentioned"), "read": .bool(false)])]),
  "settings": .object([:]),
])
private let mentionBoard: JSONValue = .object([
  "cards": .array([.object(["id": .string("mention"), "key": .string("TEST-1")])]),
])

private actor ProjectionReplies {
  private var reads: [CheckedContinuation<JSONValue, Error>] = []
  private var boards: [CheckedContinuation<JSONValue, Never>] = []
  private var holdsNextBoard = false
  private var authoritativeRead = false
  var boardInputs: [JSONValue] = []
  var waitingRead: Bool { !reads.isEmpty }
  var waitingBoard: Bool { !boards.isEmpty }
  func holdNextBoard() { holdsNextBoard = true }
  func acknowledgeRead() { authoritativeRead = true }
  func request(_ method: String, _ args: [JSONValue]) async throws -> JSONValue {
    if method == "state" { return projectionFixture }
    if method == "read" {
      return try await withCheckedThrowingContinuation { reads.append($0) }
    }
    guard method == "workboard" else { return .null }
    let input = args.first ?? .null
    boardInputs.append(input)
    if holdsNextBoard {
      holdsNextBoard = false
      return await withCheckedContinuation { boards.append($0) }
    }
    // Synthetic policy responses; Rust runtime tests own mention classification.
    let read = input["readOverrides"].array.first?["read"].bool ?? authoritativeRead
    return read
      ? .object(["cards": .array([])]) : mentionBoard
  }
  func finishRead() { reads.removeFirst().resume(returning: projectionFixture) }
  func failRead() {
    reads.removeFirst().resume(throwing: NSError(domain: "synthetic", code: 1,
      userInfo: [NSLocalizedDescriptionKey: "합성 읽음 실패"]))
  }
  func finishBoard(_ value: JSONValue) { boards.removeFirst().resume(returning: value) }
}

private actor BoardReplies {
  private var replies: [CheckedContinuation<JSONValue, Never>] = []
  var calls: [(String, [JSONValue])] = []
  var count: Int { replies.count }
  func request(_ method: String, _ args: [JSONValue]) async -> JSONValue {
    calls.append((method, args))
    guard method == "workboard" else { return .null }
    return await withCheckedContinuation { replies.append($0) }
  }
  func finish(_ index: Int, _ value: JSONValue) { replies[index].resume(returning: value) }
}

private actor WorkPrefetchReplies {
  private var pending: [CheckedContinuation<JSONValue, Error>] = []
  private(set) var workInputs: [JSONValue] = []
  private(set) var contextInputs: [JSONValue] = []
  var waiting: Bool { !pending.isEmpty }
  func request(_ method: String, _ args: [JSONValue]) async throws -> JSONValue {
    if method == "work" {
      workInputs.append(args.first ?? .null)
      return try await withCheckedThrowingContinuation { pending.append($0) }
    }
    if method == "full-context" {
      contextInputs.append(args.first ?? .null)
      return .object(["timeline": .object(["items": .array([])])])
    }
    return .object(["cards": .array([])])
  }
  func succeed() { pending.removeFirst().resume(returning: .object(["accounts": .array([])])) }
  func fail() {
    pending.removeFirst().resume(throwing: NSError(domain: "fixture", code: 1,
      userInfo: [NSLocalizedDescriptionKey: "합성 업무 실패"]))
  }
}

private actor ContextRefreshReplies {
  private let cards: [JSONValue]
  private var holdsContexts = false
  private var pending: [(JSONValue, CheckedContinuation<JSONValue, Never>)] = []
  private(set) var inputs: [JSONValue] = []
  private(set) var peakPending = 0
  init(cards: [JSONValue]) { self.cards = cards }
  func holdRefreshes() { holdsContexts = true; inputs = [] }
  func request(_ method: String, _ args: [JSONValue]) async -> JSONValue {
    if method == "workboard" { return .object(["cards": .array(cards)]) }
    guard method == "full-context" else { return .object(["accounts": .array([])]) }
    guard holdsContexts else { return .object(["source": .string("cached")]) }
    let input = args.first ?? .null
    inputs.append(input)
    return await withCheckedContinuation {
      pending.append((input, $0))
      peakPending = max(peakPending, pending.count)
    }
  }
  func finishFirst() -> String {
    let (input, reply) = pending.removeFirst()
    reply.resume(returning: .object(["source": .string("refreshed")]))
    return input["key"].string
  }
  func finishAll() {
    let replies = pending
    pending = []
    for (_, reply) in replies { reply.resume(returning: .object(["source": .string("stale")])) }
  }
}

@main struct WorkFlowTests {
  @MainActor static func main() async {
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message); checked += 1
    }
    let replies = BoardReplies()
    var links: [(String, Bool)] = []
    let session = NativeSession()
    let navigation = NativeNavigation()
    let operations = NativeOperations(request: { await replies.request($0, $1) }, openURL: { links.append(($0, $1)) })
    let work = WorkStore(session: session, navigation: navigation, operations: operations)
    let disclosureCard = WorkCard(raw: .object(["id": .string("disclosure")]))
    work.setContextExpanded(disclosureCard, expanded: true)
    work.toggleReferences(disclosureCard.id)
    work.toggleChildren(disclosureCard.id)
    work.stopObservingContext(disclosureCard.id)
    expect(work.isActivityExpanded(disclosureCard.id) && work.isReferencesExpanded(disclosureCard.id)
      && work.isChildrenExpanded(disclosureCard.id), "unmounting a card stops observation without losing its disclosure intent")
    work.selectMode("mine")
    expect(await replies.calls.isEmpty, "selecting the active work mode is a no-op")
    navigation.query = "first"
    let oldBoard = Task { await work.loadBoard() }
    while await replies.count < 1 { await Task.yield() }
    navigation.query = "latest"
    work.selectMode("reviews")
    expect(work.mode == "reviews", "mode intent updates synchronously before asynchronous loading")
    while await replies.count < 2 { await Task.yield() }
    let latest: JSONValue = .object(["cards": .array([.object(["id": .string("latest")])])])
    await replies.finish(1, latest)
    while work.board != latest { await Task.yield() }
    await replies.finish(0, .object(["cards": .array([])]))
    await oldBoard.value
    expect(work.board == latest && work.mode == "reviews", "older query response cannot replace the latest mode and board")
    expect(work.isActivityExpanded(disclosureCard.id) && work.isReferencesExpanded(disclosureCard.id)
      && work.isChildrenExpanded(disclosureCard.id), "mode and board replacement preserve all three card disclosures")
    let calls = await replies.calls
    expect(calls[0].1.first?["query"] == .string("first")
      && calls[1].1.first?["query"] == .string("latest")
      && calls[1].1.first?["mode"] == .string("reviews"), "each request captures its shared search and view selection")
    let beforeAccountChange = Task { await work.loadBoard() }
    while await replies.count < 3 { await Task.yield() }
    work.snapshotChanged(accountsChanged: true)
    expect(!work.isActivityExpanded(disclosureCard.id) && !work.isReferencesExpanded(disclosureCard.id)
      && !work.isChildrenExpanded(disclosureCard.id), "account replacement clears disclosure choices for the old profile")
    await replies.finish(2, .null)
    await beforeAccountChange.value
    expect(work.board == latest, "snapshot/account revision invalidates an in-flight board response")
    work.openLink("https://example.test/live", background: true)
    expect(links.count == 1 && links[0].1, "work opening preserves Command background intent")
    session.demo = NativeDemoContent(snapshot: .object([:]), boards: [:])
    work.openLink("https://example.test/sample", background: false)
    expect(links.count == 1 && operations.message.hasPrefix("샘플 링크"), "demo work links never cross the OS opening boundary")
    let countBeforeDemo = await replies.calls.count
    await work.refreshWork()
    await work.loadBoard()
    await work.loadContext(WorkCard(raw: .object(["id": .string("sample"), "key": .string("DEMO-1")])))
    expect(await replies.calls.count == countBeforeDemo, "demo work operations never invoke provider commands")
    let app = AppStore(request: { _, _ in .null }, openURL: { _, _ in })
    app.query = "shared search"
    app.selectPage(.work)
    app.selectPage(.inbox)
    expect(app.query == "shared search", "cross-page navigation keeps one shared query source")
    let projectionReplies = ProjectionReplies()
    let projectionApp = AppStore(request: { try await projectionReplies.request($0, $1) }, openURL: { _, _ in })
    await projectionApp.start()
    await projectionApp.work.loadBoard()
    expect(projectionApp.work.cards.count == 1, "synthetic unread mention starts in the cached work board")
    await projectionReplies.holdNextBoard()
    let staleBoard = Task { await projectionApp.work.loadBoard() }
    while !(await projectionReplies.waitingBoard) { await Task.yield() }
    let mark = Task { await projectionApp.inbox.markRead(projectionApp.inbox.notifications, read: true) }
    while !(await projectionReplies.waitingRead) || projectionApp.work.cards.count != 0 { await Task.yield() }
    expect(projectionApp.inbox.unreadCount == 0 && projectionApp.session.snapshot == projectionFixture,
      "inbox and cached work projection update before a read finishes without changing authoritative state")
    let pendingInput = await projectionReplies.boardInputs.last
    expect(pendingInput?["readOverrides"] == .array([.object([
      "accountId": .string("a"), "id": .number(42), "read": .bool(true),
    ])]), "workboard receives the same account-scoped pending intent and preserves the provider ID type")
    await projectionReplies.finishBoard(mentionBoard)
    await staleBoard.value
    expect(projectionApp.work.cards.isEmpty, "a board response started before the read intent cannot restore a stale mention")
    projectionApp.receive(frame: .object(["event": .string("changed"), "value": projectionFixture]))
    expect(projectionApp.inbox.unreadCount == 0 && projectionApp.work.cards.isEmpty,
      "a stale poll snapshot cannot flash either projected inbox or cached work back to unread")
    await projectionReplies.failRead()
    await mark.value
    while projectionApp.work.cards.count != 1 { await Task.yield() }
    expect(projectionApp.inbox.unreadCount == 1 && projectionApp.operations.error == "합성 읽음 실패",
      "failed reads restore both the unread inbox and the cached work mention")
    let success = Task { await projectionApp.inbox.markRead(projectionApp.inbox.notifications, read: true) }
    while !(await projectionReplies.waitingRead) || !projectionApp.work.cards.isEmpty { await Task.yield() }
    await projectionReplies.finishRead()
    await success.value
    expect(projectionApp.work.cards.isEmpty && projectionApp.session.workboardReadOverrides.count == 1,
      "successful requests retain the shared projection until an ordered snapshot acknowledges it")
    var acknowledged = projectionFixture.object
    var item = projectionFixture["notifications"].array[0].object
    item["read"] = .bool(true)
    acknowledged["notifications"] = .array([.object(item)])
    await projectionReplies.acknowledgeRead()
    let boardsBeforeAcknowledgement = await projectionReplies.boardInputs.count
    projectionApp.receive(frame: .object(["event": .string("changed"), "value": .object(acknowledged)]))
    while await projectionReplies.boardInputs.count <= boardsBeforeAcknowledgement { await Task.yield() }
    expect(projectionApp.session.workboardReadOverrides.isEmpty,
      "ordered acknowledgement retires the work and inbox overlay together")
    expect(projectionApp.work.cards.isEmpty, "retiring an acknowledged intent keeps the authoritative read out of unread-mention work")
    projectionApp.receive(frame: .object(["event": .string("changed"), "value": .object([
      "accounts": .array([]), "notifications": .array([]), "settings": .object([:]),
    ])]))
    expect(projectionApp.session.workboardReadOverrides.isEmpty && projectionApp.inbox.notifications.isEmpty,
      "account replacement clears shared read intents")
    let prefetchReplies = WorkPrefetchReplies()
    let prefetchSession = NativeSession()
    _ = prefetchSession.applySnapshot(projectionFixture)
    let prefetchOperations = NativeOperations(request: { try await prefetchReplies.request($0, $1) }, openURL: { _, _ in })
    var clock = Date(timeIntervalSince1970: 1_000)
    let prefetchWork = WorkStore(session: prefetchSession, navigation: NativeNavigation(), operations: prefetchOperations, now: { clock })
    prefetchOperations.error = "계정 작업 오류"
    expect(prefetchWork.presentation.errors.isEmpty,
      "unrelated account feedback must not turn a successful work view into a work failure")
    prefetchWork.prefetchWork()
    while !(await prefetchReplies.waiting) { await Task.yield() }
    await prefetchWork.refreshWork()
    expect(await prefetchReplies.workInputs == [.bool(false)],
      "hover/focus prefetch uses ordinary Rust freshness and coalesces a concurrent work request")
    await prefetchReplies.succeed()
    while prefetchOperations.busy.contains("work") { await Task.yield() }
    prefetchWork.prefetchWork()
    await prefetchWork.loadForDisplay()
    clock.addTimeInterval(119.999)
    await prefetchWork.loadForDisplay()
    expect(await prefetchReplies.workInputs == [.bool(false)],
      "hover, tab selection and return reuse the successful two-minute cache without bridge requests")
    clock.addTimeInterval(0.001)
    let expiredWork = Task { await prefetchWork.loadForDisplay() }
    while !(await prefetchReplies.waiting) { await Task.yield() }
    expect(await prefetchReplies.workInputs == [.bool(false), .bool(false)],
      "ordinary work re-entry refreshes at the exact two-minute boundary")
    await prefetchReplies.succeed()
    await expiredWork.value
    let failedWork = Task { await prefetchWork.refreshWork() }
    while !(await prefetchReplies.waiting) { await Task.yield() }
    await prefetchReplies.fail()
    await failedWork.value
    expect(prefetchWork.workError == "합성 업무 실패" && prefetchWork.presentation.emptyTitle == "업무를 확인하지 못했어요"
      && prefetchOperations.error == "계정 작업 오류", "work request failure belongs to its view without replacing unrelated feedback")
    let recoveredWork = Task { await prefetchWork.refreshWork() }
    while !(await prefetchReplies.waiting) { await Task.yield() }
    await prefetchReplies.succeed()
    await recoveredWork.value
    expect(prefetchWork.workError.isEmpty, "successful retry clears only work feedback")
    let prefetchedCard = WorkCard(raw: .object(["id": .string("prefetch"), "key": .string("TEST-1"),
      "url": .string("https://example.test/browse/TEST-1"), "issue": .object(["accountId": .string("a")])]))
    prefetchWork.prefetchContext(prefetchedCard)
    while prefetchWork.context(for: prefetchedCard).isNull { await Task.yield() }
    let contextInput = await prefetchReplies.contextInputs.first
    expect(contextInput?["refresh"] == .bool(false) && contextInput?["accountId"] == .string("a"),
      "activity hover/focus prefetch preserves account routing and ordinary cache freshness")
    await prefetchWork.loadBoard()
    expect(!prefetchWork.context(for: prefetchedCard).isNull,
      "filtering or changing mode must retain recent detail cache for returning cards")
    await prefetchWork.loadContext(prefetchedCard)
    expect(await prefetchReplies.contextInputs.count == 1,
      "hover, expansion and re-entry reuse detail cache without crossing the bridge")
    clock.addTimeInterval(120)
    await prefetchWork.loadContext(prefetchedCard)
    expect(await prefetchReplies.contextInputs.count == 2, "detail freshness expires after two minutes")
    prefetchWork.snapshotChanged(accountsChanged: true)
    let replacement = Task { await prefetchWork.loadForDisplay() }
    while !(await prefetchReplies.waiting) { await Task.yield() }
    await prefetchReplies.succeed()
    await replacement.value
    expect(await prefetchReplies.workInputs.last == .bool(false), "account replacement clears ordinary work freshness")
    let refreshCards = (1...6).map { index in
      JSONValue.object(["id": .string("activity-\(index)"), "key": .string("TEST-\(index)"),
        "url": .string("https://example.test/browse/TEST-\(index)"),
        "issue": .object(["accountId": .string("a")])])
    }
    let contextReplies = ContextRefreshReplies(cards: refreshCards)
    let contextSession = NativeSession()
    _ = contextSession.applySnapshot(projectionFixture)
    let contextOperations = NativeOperations(request: { await contextReplies.request($0, $1) }, openURL: { _, _ in })
    let contextWork = WorkStore(session: contextSession, navigation: NativeNavigation(), operations: contextOperations)
    await contextWork.loadBoard()
    for card in contextWork.cards { contextWork.setContextExpanded(card, expanded: true) }
    while contextWork.contexts.count < 6 || !contextOperations.busy.isEmpty { await Task.yield() }
    await contextReplies.holdRefreshes()
    var refreshReturned = false
    let contextRefresh = Task { await contextWork.refreshWork(); refreshReturned = true }
    for _ in 0..<20_000 {
      if await contextReplies.inputs.count >= 4 && refreshReturned { break }
      await Task.yield()
    }
    expect(await contextReplies.inputs.count >= 2,
      "manual refresh starts independent expanded activity requests concurrently")
    expect(refreshReturned && !contextOperations.busy.contains("work"),
      "work refresh finishes after its board while held activities own only their context busy state")
    let initialPeak = await contextReplies.peakPending
    expect(await contextReplies.inputs.count == 4 && initialPeak == 4,
      "expanded activities reserve at most four provider slots and queue the fifth")
    for _ in 0..<20_000 {
      if contextWork.cards.allSatisfy({ contextWork.isLoadingContext($0) }) { break }
      await Task.yield()
    }
    expect(contextWork.cards.allSatisfy { contextWork.isLoadingContext($0) },
      "each active or queued activity exposes its own busy state")
    let hoveredCard = WorkCard(raw: .object(["id": .string("hovered"), "key": .string("TEST-7")]))
    let hoverContext = Task { await contextWork.loadContext(hoveredCard) }
    while !contextWork.isLoadingContext(hoveredCard) { await Task.yield() }
    expect(await contextReplies.inputs.count == 4,
      "ordinary hover requests share the four-slot limit with manual activity refreshes")
    let completedKey = await contextReplies.finishFirst()
    for _ in 0..<20_000 {
      if await contextReplies.inputs.count >= 5 { break }
      await Task.yield()
    }
    let continuedPeak = await contextReplies.peakPending
    expect(await contextReplies.inputs.count == 5 && continuedPeak == 4,
      "finishing one activity immediately starts exactly one queued activity")
    let completedCard = contextWork.cards.first { $0.key == completedKey }!
    expect(contextWork.context(for: completedCard)["source"].string == "refreshed",
      "independent activity completion publishes without waiting for the other held contexts")
    let changedAccounts = contextSession.applySnapshot(.object([
      "accounts": .array([.object(["id": .string("b")])]), "notifications": .array([]),
    ]))
    expect(changedAccounts == true, "account replacement fixture crosses the real session generation boundary")
    contextWork.snapshotChanged(accountsChanged: true)
    await contextReplies.finishAll()
    for _ in 0..<20_000 {
      if contextOperations.busy.isEmpty { break }
      await Task.yield()
    }
    await contextRefresh.value
    await hoverContext.value
    expect(await contextReplies.inputs.count == 5,
      "account replacement prevents queued old-card activity requests from starting")
    expect(contextWork.contexts.isEmpty && contextWork.contextErrors.isEmpty && contextOperations.busy.isEmpty,
      "account replacement rejects in-flight old activity results and retires their busy state")
    let newAccountCard = WorkCard(raw: .object(["id": .string("new-account"), "key": .string("TEST-8"),
      "issue": .object(["accountId": .string("b")])]))
    let newAccountContext = Task { await contextWork.loadContext(newAccountCard) }
    for _ in 0..<20_000 {
      if await contextReplies.inputs.count >= 6 { break }
      await Task.yield()
    }
    expect(await contextReplies.inputs.last?["accountId"] == .string("b"),
      "retiring stale activities leaves a usable provider slot for the replacement account")
    _ = await contextReplies.finishFirst()
    await newAccountContext.value
    expect(contextWork.context(for: newAccountCard)["source"].string == "refreshed"
      && contextOperations.busy.isEmpty, "replacement account activity publishes and releases its own busy state")
    print("native work flow tests: \(checked) passed")
  }
}
