import Combine
import Foundation
import SwiftUI

@MainActor final class WorkStore: ObservableObject {
  private struct BoardSelection: Equatable {
    let mode: String
    let query: String
    let accountGeneration: Int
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
  @Published private(set) var board: JSONValue = .null
  @Published private(set) var mode = "mine"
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
  private var boardSelection: BoardSelection?
  private var failedBoardSelection: BoardSelection?
  @Published private var boardError = ""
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
      // The shared projection is published before assignment. Rebuild afterward
      // through the existing Rust policy, without fetching providers again.
      if !self.board.isNull || self.navigation.page == .work {
        Task { @MainActor [weak self] in await self?.loadBoard() }
      }
    }
  }
  private var isDemo: Bool { session.isDemo }
  private var query: String { navigation.query }
  var displayedWork: JSONValue { session.demo?.snapshot["work"] ?? snapshot }
  private var selection: BoardSelection {
    BoardSelection(mode: mode, query: query, accountGeneration: session.accountGeneration)
  }
  var displayedBoard: JSONValue {
    session.demo?.board(mode: mode, query: query) ?? (boardSelection == selection ? board : .null)
  }
  var boardCounts: JSONValue {
    session.demo?.board(mode: mode, query: query)
      ?? (boardSelection?.accountGeneration == session.accountGeneration ? board : .null)
  }
  var isBoardLoading: Bool {
    !isDemo && workError.isEmpty && !session.connectedAccounts.isEmpty && boardSelection != selection
      && failedBoardSelection != selection
  }
  var cards: [WorkCard] { displayedBoard["cards"].array.map(WorkCard.init) }
  func context(for card: WorkCard) -> JSONValue { isDemo ? .null : contexts[card.id] ?? .null }
  func contextError(for card: WorkCard) -> String? { isDemo ? nil : contextErrors[card.id] }
  func isLoadingContext(_ card: WorkCard) -> Bool { !isDemo && operations.busy.contains("context-" + card.id) }
  var nodes: [WorkPresentationNode] { workPresentationNodes(cards, mode: mode, query: query) }
  var presentation: WorkListPresentation {
    WorkListPresentation(work: displayedWork, mode: mode, query: query, isDemo: isDemo,
      online: session.online,
      error: [workError, failedBoardSelection == selection ? boardError : ""]
        .filter { !$0.isEmpty }.joined(separator: "\n"),
      refreshing: operations.busy.contains("work"))
  }
  func selectMode(_ next: String) {
    guard next != mode else { return }
    mode = next
    Task { await loadBoard() }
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
    snapshot = value
    if requestedWork && !value["accounts"].array.contains(where: { $0["loading"].bool }) {
      loadedAt = now()
    }
    Task { await loadBoard() }
  }
  func snapshotChanged(accountsChanged: Bool) {
    boardGeneration += 1
    if accountsChanged {
      boardSelection = nil
      failedBoardSelection = nil
      boardError = ""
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
      if boardSelection != selection { await loadBoard() }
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
    boardGeneration += 1
    let generation = boardGeneration
    let requestedSelection = selection
    failedBoardSelection = nil
    boardError = ""
    do {
      let result = try await operations.request(
        "workboard", [.object(["mode": .string(requestedSelection.mode), "query": .string(requestedSelection.query),
          "readOverrides": .array(session.workboardReadOverrides)])])
      if generation == boardGeneration && requestedSelection == selection {
        boardSelection = requestedSelection
        board = result
        let visibleIDs = Set(result["cards"].array.map { $0["id"].string })
        expandedContextIDs.formIntersection(visibleIDs)
      }
    } catch {
      if generation == boardGeneration && requestedSelection == selection {
        failedBoardSelection = requestedSelection
        boardError = error.localizedDescription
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
