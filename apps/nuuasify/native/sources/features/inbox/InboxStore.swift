import Foundation
import SwiftUI

@MainActor final class InboxStore: ObservableObject {
  private let session: NativeSession
  private let navigation: NativeNavigation
  private let operations: NativeOperations
  @Published var unreadOnly = true
  @Published var focusedNotificationID: String?
  @Published var expandedBundleIDs: Set<String> = []
  @Published var collapsedProducts: Set<String> = []
  @Published var inboxNavigationRevision = 0
  @Published var product = "all"
  @Published var selectedProducts: Set<String> = []
  @Published var accountFilter = "all"
  private var readQueue: Task<Void, Never>?
  private var readSequence = 0
  private var activeReadSequences: Set<Int> = []
  @Published private(set) var isMarkingAllRead = false
  private var markAllSequence = 0
  private var pendingReads: [String: NativeSession.ReadIntent] {
    get { session.pendingReads }
    set { session.setPendingReads(newValue) }
  }
  init(session: NativeSession, navigation: NativeNavigation, operations: NativeOperations) {
    self.session = session
    self.navigation = navigation
    self.operations = operations
  }
  private var isDemo: Bool { session.isDemo }
  private var query: String { navigation.query }
  private var page: AppPage { navigation.page }
  private var accounts: [ConnectedAccount] { session.accounts }
  private var online: Bool { session.online }
  private var loaded: Bool { session.loaded }
  var isReading: Bool { operations.busy.contains("read") }
  var availableProducts: [String] {
    let available = Set(notifications.map(\.product))
    return ["jira", "gitlab", "confluence"].filter { available.isEmpty || available.contains($0) }
  }
  func canToggleRead(_ item: InboxNotification) -> Bool {
    isDemo || item.product != "gitlab" || !item.isRead
  }
  func isLoadingOlder(_ account: ConnectedAccount) -> Bool {
    account.raw["loadingOlder"].bool || operations.busy.contains("older-" + account.id)
  }
  var notifications: [InboxNotification] {
    session.displayedSnapshot["notifications"].array.map(InboxNotification.init)
  }
  var unreadCount: Int { notifications.filter { !$0.isRead }.count }
  var isInitialInboxLoading: Bool {
    !isDemo && (!loaded || (online && accounts.contains { !hasSynced($0) && $0.error.isEmpty }))
  }
  var hasInboxFilters: Bool {
    !query.isEmpty || !selectedProducts.isEmpty || product != "all" || accountFilter != "all"
  }
  var inboxPresentationStatus: InboxPresentationStatus {
    if accounts.isEmpty { return isInitialInboxLoading ? .loading : .welcome }
    if !visibleNotifications.isEmpty { return .ready }
    if accounts.contains(where: { !$0.error.isEmpty }) { return .error }
    let incompleteAccounts = unreadAccounts.filter { !$0.unreadComplete }
    if incompleteAccounts.contains(where: { !$0.unreadError.isEmpty }) || (!online && !incompleteAccounts.isEmpty) {
      return .error
    }
    return isInitialInboxLoading || !incompleteAccounts.isEmpty ? .loading : .empty
  }
  var emptyStateTitle: String {
    if hasInboxFilters { return "일치하는 알림이 없어요" }
    if unreadAccounts.contains(where: { $0.unreadUnavailableComments > 0 }) {
      return "확인 가능한 알림을 모두 확인했어요"
    }
    return "모두 확인했어요"
  }
  var connectionDotStatus: ConnectionDotStatus {
    if !isDemo && !accounts.isEmpty && online
      && accounts.allSatisfy({ hasSynced($0) && $0.error.isEmpty }) { return .connected }
    return !online || accounts.contains(where: { !$0.error.isEmpty }) ? .error : .neutral
  }
  private func hasSynced(_ account: ConnectedAccount) -> Bool {
    let timestamp = account.raw["lastSyncAt"].string
    return !timestamp.isEmpty && timestamp != "0"
  }
  var olderAccounts: [ConnectedAccount] {
    guard !unreadOnly else { return [] }
    return accounts.filter { $0.hasOlder && matchesInboxFilters($0) }
  }
  var unreadAccounts: [ConnectedAccount] {
    guard unreadOnly && !isDemo else { return [] }
    return accounts.filter { (!$0.unreadComplete || $0.unreadUnavailableComments > 0) && matchesInboxFilters($0) }
  }
  func unreadStatusMessage(_ account: ConnectedAccount) -> String {
    if !account.unreadError.isEmpty { return "\(account.serviceName) 미읽음 확인을 완료하지 못했어요." }
    if account.unreadComplete { return "\(account.serviceName) 확인 가능한 미읽음 알림을 불러왔어요." }
    if !online { return "\(account.serviceName) 미읽음 확인이 중단됐어요. 연결되면 다시 확인해요." }
    return "\(account.serviceName) 미읽음 알림 확인 중…"
  }
  func unreadUnavailableMessage(_ account: ConnectedAccount) -> String {
    "댓글 \(account.unreadUnavailableComments)개는 삭제되었거나 접근할 수 없어 표시하지 않았어요."
  }
  func canRetryUnread(_ account: ConnectedAccount) -> Bool {
    online && !account.loadingUnread && !account.syncing && !operations.busy.contains("retry-" + account.id)
  }
  private func matchesInboxFilters(_ account: ConnectedAccount) -> Bool {
    func supports(_ product: String) -> Bool {
      account.provider == "gitlab" ? product == "gitlab" : product == "jira" || product == "confluence"
    }
    return (accountFilter == "all" || accountFilter == account.id)
      && (product == "all" || supports(product))
      && (selectedProducts.isEmpty || selectedProducts.contains(where: supports))
  }
  var visibleNotifications: [InboxNotification] {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return notifications.filter { item in
      (!unreadOnly || !item.isRead) && (product == "all" || item.product == product)
        && (selectedProducts.isEmpty || selectedProducts.contains(item.product))
        && (accountFilter == "all" || item.accountID == accountFilter)
        && (needle.isEmpty
          || [
            item.eventLabel, item.title, item.description, productName(item.product), item.url,
          ].joined(separator: " ").localizedCaseInsensitiveContains(needle))
    }
  }
  func setInboxMode(_ unreadOnly: Bool, reset: Bool = false) {
    guard reset || self.unreadOnly != unreadOnly else { return }
    self.unreadOnly = unreadOnly
    collapsedProducts = unreadOnly ? [] : ["jira", "gitlab", "confluence"]
    focusedNotificationID = nil
  }
  func markRead(_ items: [InboxNotification], read: Bool) async {
    if isDemo {
      session.demo?.markRead(items: items, read: read)
      return
    }
    guard !items.isEmpty else { return }
    let generation = session.accountGeneration
    readSequence += 1
    let sequence = readSequence
    var intents = pendingReads
    for item in items { intents[item.id] = NativeSession.ReadIntent(sequence: sequence, isRead: read) }
    pendingReads = intents
    activeReadSequences.insert(sequence)
    operations.busy.insert("read")
    let previous = readQueue
    let task = Task { @MainActor [weak self] in
      await previous?.value
      guard let self = self, generation == self.session.accountGeneration else { return }
      defer {
        self.activeReadSequences.remove(sequence)
        if self.activeReadSequences.isEmpty { self.operations.busy.remove("read") }
      }
      for requestBatch in notificationReadBatches(items) {
        guard generation == self.session.accountGeneration else { return }
        let batch = requestBatch.items
        let keys = batch.map(\.id)
        var intents = self.pendingReads
        for key in keys where intents[key]?.sequence == sequence {
          intents[key]?.startedAtRevision = self.session.snapshotRevision
        }
        self.pendingReads = intents
        do {
          _ = try await self.operations.request(
            "read",
            [
              .object([
                "accountId": .string(requestBatch.accountID),
                "ids": .array(batch.map(\.serviceID)),
                "read": .bool(read),
              ])
            ])
          guard generation == self.session.accountGeneration else { return }
          self.completeReadIntent(keys, sequence: sequence, succeeded: true)
        } catch {
          guard generation == self.session.accountGeneration else { return }
          self.completeReadIntent(keys, sequence: sequence, succeeded: false)
          self.operations.error = error.localizedDescription
        }
      }
    }
    readQueue = task
    await task.value
    if sequence == readSequence { readQueue = nil }
  }
  private func completeReadIntent(_ keys: [String], sequence: Int, succeeded: Bool) {
    var intents = pendingReads
    for key in keys where intents[key]?.sequence == sequence {
      if succeeded { intents[key]?.requestSucceeded = true }
      else { intents[key] = nil }
    }
    pendingReads = intents
    retireAcknowledgedReadIntents()
  }
  private func retireAcknowledgedReadIntents() {
    guard !pendingReads.isEmpty else { return }
    let authoritativeReads = session.snapshot["notifications"].array.reduce(into: [String: Bool]()) {
      let item = InboxNotification(raw: $1)
      $0[item.id] = item.isRead
    }
    // FFI events are polled independently of request completion. Keep successful
    // intents until a later ordered snapshot acknowledges them, avoiding flicker.
    pendingReads = pendingReads.filter { key, intent in
      guard intent.requestSucceeded, let started = intent.startedAtRevision,
        session.snapshotRevision > started else { return true }
      return authoritativeReads[key].map { $0 != intent.isRead } ?? false
    }
  }
  func open(_ item: InboxNotification, original: Bool = false, background: Bool = false) async {
    await open(item, original: original, background: background, readItems: [item])
  }
  func open(_ bundle: InboxBundle, background: Bool = false) async {
    guard let target = bundle.openTarget else {
      operations.error = "이 알림에는 열 수 있는 링크가 없어요."
      return
    }
    await open(target, original: false, background: background, readItems: bundle.items)
  }
  private func open(_ item: InboxNotification, original: Bool, background: Bool,
    readItems: [InboxNotification]) async
  {
    let decision = notificationOpenDecision(item, original: original, isDemo: isDemo)
    switch decision {
    case .sample:
      operations.message = "샘플 알림이에요. 계정을 연결하면 원래 문서나 이슈를 열 수 있어요."
    case .unavailable:
      operations.error = "이 알림에는 열 수 있는 링크가 없어요."
      return
    case .open(let target):
      let generation = session.accountGeneration
      do {
        _ = try await operations.request("open", [.string(target), .object(["background": .bool(background)])])
        guard generation == session.accountGeneration else { return }
      } catch {
        if generation == session.accountGeneration { operations.error = error.localizedDescription }
        return
      }
    }
    let itemsToRead = readItems.filter {
      shouldMarkNotificationReadOnOpen($0, settings: session.displayedSnapshot["settings"])
    }
    if !itemsToRead.isEmpty { await markRead(itemsToRead, read: true) }
  }
  var rows: [InboxRow] {
    inboxRows(notifications: visibleNotifications, accounts: accounts,
      collapsedProducts: collapsedProducts, expandedBundleIDs: expandedBundleIDs)
  }
  var bundleChildren: [String: BundleChildPosition] { inboxBundleChildren(rows, expandedIDs: expandedBundleIDs) }
  func handleInboxKey(_ key: String, background: Bool) -> Bool {
    guard page == .inbox,
      let action = inboxKeyboardAction(key, focusedID: focusedNotificationID, rows: rows) else { return false }
    switch action {
    case .focus(let id): focusedNotificationID = id
    case .toggleBundle(let id): toggleBundle(id)
    case .openBundle(let bundle): Task { await open(bundle, background: background) }
    case .open(let item): Task { await open(item, background: background) }
    case .markRead(let items): Task { await markRead(items, read: true) }
    }
    return true
  }

