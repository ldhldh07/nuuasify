import Combine
import Foundation

extension Notification.Name {
  static let nativePresentation = Notification.Name("nuuasify.presentation")
}

// Composition, navigation and ordered event routing are the app-level concerns.
@MainActor public final class AppStore: ObservableObject {
  public typealias Request = NativeRequest
  let session: NativeSession
  let navigation: NativeNavigation
  let operations: NativeOperations
  let inbox: InboxStore
  let work: WorkStore
  let preferences: SettingsStore
  let rules: CommentRulesStore
  let orca: OrcaIntegrationStore
  public var onSnapshot: ((JSONValue) -> Void)?
  private var observations: Set<AnyCancellable> = []

  public init(request: @escaping Request, openURL: @escaping (String, Bool) -> Void) {
    let session = NativeSession()
    let navigation = NativeNavigation()
    let operations = NativeOperations(request: request, openURL: openURL)
    self.session = session
    self.navigation = navigation
    self.operations = operations
    inbox = InboxStore(session: session, navigation: navigation, operations: operations)
    work = WorkStore(session: session, navigation: navigation, operations: operations)
    preferences = SettingsStore(session: session, operations: operations)
    rules = CommentRulesStore(session: session, operations: operations)
    orca = OrcaIntegrationStore(operations: operations)
    // Published values arrive before assignment; use the emitted overrides so
    // the menu bar shares the inbox's immediate projection, including rollback.
    session.$readOverrides.dropFirst().sink { [weak self] overrides in
      guard let self else { return }
      self.onSnapshot?(self.session.snapshot(applying: overrides))
    }.store(in: &observations)
    // The shell displays feedback and unread/connection chrome from these owners.
    for changes in [session.objectWillChange, navigation.objectWillChange, operations.objectWillChange,
      inbox.objectWillChange, work.objectWillChange] {
      changes.sink { [weak self] _ in self?.objectWillChange.send() }.store(in: &observations)
    }
  }

  var page: AppPage { navigation.page }
  var isRefreshing: Bool { operations.busy.contains("refresh") || operations.busy.contains("work") }
  func isRemoving(_ account: ConnectedAccount) -> Bool { operations.busy.contains("remove-" + account.id) }
  func isRetrying(_ account: ConnectedAccount) -> Bool { account.syncing || operations.busy.contains("retry-" + account.id) }
  func canRetry(_ account: ConnectedAccount) -> Bool { session.online && !isRetrying(account) }
  var query: String {
    get { navigation.query }
    set {
      guard newValue != navigation.query else { return }
      navigation.query = newValue
      inbox.focusedNotificationID = nil
      if page == .work && !session.isDemo { Task { await work.loadBoard() } }
    }
  }

  public func start() async {
    let revision = session.snapshotRevision
    do {
      let initial = try await operations.request("state", [])
      if session.snapshotRevision == revision { applySnapshot(initial) }
      session.loaded = true
      _ = try await operations.request("inbox-selected", [.bool(page == .inbox && !session.isDemo)])
      _ = try await operations.request("ready", [])
    } catch {
      operations.error = error.localizedDescription
      session.loaded = true
    }
    if let runtime = try? await operations.request("get-runtime", []) {
      preferences.openAtLogin = runtime["openAtLogin"].bool
    }
    await orca.load()
  }

  public func receive(frame: JSONValue) {
    switch frame["event"].string {
    case "changed": applySnapshot(frame["value"])
    case "native-select":
      if let next = AppPage(rawValue: frame["value"].string) { selectPage(next) }
    case "navigation":
      let targets = frame["value"]["targets"].array
      let selected = targets.compactMap { target in
        session.snapshot["notifications"].array.map(InboxNotification.init).first {
          target["id"] == $0.serviceID && target["accountId"].string == $0.accountID
        }
      }.first
      navigateToUnreadInbox()
      if let selected { inbox.reveal(selected) }
    case "work-changed": work.receive(frame["value"])
    case "orca-changed": orca.receive(frame["value"])
    case "runtime-error":
      let message = frame["value"]["message"].string
      operations.error = message.isEmpty ? frame["value"].string : message
    default: break
    }
  }

