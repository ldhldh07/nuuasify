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
  private var replies: [CheckedContinuation<JSONValue, Error>] = []
  var calls: [(String, [JSONValue])] = []
  var count: Int { replies.count }
  func request(_ method: String, _ args: [JSONValue]) async throws -> JSONValue {
    calls.append((method, args))
    guard method == "workboard" else { return .null }
    return try await withCheckedThrowingContinuation { replies.append($0) }
  }
  func finish(_ index: Int, _ value: JSONValue) { replies[index].resume(returning: value) }
  func fail(_ index: Int) {
    replies[index].resume(throwing: NSError(domain: "fixture", code: 2,
      userInfo: [NSLocalizedDescriptionKey: "합성 업무 분류 실패"]))
  }
}

private actor WorkPageReplies {
  private(set) var workCount = 0
  private(set) var boardInputs: [JSONValue] = []
  private var boardSuffix = ""
  func changeBoardSource() { boardSuffix = "-updated" }
  func request(_ method: String, _ args: [JSONValue]) async -> JSONValue {
    if method == "state" { return projectionFixture }
    if method == "work" {
      workCount += 1
      return .object(["loaded": .bool(true), "accounts": .array([])])
    }
    guard method == "workboard" else { return .null }
    let input = args.first ?? .null
    boardInputs.append(input)
    return .object(["cards": .array([.object(["id": .string("result-" + input["query"].string + boardSuffix)])])])
  }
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
    let cachedSourceReplies = WorkPageReplies()
    let cachedSourceApp = AppStore(request: { await cachedSourceReplies.request($0, $1) }, openURL: { _, _ in })
    await cachedSourceApp.start()
    await cachedSourceApp.work.loadForDisplay()
    expect(cachedSourceApp.work.cards.map(\.id) == ["result-"], "source regression starts with a successful provider and board cache")
    await cachedSourceReplies.changeBoardSource()
    var changedSource = projectionFixture.object
    changedSource["notifications"] = .array([])
    cachedSourceApp.receive(frame: .object(["event": .string("changed"), "value": .object(changedSource)]))
    await cachedSourceApp.work.loadForDisplay()
    let cachedSourceWorkCount = await cachedSourceReplies.workCount
    expect(cachedSourceApp.work.cards.map(\.id) == ["result--updated"]
      && cachedSourceWorkCount == 1,
      "notification changes while the work page is hidden reproject on return without refetching fresh providers")

    let sharedBoardReplies = BoardReplies()
    let sharedBoardSession = NativeSession()
    _ = sharedBoardSession.applySnapshot(projectionFixture)
    let sharedBoardWork = WorkStore(session: sharedBoardSession, navigation: NativeNavigation(),
      operations: NativeOperations(request: { try await sharedBoardReplies.request($0, $1) }, openURL: { _, _ in }))
    let firstSharedBoard = Task { await sharedBoardWork.loadBoard() }
    while await sharedBoardReplies.count < 1 { await Task.yield() }
    var secondSharedBoardStarted = false
    let secondSharedBoard = Task {
      secondSharedBoardStarted = true
      await sharedBoardWork.loadBoard()
    }
    while !secondSharedBoardStarted { await Task.yield() }
    let sharedBoardCount = await sharedBoardReplies.count
    for index in 0..<sharedBoardCount { await sharedBoardReplies.finish(index, mentionBoard) }
    await firstSharedBoard.value
    await secondSharedBoard.value
    expect(sharedBoardCount == 1 && sharedBoardWork.board == mentionBoard,
      "concurrent identical board inputs share one request and publish one completed projection")
    let oldSourceBoard = Task { await sharedBoardWork.loadBoard() }
    while await sharedBoardReplies.count < 2 { await Task.yield() }
    sharedBoardWork.snapshotChanged(accountsChanged: false)
    let newSourceBoard = Task { await sharedBoardWork.loadBoard() }
    while await sharedBoardReplies.count < 3 { await Task.yield() }
    let updatedBoard: JSONValue = .object(["cards": .array([.object(["id": .string("updated-source")])])])
    await sharedBoardReplies.finish(2, updatedBoard)
    await newSourceBoard.value
    await sharedBoardReplies.finish(1, mentionBoard)
    await oldSourceBoard.value
    expect(sharedBoardWork.board == updatedBoard,
      "a changed notification source starts a distinct request and its older response cannot overwrite the latest board")
    let abandonedSelection = Task { await sharedBoardWork.loadBoard() }
    while await sharedBoardReplies.count < 4 { await Task.yield() }
    sharedBoardWork.selectMode("reviews")
    sharedBoardWork.selectMode("mine")
    for _ in 0..<20_000 {
      if await sharedBoardReplies.count >= 5 { break }
      await Task.yield()
    }
    expect(await sharedBoardReplies.count == 5,
      "returning to the same input after a cancelled tab intent starts a valid request instead of joining its invalidated predecessor")
    await sharedBoardReplies.finish(4, mentionBoard)
    while sharedBoardWork.board != mentionBoard { await Task.yield() }
    await sharedBoardReplies.finish(3, updatedBoard)
    await abandonedSelection.value
    expect(sharedBoardWork.board == mentionBoard, "a reselected input still rejects its abandoned same-key response")
    let transitionReplies = BoardReplies()
    let transitionSession = NativeSession()
    _ = transitionSession.applySnapshot(projectionFixture)
    let transitionNavigation = NativeNavigation()
    let transitionOperations = NativeOperations(request: { try await transitionReplies.request($0, $1) }, openURL: { _, _ in })
    let transitionWork = WorkStore(session: transitionSession, navigation: transitionNavigation, operations: transitionOperations)
    let mineBoard: JSONValue = .object(["mine": .number(1), "reviews": .number(1), "total": .number(2),
      "cards": .array([.object(["id": .string("mine-only")])])])
    let reviewBoard: JSONValue = .object(["mine": .number(1), "reviews": .number(1), "total": .number(2),
      "cards": .array([.object(["id": .string("review-only")])])])
    let initialMine = Task { await transitionWork.loadBoard() }
    while await transitionReplies.count < 1 { await Task.yield() }
    await transitionReplies.finish(0, mineBoard)
    await initialMine.value
    expect(transitionWork.cards.map(\.id) == ["mine-only"], "initial mine projection is rendered")
    transitionWork.toggleGroup("in-progress")
    transitionWork.selectMode("reviews")
    expect(transitionWork.mode == "mine" && transitionWork.cards.map(\.id) == ["mine-only"],
      "a tab request retains the displayed tab and its coherent cards until the new projection is ready")
    expect(!transitionWork.isBoardLoading && transitionWork.boardCounts["mine"] == .number(1),
      "switching a loaded tab never inserts a transient skeleton")
    while await transitionReplies.count < 2 { await Task.yield() }
    expect(transitionWork.mode == "mine" && transitionWork.cards.map(\.id) == ["mine-only"],
      "held review projection keeps mine cards in their original grouped layout")
    await transitionReplies.finish(1, reviewBoard)
    while transitionWork.board != reviewBoard { await Task.yield() }
    expect(transitionWork.mode == "reviews" && transitionWork.cards.map(\.id) == ["review-only"],
      "the ready review tab and its matching cards become visible together")
    transitionWork.selectMode("mine")
    expect(transitionWork.mode == "reviews" && transitionWork.cards.map(\.id) == ["review-only"]
      && !transitionWork.isBoardLoading, "returning to mine keeps the current review presentation until ready")
    while await transitionReplies.count < 3 { await Task.yield() }
    await transitionReplies.finish(2, mineBoard)
    while transitionWork.board != mineBoard { await Task.yield() }
    expect(transitionWork.cards.map(\.id) == ["mine-only"], "returning mine projection restores only its own cards")
    expect(transitionWork.expandedGroupIDs == ["in-progress"] && !transitionWork.isBoardLoading,
      "returning to mine retains disclosure intent without re-expanding other groups")
    transitionNavigation.query = "unmatched"
    expect(transitionWork.cards.isEmpty && transitionWork.isBoardLoading,
      "a changed query never reuses cards from the previous query")
    let failedSearch = Task { await transitionWork.loadBoard() }
    while await transitionReplies.count < 4 { await Task.yield() }
    transitionOperations.error = "관계없는 계정 오류"
    await transitionReplies.fail(3)
    await failedSearch.value
    expect(!transitionWork.isBoardLoading && transitionWork.cards.isEmpty
      && transitionWork.presentation.errors == ["합성 업무 분류 실패"]
      && transitionOperations.error == "관계없는 계정 오류",
      "projection failure stops loading and belongs to work without replacing other feedback")
    let retrySearch = Task { await transitionWork.loadBoard() }
    while await transitionReplies.count < 5 { await Task.yield() }
    expect(transitionWork.isBoardLoading && transitionWork.presentation.errors.isEmpty,
      "retry clears the selection-specific failure and returns to loading")
    await transitionReplies.finish(4, .object(["cards": .array([])]))
    await retrySearch.value
    expect(!transitionWork.isBoardLoading && transitionWork.cards.isEmpty,
      "an empty matching response ends loading as a real empty result")
    transitionNavigation.query = ""
    let restoredMine = Task { await transitionWork.loadBoard() }
    while await transitionReplies.count < 6 { await Task.yield() }
    await transitionReplies.finish(5, mineBoard)
    await restoredMine.value
    _ = transitionSession.applySnapshot(.object(["accounts": .array([.object(["id": .string("replacement")])]),
      "notifications": .array([])]))
    transitionWork.snapshotChanged(accountsChanged: true)
    expect(transitionWork.cards.isEmpty && transitionWork.boardCounts.isNull,
      "account replacement cannot display old-account cards or counters")
    let atomicReplies = BoardReplies()
    let atomicSession = NativeSession()
    _ = atomicSession.applySnapshot(projectionFixture)
    let atomicNavigation = NativeNavigation()
    let atomicWork = WorkStore(session: atomicSession, navigation: atomicNavigation,
      operations: NativeOperations(request: { try await atomicReplies.request($0, $1) }, openURL: { _, _ in }))
    let seedAtomic = Task { await atomicWork.loadBoard() }
    while await atomicReplies.count < 1 { await Task.yield() }
    await atomicReplies.finish(0, mineBoard)
    await seedAtomic.value
    atomicWork.selectMode("reviews")
    while await atomicReplies.count < 2 { await Task.yield() }
    atomicWork.selectMode("mine")
    expect(atomicWork.mode == "mine" && atomicWork.cards.map(\.id) == ["mine-only"] && !atomicWork.isBoardLoading,
      "clicking the displayed tab cancels an unready different tab without replacing its content")
    await atomicReplies.finish(1, reviewBoard)
    for _ in 0..<100 { await Task.yield() }
    expect(atomicWork.mode == "mine" && atomicWork.board == mineBoard,
      "a cancelled tab response cannot change the displayed selection")
    while await atomicReplies.count < 3 { await Task.yield() }
    let refreshedMine: JSONValue = .object(["cards": .array([])])
    await atomicReplies.finish(2, refreshedMine)
    while atomicWork.board != refreshedMine { await Task.yield() }
    expect(atomicWork.mode == "mine" && atomicWork.cards.isEmpty && !atomicWork.isBoardLoading,
      "cancelling into the current tab reprojects its latest local state instead of retaining stale read/work cards")
    atomicWork.selectMode("reviews")
    while await atomicReplies.count < 4 { await Task.yield() }
    atomicWork.selectMode("tickets")
    while await atomicReplies.count < 5 { await Task.yield() }
    let ticketsBoard: JSONValue = .object(["cards": .array([.object(["id": .string("ticket-only")])])])
    await atomicReplies.finish(4, ticketsBoard)
    while atomicWork.mode != "tickets" { await Task.yield() }
    await atomicReplies.finish(3, reviewBoard)
    for _ in 0..<100 { await Task.yield() }
    expect(atomicWork.mode == "tickets" && atomicWork.cards.map(\.id) == ["ticket-only"],
      "the latest tab intent wins even if an older projection completes later")
    atomicWork.selectMode("reviews")
    while await atomicReplies.count < 6 { await Task.yield() }
    await atomicReplies.fail(5)
    while atomicWork.presentation.errors.isEmpty { await Task.yield() }
    expect(atomicWork.mode == "tickets" && atomicWork.board == ticketsBoard && !atomicWork.isBoardLoading,
      "a failed switch preserves the current coherent tab and exposes an error without a loading flash")
    atomicWork.selectMode("reviews")
    while await atomicReplies.count < 7 { await Task.yield() }
    expect(atomicWork.mode == "tickets" && atomicWork.presentation.errors.isEmpty,
      "choosing a failed target again retries while keeping the displayed tab usable")
    await atomicReplies.finish(6, reviewBoard)
    while atomicWork.mode != "reviews" { await Task.yield() }
    expect(atomicWork.cards.map(\.id) == ["review-only"], "a retried switch commits its ready matching board")
    atomicWork.selectMode("mine")
    while await atomicReplies.count < 8 { await Task.yield() }
    atomicNavigation.query = "changed-query"
    let changedProjection = Task { await atomicWork.loadBoard() }
    while await atomicReplies.count < 9 { await Task.yield() }
    await atomicReplies.finish(7, mineBoard)
    for _ in 0..<100 { await Task.yield() }
    expect(atomicWork.mode == "reviews" && atomicWork.cards.isEmpty && atomicWork.isBoardLoading,
      "a query change invalidates both the pending target and cards from the previous query")
    let changedMine: JSONValue = .object(["cards": .array([.object(["id": .string("changed-mine")])])])
    await atomicReplies.finish(8, changedMine)
    await changedProjection.value
    expect(atomicWork.mode == "mine" && atomicWork.cards.map(\.id) == ["changed-mine"],
      "the new query commits only the latest pending tab projection")
    atomicWork.selectMode("reviews")
    while await atomicReplies.count < 10 { await Task.yield() }
    _ = atomicSession.applySnapshot(.object(["accounts": .array([.object(["id": .string("next-account")])]),
      "notifications": .array([])]))
    atomicWork.snapshotChanged(accountsChanged: true)
    await atomicReplies.finish(9, reviewBoard)
    for _ in 0..<100 { await Task.yield() }
    expect(atomicWork.mode == "mine" && atomicWork.cards.isEmpty && atomicWork.boardCounts.isNull,
      "account replacement cancels a pending tab and cannot reveal its old-account result")
    atomicNavigation.query = ""
    atomicSession.demo = NativeDemoContent(snapshot: .object([:]), boards: ["reviews": reviewBoard])
    let beforeDemoSelection = await atomicReplies.calls.count
    atomicWork.selectMode("reviews")
    expect(atomicWork.mode == "reviews" && atomicWork.cards.map(\.id) == ["review-only"],
      "an already-ready demo projection switches synchronously without a bridge request")
    expect(await atomicReplies.calls.count == beforeDemoSelection, "demo tab selection never calls providers or the runtime")
    let demoBoards = NativeDemoContent(snapshot: .object([:]), boards: ["mine": mineBoard, "reviews": reviewBoard])
    let crossoverReplies = BoardReplies()
    let crossoverSession = NativeSession()
    _ = crossoverSession.applySnapshot(projectionFixture)
    let crossoverWork = WorkStore(session: crossoverSession, navigation: NativeNavigation(),
      operations: NativeOperations(request: { try await crossoverReplies.request($0, $1) }, openURL: { _, _ in }))
    let seedCrossover = Task { await crossoverWork.loadBoard() }
    while await crossoverReplies.count < 1 { await Task.yield() }
    await crossoverReplies.finish(0, mineBoard)
    await seedCrossover.value
    crossoverWork.selectMode("reviews")
    while await crossoverReplies.count < 2 { await Task.yield() }
    crossoverSession.demo = demoBoards
    crossoverWork.selectMode("reviews")
    expect(crossoverWork.mode == "reviews" && crossoverWork.cards.map(\.id) == ["review-only"],
      "demo selection compares the displayed tab instead of a pending live intent for that target")
    await crossoverReplies.finish(1, reviewBoard)
    for _ in 0..<100 { await Task.yield() }
    let crossoverCount = await crossoverReplies.count
    expect(crossoverWork.board == mineBoard && crossoverCount == 2,
      "demo selection invalidates the pending live projection without issuing another request")
    for fails in [false, true] {
      let demoReplies = BoardReplies()
      let demoSession = NativeSession()
      _ = demoSession.applySnapshot(projectionFixture)
      let demoWork = WorkStore(session: demoSession, navigation: NativeNavigation(),
        operations: NativeOperations(request: { try await demoReplies.request($0, $1) }, openURL: { _, _ in }))
      let seedDemo = Task { await demoWork.loadBoard() }
      while await demoReplies.count < 1 { await Task.yield() }
      await demoReplies.finish(0, mineBoard)
      await seedDemo.value
      demoWork.selectMode("reviews")
      while await demoReplies.count < 2 { await Task.yield() }
      demoSession.demo = demoBoards
      if fails { await demoReplies.fail(1) } else { await demoReplies.finish(1, reviewBoard) }
      for _ in 0..<100 { await Task.yield() }
      expect(demoWork.mode == "mine" && demoWork.board == mineBoard && demoWork.presentation.errors.isEmpty,
        "a live success or failure arriving during demo cannot change its displayed tab, board or error")
      demoSession.demo = nil
      demoWork.selectMode("reviews")
      for _ in 0..<20_000 {
        if await demoReplies.count == 3 { break }
        await Task.yield()
      }
      expect(await demoReplies.count == 3,
        "leaving demo after a discarded live reply permits selecting that target again")
      await demoReplies.finish(2, reviewBoard)
      while demoWork.mode != "reviews" { await Task.yield() }
      expect(demoWork.cards.map(\.id) == ["review-only"], "the fresh post-demo target commits its matching live board")
    }
    let failedInitialReplies = BoardReplies()
    let failedInitialSession = NativeSession()
    _ = failedInitialSession.applySnapshot(projectionFixture)
    let failedInitialWork = WorkStore(session: failedInitialSession, navigation: NativeNavigation(),
      operations: NativeOperations(request: { try await failedInitialReplies.request($0, $1) }, openURL: { _, _ in }))
    failedInitialWork.selectMode("reviews")
    while await failedInitialReplies.count < 1 { await Task.yield() }
    await failedInitialReplies.fail(0)
    while failedInitialWork.presentation.errors.isEmpty { await Task.yield() }
    expect(failedInitialWork.mode == "mine" && !failedInitialWork.isBoardLoading && failedInitialWork.cards.isEmpty,
      "a failed first target stops initial loading even when no displayed board exists")
    let replies = BoardReplies()
    var links: [(String, Bool)] = []
    let session = NativeSession()
    let navigation = NativeNavigation()
    let operations = NativeOperations(request: { try await replies.request($0, $1) }, openURL: { links.append(($0, $1)) })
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
    expect(work.mode == "mine", "the displayed mode changes only with its ready projection")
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
    let pageReplies = WorkPageReplies()
    let pageApp = AppStore(request: { await pageReplies.request($0, $1) }, openURL: { _, _ in })
    await pageApp.start()
    pageApp.selectPage(.work)
    for _ in 0..<20_000 {
      if !pageApp.work.isBoardLoading && pageApp.work.cards.map(\.id) == ["result-"] { break }
      await Task.yield()
    }
    expect(pageApp.work.cards.map(\.id) == ["result-"], "initial work-page entry projects the cached provider work")
    pageApp.selectPage(.inbox)
    let boardsBeforeSharedSearch = await pageReplies.boardInputs.count
    pageApp.query = "shared-search"
    expect(await pageReplies.boardInputs.count == boardsBeforeSharedSearch && pageApp.work.isBoardLoading,
      "shared search on inbox changes the selected projection without sending hidden-page work requests")
    pageApp.selectPage(.work)
    for _ in 0..<20_000 {
      if !pageApp.work.isBoardLoading && pageApp.work.cards.map(\.id) == ["result-shared-search"] { break }
      await Task.yield()
    }
    expect(!pageApp.work.isBoardLoading && pageApp.work.cards.map(\.id) == ["result-shared-search"],
      "returning within work freshness reprojects the shared query instead of leaving a permanent skeleton")
    expect(await pageReplies.workCount == 1,
      "reprojecting a shared search reuses the provider work cache without an additional work fetch")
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
    expect(!prefetchWork.isBoardLoading, "failed work loading does not leave a projection skeleton spinning")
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