  func snapshotChanged(previous: JSONValue, accountsChanged: Bool) {
    if accountsChanged {
      markAllSequence += 1
      isMarkingAllRead = false
      pendingReads = [:]
      activeReadSequences = []
      operations.busy.remove("read")
    }
    retireAcknowledgedReadIntents()
    if !expandedBundleIDs.isEmpty || focusedNotificationID?.hasPrefix("bundle:") == true {
      let navigation = reconcileInboxBundleNavigation(
        previous: bundleInbox(previous["notifications"].array.map(InboxNotification.init)),
        current: bundleInbox(notifications), expandedIDs: expandedBundleIDs, focusedID: focusedNotificationID)
      expandedBundleIDs = navigation.expandedIDs
      focusedNotificationID = navigation.focusedID
    }
  }
  func reveal(_ item: InboxNotification) {
    setInboxMode(false)
    focusedNotificationID = item.id
    collapsedProducts.remove(item.product)
    if let bundle = bundleInbox(notifications).first(where: { $0.items.contains { $0.id == item.id } }) {
      expandedBundleIDs.insert(bundle.id)
    }
    inboxNavigationRevision += 1
  }
  func toggleProduct(_ product: String) {
    if !collapsedProducts.insert(product).inserted { collapsedProducts.remove(product) }
  }
  func toggleBundle(_ id: String) {
    if !expandedBundleIDs.insert(id).inserted { expandedBundleIDs.remove(id) }
  }
  func setProduct(_ product: String, selected: Bool) {
    if selected { selectedProducts.insert(product) } else { selectedProducts.remove(product) }
  }
  func resetProducts() { selectedProducts = []; product = "all" }
  func markAllRead() async {
    guard !isMarkingAllRead else { return }
    let unread = notifications.filter { !$0.isRead }
    guard !unread.isEmpty else { return }
    markAllSequence += 1
    let sequence = markAllSequence
    isMarkingAllRead = true
    defer { if sequence == markAllSequence { isMarkingAllRead = false } }
    await markRead(unread, read: true)
  }
  func loadOlder(_ account: ConnectedAccount) async {
    _ = await operations.perform("older-notifications", .string(account.id), key: "older-" + account.id)
  }
}
