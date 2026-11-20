import Combine
import Foundation
import SwiftUI

@MainActor final class WorkStore: ObservableObject {
  private struct BoardSelection: Equatable {
    let mode: String
    let query: String
    let accountGeneration: Int
  }
  private struct BoardFailure {
    let selection: BoardSelection
    let message: String
  }
  private struct BoardInput: Equatable {
    let selection: BoardSelection
    let sourceRevision: Int
    let readOverrides: [JSONValue]
  }
  private struct BoardPresentation {
    let mode: String
    let board: JSONValue
    let selection: BoardSelection?
    let failure: BoardFailure?
  }
  private let session: NativeSession
  private let navigation: NativeNavigation
  private let operations: NativeOperations
  private let now: () -> Date
  private var loadedAt: Date?
  private var requestedWork = false
  private var contextLoadedAt: [String: Date] = [:]
  private var contextFailedAt: [String: Date] = [:]
  @Published private(set) var snapshot: JSONValue = .null
  @Published private var boardPresentation = BoardPresentation(
    mode: "mine", board: .null, selection: nil, failure: nil)
  @Published private(set) var workError = ""
  @Published private(set) var expandedGroupIDs: Set<String> = []
  @Published private(set) var expandedActivityIDs: Set<String> = []
  @Published private(set) var expandedReferenceIDs: Set<String> = []
  @Published private(set) var expandedChildrenIDs: Set<String> = []
  @Published private(set) var contexts: [String: JSONValue] = [:]
  @Published private(set) var contextErrors: [String: String] = [:]
  private var expandedContextIDs: Set<String> = []
  private var contextRecency: [String] = []
  private var activeContextRequests = 0
  private var contextWaiters: [CheckedContinuation<Void, Never>] = []
  private var workRevision = 0
  private var boardGeneration = 0
  private var boardSourceRevision = 0
  private var projectedSourceRevision: Int?
  private var inFlightBoard: (input: BoardInput, generation: Int, task: Task<Void, Never>)?
  private var requestedMode = "mine"
  private var readObservation: AnyCancellable?

