import Foundation
import SwiftUI

@MainActor final class WorkStore: ObservableObject {
  private let session: NativeSession
  private let navigation: NativeNavigation
  private let operations: NativeOperations
  @Published private(set) var snapshot: JSONValue = .null
  @Published private(set) var board: JSONValue = .null
  @Published private(set) var mode = "mine"
  @Published private(set) var collapsedGroupIDs: Set<String> = []
  @Published private(set) var contexts: [String: JSONValue] = [:]
  @Published private(set) var contextErrors: [String: String] = [:]
  private var expandedContextIDs: Set<String> = []
  private var contextRecency: [String] = []
  private var workRevision = 0
  private var boardGeneration = 0

  init(session: NativeSession, navigation: NativeNavigation, operations: NativeOperations) {
    self.session = session
    self.navigation = navigation
    self.operations = operations
  }
  private var isDemo: Bool { session.isDemo }
  private var query: String { navigation.query }
  var displayedWork: JSONValue { session.demo?.snapshot["work"] ?? snapshot }
  var displayedBoard: JSONValue { session.demo?.board(mode: mode, query: query) ?? board }
  var cards: [WorkCard] { displayedBoard["cards"].array.map(WorkCard.init) }
  func context(for card: WorkCard) -> JSONValue { isDemo ? .null : contexts[card.id] ?? .null }
  func contextError(for card: WorkCard) -> String? { isDemo ? nil : contextErrors[card.id] }
  func isLoadingContext(_ card: WorkCard) -> Bool { !isDemo && operations.busy.contains("context-" + card.id) }
  var nodes: [WorkPresentationNode] { workPresentationNodes(cards, mode: mode, query: query) }
  var presentation: WorkListPresentation {
    WorkListPresentation(work: displayedWork, mode: mode, query: query, isDemo: isDemo,
      online: session.online, error: operations.error, refreshing: operations.busy.contains("work"))
  }
  func selectMode(_ next: String) {
    guard next != mode else { return }
    mode = next
    Task { await loadBoard() }
  }
  func toggleGroup(_ id: String) {
    if !collapsedGroupIDs.insert(id).inserted { collapsedGroupIDs.remove(id) }
  }
  func receive(_ value: JSONValue) {
    workRevision += 1
    boardGeneration += 1
    snapshot = value
    Task { await loadBoard() }
  }
  func snapshotChanged(accountsChanged: Bool) {
    boardGeneration += 1
    if accountsChanged {
      contexts = [:]
      contextErrors = [:]
      contextRecency = []
      expandedContextIDs = []
    }
  }
  func setContextExpanded(_ card: WorkCard, expanded: Bool) {
    if expanded {
      expandedContextIDs.insert(card.id)
      Task { await loadContext(card) }
    } else {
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
  func refreshWork() async {
    guard !isDemo else { return }
    let initialWorkRevision = workRevision
    if let result = await operations.perform("work", .bool(true)) {
      if snapshot.isNull && workRevision == initialWorkRevision { snapshot = result }
      await loadBoard()
      for card in cards where expandedContextIDs.contains(card.id) {
        await loadContext(card, refresh: true)
      }
    }
  }
  func loadBoard() async {
    guard !isDemo else { return }
    boardGeneration += 1
    let generation = boardGeneration
    do {
      let result = try await operations.request(
        "workboard", [.object(["mode": .string(mode), "query": .string(query)])])
      if generation == boardGeneration {
        board = result
        let visibleIDs = Set(result["cards"].array.map { $0["id"].string })
        contexts = contexts.filter { visibleIDs.contains($0.key) }
        contextErrors = contextErrors.filter { visibleIDs.contains($0.key) }
        contextRecency.removeAll { !visibleIDs.contains($0) }
        expandedContextIDs.formIntersection(visibleIDs)
      }
    } catch { if generation == boardGeneration { operations.error = error.localizedDescription } }
  }
  func loadContext(_ card: WorkCard, refresh: Bool = false) async {
    guard !isDemo else { return }
    guard !card.key.isEmpty else { return }
    let operation = "context-" + card.id
    guard !operations.busy.contains(operation) else { return }
    operations.busy.insert(operation)
    contextErrors[card.id] = nil
    defer { operations.busy.remove(operation) }
    let generation = session.accountGeneration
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
        retainRecentContext(card.id)
      }
    } catch {
      if generation == session.accountGeneration {
        contextErrors[card.id] = error.localizedDescription
        retainRecentContext(card.id)
      }
    }
  }
  private func retainRecentContext(_ id: String) {
    contextRecency.removeAll { $0 == id }
    contextRecency.append(id)
    while contextRecency.count > 25 {
      let oldest = contextRecency.removeFirst()
      contexts[oldest] = nil
      contextErrors[oldest] = nil
    }
  }
  private func contextAccountID(_ card: WorkCard) -> JSONValue {
    let issueAccount = card.raw["issue"]["accountId"]
    if !issueAccount.string.isEmpty { return issueAccount }
    return card.raw["notifications"].array.first?["accountId"] ?? .null
  }
}