  private func applySnapshot(_ value: JSONValue) {
    let previous = session.displayedSnapshot
    guard let accountsChanged = session.applySnapshot(value) else { return }
    inbox.snapshotChanged(previous: previous, accountsChanged: accountsChanged)
    work.snapshotChanged(accountsChanged: accountsChanged)
    onSnapshot?(session.snapshot(applying: session.readOverrides))
    if page == .work && !session.isDemo { Task { await work.loadBoard() } }
  }

  func selectPage(_ next: AppPage) {
    navigation.page = next
    inbox.focusedNotificationID = nil
    guard !session.isDemo else { return }
    Task {
      _ = try? await operations.request("inbox-selected", [.bool(next == .inbox)])
      if next == .work { await work.loadForDisplay() }
    }
  }

  public func navigateToUnreadInbox() {
    session.demo = nil
    selectPage(.inbox)
    inbox.setInboxMode(true, reset: true)
    query = ""
    inbox.resetProducts()
    inbox.accountFilter = "all"
  }

  func startDemo(_ content: NativeDemoContent? = NativeDemoContent.bundled()) {
    guard let content else { operations.message = "샘플 알림을 불러오지 못했어요."; return }
    session.demo = content
    navigation.page = .inbox
    inbox.setInboxMode(true, reset: true)
    Task { _ = try? await operations.request("inbox-selected", [.bool(false)]) }
  }

  func endDemo() {
    session.demo = nil
    inbox.setInboxMode(true, reset: true)
    query = ""
    inbox.resetProducts()
    inbox.accountFilter = "all"
    Task { _ = try? await operations.request("inbox-selected", [.bool(page == .inbox)]) }
  }

  func refresh() async {
    guard !session.isDemo else { operations.message = "데모에서는 자동으로 샘플을 갱신하지 않아요."; return }
    if page == .work { await work.refreshWork(); return }
    guard !session.accounts.isEmpty else {
      NotificationCenter.default.post(name: .nativePresentation, object: "account-dialog")
      return
    }
    _ = await operations.perform("refresh")
  }

  var isReloadingNotificationsAfterError: Bool { operations.busy.contains("refresh") }
  var canReloadNotificationsAfterError: Bool {
    session.online && !session.isDemo && !session.connectedAccounts.isEmpty
      && !operations.error.isEmpty && !isRefreshing && !inbox.isReading
  }
  func reloadNotificationsAfterError() async {
    guard canReloadNotificationsAfterError else { return }
    let generation = session.accountGeneration
    let errorRevision = operations.errorRevision
    // This is a fresh notification query, never a replay of the failed command.
    let result = await operations.perform("refresh", shouldReportError: { [weak self] in
      self?.isCurrentNotificationReload(generation: generation, errorRevision: errorRevision) == true
    })
    guard result != nil, isCurrentNotificationReload(generation: generation, errorRevision: errorRevision) else { return }
    operations.error = ""
  }
  private func isCurrentNotificationReload(generation: Int, errorRevision: Int) -> Bool {
    generation == session.accountGeneration && errorRevision == operations.errorRevision
      && session.online && !session.isDemo && !session.connectedAccounts.isEmpty
  }

  func retryAccount(_ account: ConnectedAccount) async {
    _ = await operations.perform("account-retry", .string(account.id), key: "retry-" + account.id)
  }
  func removeAccount(_ account: ConnectedAccount) async {
    _ = await operations.perform("account-remove", .string(account.id), key: "remove-" + account.id)
  }
  func updateFigmaFiles(accountID: String, files: [FigmaFileField]) async throws {
    _ = try await operations.request("figma-files-update", [
      .object(["accountId": .string(accountID), "figmaFiles": FigmaFileField.payload(files)])
    ])
  }
  func updateAccountToken(accountID: String, token: String) async throws {
    _ = try await operations.request("account-token-update", [
      .object(["accountId": .string(accountID), "token": .string(token)])
    ])
  }
  func connectAccount(_ credentials: JSONValue) async throws {
    _ = try await operations.request("account-add", [credentials])
    navigateToUnreadInbox()
    operations.message = session.connectedAccounts.contains(where: { !$0.error.isEmpty })
      ? "계정을 저장했어요. 연결 상태를 확인해 주세요." : "계정을 연결했어요."
  }
}