  init(session: NativeSession, navigation: NativeNavigation, operations: NativeOperations,
    now: @escaping () -> Date = Date.init) {
    self.session = session
    self.navigation = navigation
    self.operations = operations
    self.now = now
    readObservation = session.$readOverrides.dropFirst().sink { [weak self] _ in
      guard let self, !self.isDemo else { return }
      self.boardGeneration += 1
      self.boardSourceRevision += 1
      // The shared projection is published before assignment. Rebuild afterward
      // through the existing Rust policy, without fetching providers again.
      if !self.board.isNull || self.navigation.page == .work {
        Task { @MainActor [weak self] in await self?.loadBoard() }
      }
    }
  }
  private var isDemo: Bool { session.isDemo }
  private var query: String { navigation.query }
  var board: JSONValue { boardPresentation.board }
  var mode: String { boardPresentation.mode }
  var displayedWork: JSONValue { session.demo?.snapshot["work"] ?? snapshot }
  private var selection: BoardSelection {
    BoardSelection(mode: mode, query: query, accountGeneration: session.accountGeneration)
  }
  private var requestedSelection: BoardSelection {
    BoardSelection(mode: requestedMode, query: query, accountGeneration: session.accountGeneration)
  }
  private var boardFailure: BoardFailure? {
    guard let failure = boardPresentation.failure,
      failure.selection.query == query,
      failure.selection.accountGeneration == session.accountGeneration else { return nil }
    return failure
  }
  var displayedBoard: JSONValue {
    session.demo?.board(mode: mode, query: query)
      ?? (boardPresentation.selection == selection ? board : .null)
  }
  var boardCounts: JSONValue {
    session.demo?.board(mode: mode, query: query)
      ?? (boardPresentation.selection?.accountGeneration == session.accountGeneration ? board : .null)
  }
  var isBoardLoading: Bool {
    !isDemo && workError.isEmpty && !session.connectedAccounts.isEmpty
      && boardPresentation.selection != selection && boardFailure == nil
  }
  var cards: [WorkCard] { displayedBoard["cards"].array.map(WorkCard.init) }
  func context(for card: WorkCard) -> JSONValue { isDemo ? .null : contexts[card.id] ?? .null }
  func contextError(for card: WorkCard) -> String? { isDemo ? nil : contextErrors[card.id] }
  func isLoadingContext(_ card: WorkCard) -> Bool { !isDemo && operations.busy.contains("context-" + card.id) }
  var nodes: [WorkPresentationNode] { workPresentationNodes(cards, mode: mode, query: query) }
  var presentation: WorkListPresentation {
    WorkListPresentation(work: displayedWork, mode: mode, query: query, isDemo: isDemo,
      online: session.online,
      error: [workError, boardFailure?.message ?? ""]
        .filter { !$0.isEmpty }.joined(separator: "\n"),
      refreshing: operations.busy.contains("work"))
  }
  func selectMode(_ next: String) {
    if isDemo {
      requestedMode = next
      boardGeneration += 1
      if next != mode || boardPresentation.failure != nil {
        boardPresentation = BoardPresentation(
          mode: next, board: board, selection: boardPresentation.selection, failure: nil)
      }
      return
    }
    guard next != requestedMode else { return }
    requestedMode = next
    boardGeneration += 1
    let generation = boardGeneration
    Task { [weak self] in
      guard let self, generation == self.boardGeneration else { return }
      await self.loadBoard()
    }
  }
  func toggleGroup(_ id: String) {
    if !expandedGroupIDs.insert(id).inserted { expandedGroupIDs.remove(id) }
  }
  func isActivityExpanded(_ id: String) -> Bool { expandedActivityIDs.contains(id) }
  func isReferencesExpanded(_ id: String) -> Bool { expandedReferenceIDs.contains(id) }
  func isChildrenExpanded(_ id: String) -> Bool { expandedChildrenIDs.contains(id) }
  func toggleActivity(_ card: WorkCard) {
    setContextExpanded(card, expanded: !isActivityExpanded(card.id))
  }
  func toggleReferences(_ id: String) {
    if !expandedReferenceIDs.insert(id).inserted { expandedReferenceIDs.remove(id) }
  }
  func toggleChildren(_ id: String) {
    if !expandedChildrenIDs.insert(id).inserted { expandedChildrenIDs.remove(id) }
  }
  func receive(_ value: JSONValue) {
    workRevision += 1
    boardGeneration += 1
    boardSourceRevision += 1
    snapshot = value
    if requestedWork && !value["accounts"].array.contains(where: { $0["loading"].bool }) {
      loadedAt = now()
    }
    Task { await loadBoard() }
  }
  func snapshotChanged(accountsChanged: Bool) {
    boardGeneration += 1
    boardSourceRevision += 1
    if accountsChanged {
      requestedMode = mode
      boardPresentation = BoardPresentation(mode: mode, board: board, selection: nil, failure: nil)
      loadedAt = nil
      requestedWork = false
      contextLoadedAt = [:]
      contextFailedAt = [:]
      workError = ""
      expandedActivityIDs = []
      expandedReferenceIDs = []
      expandedChildrenIDs = []
      contexts = [:]
      contextErrors = [:]
      contextRecency = []
      expandedContextIDs = []
    }
  }
  func setContextExpanded(_ card: WorkCard, expanded: Bool) {
    if expanded {
      expandedActivityIDs.insert(card.id)
      expandedContextIDs.insert(card.id)
      Task { await loadContext(card) }
    } else {
      expandedActivityIDs.remove(card.id)
      expandedContextIDs.remove(card.id)
    }
  }
  func stopObservingContext(_ id: String) { expandedContextIDs.remove(id) }
  func openLink(_ url: String, background: Bool) {
    guard !isDemo else {
      operations.message = "샘플 링크예요. 실제 서비스에 연결되어 있지 않습니다."
      return
    }
    operations.openURL(url, background)
  }
  func prefetchWork() {
    guard !isDemo, !session.connectedAccounts.isEmpty else { return }
    Task { await loadForDisplay() }
  }
  func prefetchContext(_ card: WorkCard) {
    guard !isDemo, !card.key.isEmpty else { return }
    Task { await loadContext(card) }
  }
  func refreshWork() async { await loadWork(refresh: true) }
  func loadForDisplay() async { await loadWork(refresh: false) }
  private func loadWork(refresh: Bool) async {
    guard !isDemo, !session.connectedAccounts.isEmpty, !operations.busy.contains("work") else { return }
    if !refresh, let loadedAt, now().timeIntervalSince(loadedAt) < 120 {
      if boardPresentation.selection != requestedSelection || projectedSourceRevision != boardSourceRevision {
        await loadBoard()
      }
      return
    }
    let generation = session.accountGeneration
    let initialWorkRevision = workRevision
    operations.busy.insert("work")
    requestedWork = true
    workError = ""
    defer { operations.busy.remove("work") }
    do {
      let result = try await operations.request("work", [.bool(refresh)])
      guard generation == session.accountGeneration else { return }
      if snapshot.isNull && workRevision == initialWorkRevision { snapshot = result }
      loadedAt = now()
      await loadBoard()
      guard generation == session.accountGeneration else { return }
      if refresh {
        for card in cards where expandedContextIDs.contains(card.id) {
          Task {
            guard generation == session.accountGeneration else { return }
            await loadContext(card, refresh: true)
          }
        }
      }
    } catch {
      if generation == session.accountGeneration { workError = error.localizedDescription }
    }
  }
  func loadBoard() async {
    guard !isDemo else { return }
    let input = BoardInput(selection: requestedSelection, sourceRevision: boardSourceRevision,
      readOverrides: session.workboardReadOverrides)
    if let inFlightBoard, inFlightBoard.input == input, inFlightBoard.generation == boardGeneration {
      await inFlightBoard.task.value
      return
    }
    boardGeneration += 1
    let generation = boardGeneration
    if boardPresentation.failure != nil {
      boardPresentation = BoardPresentation(
        mode: mode, board: board, selection: boardPresentation.selection, failure: nil)
    }
    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      await self.projectBoard(input, generation: generation)
    }
    inFlightBoard = (input, generation, task)
    await task.value
    if inFlightBoard?.generation == generation { inFlightBoard = nil }
  }
  private func projectBoard(_ input: BoardInput, generation: Int) async {
    let targetSelection = input.selection
    do {
      let result = try await operations.request(
        "workboard", [.object(["mode": .string(targetSelection.mode), "query": .string(targetSelection.query),
          "readOverrides": .array(input.readOverrides)])])
      if generation == boardGeneration && targetSelection == requestedSelection {
        guard !isDemo else {
          requestedMode = mode
          return
        }
        boardPresentation = BoardPresentation(
          mode: targetSelection.mode, board: result, selection: targetSelection, failure: nil)
        projectedSourceRevision = input.sourceRevision
        let visibleIDs = Set(result["cards"].array.map { $0["id"].string })
        expandedContextIDs.formIntersection(visibleIDs)
      }
    } catch {
      if generation == boardGeneration && targetSelection == requestedSelection {
        guard !isDemo else {
          requestedMode = mode
          return
        }
        requestedMode = mode
        boardPresentation = BoardPresentation(
          mode: mode, board: board, selection: boardPresentation.selection,
          failure: BoardFailure(selection: targetSelection, message: error.localizedDescription))
      }
    }
  }
  func loadContext(_ card: WorkCard, refresh: Bool = false) async {
    guard !isDemo else { return }
    guard !card.key.isEmpty else { return }
    let operation = "context-" + card.id
    guard !operations.busy.contains(operation) else { return }
    if !refresh {
      if let loaded = contextLoadedAt[card.id], now().timeIntervalSince(loaded) < 120 { return }
      if let failed = contextFailedAt[card.id], now().timeIntervalSince(failed) < 10 { return }
    }
    operations.busy.insert(operation)
    contextErrors[card.id] = nil
    defer { operations.busy.remove(operation) }
    let generation = session.accountGeneration
    await reserveContextSlot()
    defer { releaseContextSlot() }
    guard generation == session.accountGeneration, !isDemo, !Task.isCancelled else { return }
    do {
      let result = try await operations.request(
        "full-context",
        [
          .object([
            "key": .string(card.key), "site": .string(URL(string: card.url)?.host ?? ""),
            "accountId": contextAccountID(card), "refresh": .bool(refresh),
          ])
        ])
      if generation == session.accountGeneration {
        contexts[card.id] = result
        contextLoadedAt[card.id] = now()
        contextFailedAt[card.id] = nil
        retainRecentContext(card.id)
      }
    } catch {
      if generation == session.accountGeneration {
        contextErrors[card.id] = error.localizedDescription
        contextFailedAt[card.id] = now()
        retainRecentContext(card.id)
      }
    }
  }
  private func reserveContextSlot() async {
    if activeContextRequests < 4 {
      activeContextRequests += 1
      return
    }
    await withCheckedContinuation { contextWaiters.append($0) }
  }
  private func releaseContextSlot() {
    if contextWaiters.isEmpty { activeContextRequests -= 1 }
    else { contextWaiters.removeFirst().resume() }
  }
  private func retainRecentContext(_ id: String) {
    contextRecency.removeAll { $0 == id }
    contextRecency.append(id)
    while contextRecency.count > 25 {
      let oldest = contextRecency.removeFirst()
      contexts[oldest] = nil
      contextErrors[oldest] = nil
      contextLoadedAt[oldest] = nil
      contextFailedAt[oldest] = nil
    }
  }
  private func contextAccountID(_ card: WorkCard) -> JSONValue {
    let issueAccount = card.raw["issue"]["accountId"]
    if !issueAccount.string.isEmpty { return issueAccount }
    return card.raw["notifications"].array.first?["accountId"] ?? .null
  }
}
