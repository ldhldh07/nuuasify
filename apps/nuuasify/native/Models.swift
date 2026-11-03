import Foundation
import SwiftUI

// JSON is confined to the existing Rust command boundary. Views consume named models.
public enum JSONValue: Codable, Sendable, Equatable {
  case null
  case bool(Bool)
  case number(Double)
  case string(String)
  case array([JSONValue])
  case object([String: JSONValue])
  public init(from decoder: Decoder) throws {
    let value = try decoder.singleValueContainer()
    if value.decodeNil() {
      self = .null
    } else if let v = try? value.decode(Bool.self) {
      self = .bool(v)
    } else if let v = try? value.decode(Double.self) {
      self = .number(v)
    } else if let v = try? value.decode(String.self) {
      self = .string(v)
    } else if let v = try? value.decode([JSONValue].self) {
      self = .array(v)
    } else {
      self = .object(try value.decode([String: JSONValue].self))
    }
  }
  public func encode(to encoder: Encoder) throws {
    var value = encoder.singleValueContainer()
    switch self {
    case .null: try value.encodeNil()
    case .bool(let v): try value.encode(v)
    case .number(let v): try value.encode(v)
    case .string(let v): try value.encode(v)
    case .array(let v): try value.encode(v)
    case .object(let v): try value.encode(v)
    }
  }
  public init(any: Any) throws {
    self = try JSONDecoder().decode(
      Self.self, from: JSONSerialization.data(withJSONObject: any, options: [.fragmentsAllowed]))
  }
  public var foundationValue: Any {
    switch self {
    case .null: return NSNull()
    case .bool(let v): return v
    case .number(let v): return v
    case .string(let v): return v
    case .array(let v): return v.map(\.foundationValue)
    case .object(let v): return v.mapValues(\.foundationValue)
    }
  }
  public subscript(_ key: String) -> JSONValue {
    if case .object(let v) = self { return v[key] ?? .null }
    return .null
  }
  public var string: String {
    if case .string(let v) = self { return v }
    if case .number(let v) = self { return String(format: "%.0f", v) }
    return ""
  }
  public var bool: Bool {
    if case .bool(let v) = self { return v }
    return false
  }
  public var array: [JSONValue] {
    if case .array(let v) = self { return v }
    return []
  }
  public var object: [String: JSONValue] {
    if case .object(let v) = self { return v }
    return [:]
  }
  var isNull: Bool { self == .null }
  var pretty: String {
    guard let data = try? JSONEncoder().encode(self) else { return "" }
    return String(data: data, encoding: .utf8) ?? ""
  }
}

enum AppPage: String, CaseIterable, Identifiable {
  case inbox, work, filters, accounts, settings
  var id: String { rawValue }
  var title: String {
    switch self {
    case .inbox: return "알림"
    case .work: return "업무"
    case .filters: return "필터"
    case .accounts: return "계정"
    case .settings: return "설정"
    }
  }
  var icon: String {
    switch self {
    case .inbox: return "tray"
    case .work: return "checklist"
    case .filters: return "line.3.horizontal.decrease"
    case .accounts: return "person.crop.circle"
    case .settings: return "gearshape"
    }
  }
}
struct ConnectedAccount: Identifiable {
  let raw: JSONValue
  var id: String { raw["id"].string }
  var name: String { raw["name"].string }
  var provider: String { raw["provider"].string }
  var serviceName: String { provider == "gitlab" ? "GitLab" : "Atlassian" }
  var host: String { URL(string: raw["baseUrl"].string)?.host ?? raw["baseUrl"].string }
  var error: String { raw["error"].string }
  var syncing: Bool { raw["syncing"].bool }
  var hasOlder: Bool { raw["hasOlder"].bool }
}
enum InboxPresentationStatus { case loading, welcome, ready, error, empty }
enum ConnectionDotStatus { case neutral, connected, error }

struct InboxNotification: Identifiable {
  let raw: JSONValue
  var id: String { accountID + ":" + raw["id"].string }
  var serviceID: JSONValue { raw["id"] }
  var accountID: String { raw["accountId"].string }
  var title: String { raw["title"].string }
  var description: String { raw["description"].string }
  var product: String { raw["product"].string }
  var isRead: Bool { raw["read"].bool }
  var url: String { raw["url"].string }
  var timestamp: String { raw["timestamp"].string }
  var eventLabel: String {
    guard product == "gitlab" else { return "" }
    return Self.gitlabEventLabels[raw["eventType"].string] ?? "GitLab 알림"
  }
  private static let gitlabEventLabels = [
    "assigned": "담당 지정", "mentioned": "멘션", "directly_addressed": "직접 멘션",
    "review_requested": "리뷰 요청", "review_submitted": "리뷰 제출",
    "approval_required": "승인 필요", "added_approver": "승인자 지정",
    "build_failed": "빌드 실패", "unmergeable": "병합 불가", "marked": "할 일 추가",
    "merge_train_removed": "병합 대기열 제외", "member_access_requested": "접근 권한 요청",
    "okr_checkin_requested": "목표 체크인 요청", "ssh_key_expired": "SSH 키 만료",
    "ssh_key_expiring_soon": "SSH 키 만료 예정", "duo_pro_access_granted": "Duo Pro 권한 부여",
    "duo_enterprise_access_granted": "Duo Enterprise 권한 부여",
    "duo_core_access_granted": "Duo Core 권한 부여", "duo_workflow_input_required": "Duo 입력 필요",
    "transfer_failed": "이전 실패",
  ]
  var destination: String {
    let event = [raw["eventType"].string, raw["category"].string, title].joined(separator: " ")
    guard product == "confluence",
      event.range(
        of: "comment|mention|creat|댓글|멘션|생성|만들었", options: [.regularExpression, .caseInsensitive])
        == nil,
      event.range(
        of: "page[-_:]updat(?:e|ed)|페이지를 업데이트했습니다|updated (?:a |the )?page|page updated",
        options: [.regularExpression, .caseInsensitive]) != nil,
      var parts = URLComponents(string: url), parts.scheme == "https", parts.user == nil,
      parts.password == nil, parts.fragment == nil,
      !(parts.queryItems ?? []).contains(where: {
        $0.name.range(of: "comment|version", options: [.regularExpression, .caseInsensitive]) != nil
      }),
      parts.path.range(of: "^/wiki/spaces/[^/]+/pages/[0-9]+(?:/.*)?$", options: .regularExpression)
        != nil
    else { return url }
    parts.path = parts.path.replacingOccurrences(of: "/pages/", with: "/history/")
    parts.query = nil
    return parts.string ?? url
  }
}
struct WorkCard: Identifiable {
  let raw: JSONValue
  var id: String { raw["id"].string }
  var key: String { raw["key"].string }
  var title: String { raw["title"].string }
  var url: String { raw["url"].string }
  var status: String { raw["issue"]["status"].string }
  var statusCategory: String { raw["issue"]["statusCategory"].string }
  var roles: [String] {
    raw["relationships"].array.map { role in
      ["assignee": "담당자", "reporter": "보고자", "reference": "참조자", "watcher": "지켜보는 중"][role.string]
        ?? role.string
    }
  }
  var mergeRequests: [JSONValue] { raw["mergeRequests"].array }
}
struct CommentRuleDraft: Identifiable {
  // Editor identity survives editable rule IDs, reordering, and snapshot refreshes.
  let id = UUID()
  var ruleID: String, name: String, enabled: Bool, pattern: String, flags: String
  var titleTemplate: String, descriptionTemplate: String, actorMode: String, actorNames: String
  init(_ value: JSONValue) {
    ruleID = value["id"].string
    name = value["name"].string
    enabled = value["enabled"] != .bool(false)
    pattern = value["pattern"].string
    flags = value["flags"].string
    titleTemplate = value["titleTemplate"].string
    descriptionTemplate = value["descriptionTemplate"].string
    actorMode =
      value["actorFilter"]["mode"].string.isEmpty ? "all" : value["actorFilter"]["mode"].string
    actorNames = value["actorFilter"]["names"].array.map(\.string).joined(separator: "\n")
  }
  var value: JSONValue {
    .object([
      "id": .string(ruleID), "name": .string(name), "enabled": .bool(enabled),
      "pattern": .string(pattern),
      "flags": .string(flags.trimmingCharacters(in: .whitespacesAndNewlines)),
      "titleTemplate": .string(titleTemplate), "descriptionTemplate": .string(descriptionTemplate),
      "actorFilter": .object([
        "mode": .string(actorMode),
        "names": .array(
          actorNames.components(separatedBy: .newlines).map {
            $0.trimmingCharacters(in: .whitespacesAndNewlines)
          }.filter { !$0.isEmpty }.map(JSONValue.string)),
      ]),
    ])
  }
}

@MainActor public final class AppStore: ObservableObject {
  private struct ReadIntent {
    let sequence: Int
    let isRead: Bool
    var startedAtRevision: Int?
    var requestSucceeded = false
  }
  public typealias Request = @Sendable (String, [JSONValue]) async throws -> JSONValue
  private let request: Request
  let openURL: (String, Bool) -> Void
  public var onSnapshot: ((JSONValue) -> Void)?
  @Published public private(set) var snapshot: JSONValue = .object([:])
  @Published var demo: NativeDemoContent?
  @Published var page: AppPage = .inbox
  @Published var query = ""
  @Published var unreadOnly = true
  @Published var focusedNotificationID: String?
  @Published var expandedBundleIDs: Set<String> = []
  @Published var collapsedProducts: Set<String> = []
  @Published var inboxNavigationRevision = 0
  @Published var product = "all"
  @Published var selectedProducts: Set<String> = []
  @Published var accountFilter = "all"
  @Published var error = ""
  @Published var message = ""
  @Published var loaded = false
  @Published var busy: Set<String> = []
  @Published var work: JSONValue = .null
  @Published var board: JSONValue = .null
  @Published var workMode = "mine"
  @Published private(set) var collapsedWorkGroupIDs: Set<String> = []
  @Published var contexts: [String: JSONValue] = [:]
  var expandedContextIDs: Set<String> = []
  @Published var contextErrors: [String: String] = [:]
  @Published var openAtLogin = false
  @Published var cliPath = ""
  @Published var ruleDrafts: [CommentRuleDraft] = []
  @Published var rulesEditing = false
  @Published var rulesInitialized = false
  @Published var ruleSample =
    "작성자 mentioned this issue in a merge request of Team / App on branch fix/example:\nDraft: fix(app): 예시 오류를 수정한다"
  @Published var rulePreview: JSONValue?
  @Published var rulesPreviewed = false
  @Published var rulesStatus = ""
  private var snapshotRevision = 0
  private var workRevision = 0
  private var boardGeneration = 0
  private var accountGeneration = 0
  private var contextRecency: [String] = []
  private var readQueue: Task<Void, Never>?
  private var readSequence = 0
  private var activeReadSequences: Set<Int> = []
  @Published private var pendingReads: [String: ReadIntent] = [:]
  public init(request: @escaping Request, openURL: @escaping (String, Bool) -> Void) {
    self.request = request
    self.openURL = openURL
  }
  var isDemo: Bool { demo != nil }
  var connectedAccounts: [ConnectedAccount] { snapshot["accounts"].array.map(ConnectedAccount.init) }
  var accounts: [ConnectedAccount] { (demo?.snapshot ?? snapshot)["accounts"].array.map(ConnectedAccount.init) }
  var notifications: [InboxNotification] {
    (demo?.snapshot ?? snapshot)["notifications"].array.map { raw in
      let item = InboxNotification(raw: raw)
      guard !isDemo, let intent = pendingReads[item.id] else { return item }
      var projection = raw.object
      projection["read"] = .bool(intent.isRead)
      return InboxNotification(raw: .object(projection))
    }
  }
  var settings: JSONValue { snapshot["settings"] }
  var online: Bool { (demo?.snapshot ?? snapshot)["online"] != .bool(false) }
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
    return isInitialInboxLoading ? .loading : .empty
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
    accounts.filter { account in
      account.hasOlder && (selectedProducts.isEmpty || selectedProducts.contains { product in
        account.provider == "gitlab" ? product == "gitlab" : product != "gitlab"
      })
    }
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
  var displayedWork: JSONValue { demo?.snapshot["work"] ?? work }
  var displayedBoard: JSONValue { demo?.board(mode: workMode, query: query) ?? board }
  var cards: [WorkCard] { displayedBoard["cards"].array.map(WorkCard.init) }
  func startDemo(_ content: NativeDemoContent? = NativeDemoContent.bundled()) {
    guard let content else {
      message = "샘플 알림을 불러오지 못했어요."
      return
    }
    demo = content
    page = .inbox
    setInboxMode(true, reset: true)
    Task { _ = try? await request("inbox-selected", [.bool(false)]) }
  }
  func endDemo() {
    demo = nil
    setInboxMode(true, reset: true)
    query = ""
    selectedProducts = []
    product = "all"
    accountFilter = "all"
    Task { _ = try? await request("inbox-selected", [.bool(page == .inbox)]) }
  }
  public func start() async {
    let hydrationRevision = snapshotRevision
    do {
      let initial = try await request("state", [])
      if snapshotRevision == hydrationRevision { applySnapshot(initial) }
      loaded = true
      _ = try await request("inbox-selected", [.bool(page == .inbox && !isDemo)])
      _ = try await request("ready", [])
    } catch {
      self.error = error.localizedDescription
      loaded = true
    }
    if let runtime = try? await request("get-runtime", []) {
      openAtLogin = runtime["openAtLogin"].bool
    }
  }
  public func receive(frame: JSONValue) {
    switch frame["event"].string {
    case "changed": applySnapshot(frame["value"])
    case "native-select":
      if let next = AppPage(rawValue: frame["value"].string) { selectPage(next) }
    case "navigation":
      let targets = frame["value"]["targets"].array
      let selected = targets.compactMap { target in
        snapshot["notifications"].array.map(InboxNotification.init).first {
          target["id"] == $0.serviceID && target["accountId"].string == $0.accountID
        }
      }.first
      navigateToUnreadInbox()
      if let item = selected {
        setInboxMode(false)
        focusedNotificationID = item.id
        collapsedProducts.remove(item.product)
        if let bundle = bundleInbox(notifications).first(where: {
          $0.items.contains { $0.id == item.id }
        }) {
          expandedBundleIDs.insert(bundle.id)
        }
        inboxNavigationRevision += 1
      }
    case "work-changed":
      workRevision += 1
      boardGeneration += 1
      work = frame["value"]
      Task { await loadBoard() }
    case "runtime-error":
      error =
        frame["value"]["message"].string.isEmpty
        ? frame["value"].string : frame["value"]["message"].string
    default: break
    }
  }
  public func navigateToUnreadInbox() {
    demo = nil
    selectPage(.inbox)
    setInboxMode(true, reset: true)
    query = ""
    product = "all"
    selectedProducts = []
    accountFilter = "all"
  }
  func setInboxMode(_ unreadOnly: Bool, reset: Bool = false) {
    guard reset || self.unreadOnly != unreadOnly else { return }
    self.unreadOnly = unreadOnly
    collapsedProducts = unreadOnly ? [] : ["jira", "gitlab", "confluence"]
    focusedNotificationID = nil
  }
  // After hydration, only the ordered Rust event stream replaces server state.
  private func applySnapshot(_ value: JSONValue) {
    guard case .array = value["accounts"], case .array = value["notifications"] else { return }
    if Set(connectedAccounts.map(\.id)) != Set(value["accounts"].array.map { $0["id"].string }) {
      accountGeneration += 1
      contexts = [:]
      contextErrors = [:]
      contextRecency = []
      expandedContextIDs = []
      pendingReads = [:]
      activeReadSequences = []
      busy.remove("read")
    }
    snapshotRevision += 1
    boardGeneration += 1
    snapshot = value
    retireAcknowledgedReadIntents()
    loaded = true
    onSnapshot?(value)
    if page == .work && !isDemo { Task { await loadBoard() } }
  }
  @discardableResult func perform(_ method: String, _ input: JSONValue? = nil, key: String? = nil)
    async -> JSONValue?
  {
    let operation = key ?? method
    guard !busy.contains(operation) else { return nil }
    busy.insert(operation)
    defer { busy.remove(operation) }
    do { return try await request(method, input.map { [$0] } ?? []) } catch {
      self.error = error.localizedDescription
      return nil
    }
  }
  func toggleWorkGroup(_ groupID: String) {
    if !collapsedWorkGroupIDs.insert(groupID).inserted {
      collapsedWorkGroupIDs.remove(groupID)
    }
  }
  func selectPage(_ next: AppPage) {
    page = next
    focusedNotificationID = nil
    guard !isDemo else { return }
    Task {
      _ = try? await request("inbox-selected", [.bool(next == .inbox)])
      if next == .work { await refreshWork() }
    }
  }
  func refresh() async {
    guard !isDemo else {
      message = "데모에서는 자동으로 샘플을 갱신하지 않아요."
      return
    }
    if page == .work { await refreshWork() } else { _ = await perform("refresh") }
  }
  func refreshWork() async {
    guard !isDemo else { return }
    let initialWorkRevision = workRevision
    if let result = await perform("work", .bool(true)) {
      if work.isNull && workRevision == initialWorkRevision { work = result }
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
      let result = try await request(
        "workboard", [.object(["mode": .string(workMode), "query": .string(query)])])
      if generation == boardGeneration {
        board = result
        let visibleIDs = Set(result["cards"].array.map { $0["id"].string })
        contexts = contexts.filter { visibleIDs.contains($0.key) }
        contextErrors = contextErrors.filter { visibleIDs.contains($0.key) }
        contextRecency.removeAll { !visibleIDs.contains($0) }
        expandedContextIDs.formIntersection(visibleIDs)
      }
    } catch { if generation == boardGeneration { self.error = error.localizedDescription } }
  }
  func markRead(_ items: [InboxNotification], read: Bool) async {
    if isDemo {
      demo?.markRead(items: items, read: read)
      return
    }
    guard !items.isEmpty else { return }
    let generation = accountGeneration
    readSequence += 1
    let sequence = readSequence
    var intents = pendingReads
    for item in items { intents[item.id] = ReadIntent(sequence: sequence, isRead: read) }
    pendingReads = intents
    activeReadSequences.insert(sequence)
    busy.insert("read")
    let previous = readQueue
    let task = Task { @MainActor [weak self] in
      await previous?.value
      guard let self = self, generation == self.accountGeneration else { return }
      defer {
        self.activeReadSequences.remove(sequence)
        if self.activeReadSequences.isEmpty { self.busy.remove("read") }
      }
      for account in Set(items.map(\.accountID)) {
        let accountItems = items.filter { $0.accountID == account }
        for offset in stride(from: 0, to: accountItems.count, by: 1000) {
          guard generation == self.accountGeneration else { return }
          let batch = Array(accountItems[offset..<min(offset + 1000, accountItems.count)])
          let keys = batch.map(\.id)
          var intents = self.pendingReads
          for key in keys where intents[key]?.sequence == sequence {
            intents[key]?.startedAtRevision = self.snapshotRevision
          }
          self.pendingReads = intents
          do {
            _ = try await self.request(
              "read",
              [
                .object([
                  "accountId": .string(account),
                  "ids": .array(batch.map(\.serviceID)),
                  "read": .bool(read),
                ])
              ])
            guard generation == self.accountGeneration else { return }
            self.completeReadIntent(keys, sequence: sequence, succeeded: true)
          } catch {
            guard generation == self.accountGeneration else { return }
            self.completeReadIntent(keys, sequence: sequence, succeeded: false)
            self.error = error.localizedDescription
          }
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
    let authoritativeReads = snapshot["notifications"].array.reduce(into: [String: Bool]()) {
      let item = InboxNotification(raw: $1)
      $0[item.id] = item.isRead
    }
    // FFI events are polled independently of request completion. Keep successful
    // intents until a later ordered snapshot acknowledges them, avoiding flicker.
    pendingReads = pendingReads.filter { key, intent in
      guard intent.requestSucceeded, let started = intent.startedAtRevision,
        snapshotRevision > started else { return true }
      return authoritativeReads[key].map { $0 != intent.isRead } ?? false
    }
  }
  func open(_ item: InboxNotification, original: Bool = false, background: Bool = false) async {
    if let demo {
      message = "샘플 알림이에요. 계정을 연결하면 원래 문서나 이슈를 열 수 있어요."
      if demo.snapshot["settings"]["markAsReadOnOpen"].bool && !item.isRead {
        await markRead([item], read: true)
      }
      return
    }
    let target = original ? item.url : item.destination
    guard !target.isEmpty else {
      error = "이 알림에는 열 수 있는 링크가 없어요."
      return
    }
    let generation = accountGeneration
    do {
      _ = try await request("open", [.string(target), .object(["background": .bool(background)])])
      guard generation == accountGeneration else { return }
      if settings["markAsReadOnOpen"].bool && !item.isRead { await markRead([item], read: true) }
    } catch { if generation == accountGeneration { self.error = error.localizedDescription } }
  }
  func handleInboxKey(_ key: String, background: Bool) -> Bool {
    guard page == .inbox else { return false }
    let rows = inboxRows(
      notifications: visibleNotifications, accounts: accounts,
      collapsedProducts: collapsedProducts, expandedBundleIDs: expandedBundleIDs
    ).filter { row in
      switch row {
      case .notification, .bundleHeader: return true
      case .productHeader, .accountHeader: return false
      }
    }
    guard !rows.isEmpty else { return false }
    let current = rows.firstIndex { $0.id == focusedNotificationID }
    if key == "j" || key == "down" || key == "k" || key == "up" {
      let next: Int
      if let index = current {
        next = min(max(index + ((key == "j" || key == "down") ? 1 : -1), 0), rows.count - 1)
      } else {
        next = 0
      }
      focusedNotificationID = rows[next].id
      return true
    }
    guard let index = current else { return false }
    if key == "enter" {
      switch rows[index] {
      case .bundleHeader(let bundle):
        if expandedBundleIDs.contains(bundle.id) {
          expandedBundleIDs.remove(bundle.id)
        } else {
          expandedBundleIDs.insert(bundle.id)
        }
      case .notification(let item): Task { await open(item, background: background) }
      default: return false
      }
      return true
    }
    if key == "e" {
      let items: [InboxNotification]
      switch rows[index] {
      case .bundleHeader(let bundle): items = bundle.items
      case .notification(let item): items = [item]
      default: return false
      }
      Task { await markRead(items, read: true) }
      return true
    }
    return false
  }
  func updateSetting(_ key: String, _ value: Bool) async {
    _ = await perform("settings", .object([key: .bool(value)]), key: "setting-" + key)
  }
  func saveRules(_ rules: [CommentRuleDraft]) async -> Bool {
    await perform(
      "settings", .object(["notificationRules": .array(rules.map(\.value))]), key: "rules") != nil
  }
  func previewRules(_ rules: [CommentRuleDraft], text: String) async -> JSONValue? {
    await perform(
      "comment-rules-preview",
      .object(["rules": .array(rules.map(\.value)), "text": .string(text)]), key: "rules")
  }
  func defaultRules() async -> [CommentRuleDraft]? {
    guard let result = await perform("default-comment-rules") else { return nil }
    return result.array.map(CommentRuleDraft.init)
  }
  func loadContext(_ card: WorkCard, refresh: Bool = false) async {
    guard !isDemo else { return }
    guard !card.key.isEmpty else { return }
    let operation = "context-" + card.id
    guard !busy.contains(operation) else { return }
    busy.insert(operation)
    contextErrors[card.id] = nil
    defer { busy.remove(operation) }
    let generation = accountGeneration
    do {
      let result = try await request(
        "full-context",
        [
          .object([
            "key": .string(card.key), "site": .string(URL(string: card.url)?.host ?? ""),
            "accountId": contextAccountID(card), "refresh": .bool(refresh),
          ])
        ])
      if generation == accountGeneration {
        contexts[card.id] = result
        retainRecentContext(card.id)
      }
    } catch {
      if generation == accountGeneration {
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
  func connectAccount(_ credentials: JSONValue) async throws {
    _ = try await request("account-add", [credentials])
    navigateToUnreadInbox()
  }
  func dialogChanged(_ open: Bool) { Task { _ = try? await request("dialog", [.bool(open)]) } }
}

func productName(_ key: String) -> String {
  ["jira": "Jira", "gitlab": "GitLab", "confluence": "Confluence"][key] ?? key
}
func parsedNotificationDate(_ value: String) -> Date? {
  let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
  let wholeSeconds = Date.ISO8601FormatStyle(includingFractionalSeconds: false)
  return (try? fractional.parse(value)) ?? (try? wholeSeconds.parse(value))
}

func formattedDate(_ value: String) -> String {
  guard let date = parsedNotificationDate(value) else { return value }
  return date.formatted(date: .abbreviated, time: .shortened)
}

struct InboxBundle: Identifiable {
  let items: [InboxNotification]
  let identity: String
  var id: String {
    items.count > 1 ? "bundle:" + (items.last?.id ?? identity) : (items.first?.id ?? identity)
  }
  var isRead: Bool { items.allSatisfy(\.isRead) }
  var timestamp: String { items.first?.timestamp ?? "" }
  var description: String {
    guard let newest = items.first else { return "" }
    let actor = newest.raw["actorName"].string
    if newest.product == "confluence" {
      let space = URL(string: newest.url)?.path.components(separatedBy: "/").dropFirst(3).first ?? ""
      var pages: [String] = []
      for item in items {
        let title = item.raw["subjectTitle"].string
        if !title.isEmpty && !pages.contains(title) { pages.append(title) }
      }
      return "\(space), \(pages.isEmpty ? "각 페이지를 펼쳐서 확인하세요" : pages.joined(separator: ", "))"
    }
    let subject = newest.raw["subjectTitle"].string
    return "\(actor), \(subject.isEmpty ? "연속된 댓글 알림" : subject)"
  }
  var title: String {
    guard let newest = items.first else { return "" }
    if newest.product == "confluence" {
      return "\(newest.raw["actorName"].string), 페이지 업데이트 \(items.count)개"
    }
    let key = URL(string: newest.url)?.path.components(separatedBy: "/").last ?? ""
    return "\(key), 댓글 \(items.count)개"
  }
}
func bundleInbox(_ items: [InboxNotification]) -> [InboxBundle] {
  struct Window {
    var items: [InboxNotification]
    let identity: String
    let start: Date
    var newest: Date
  }
  func identity(_ item: InboxNotification) -> (String, TimeInterval)? {
    let actor = item.raw["actorName"].string.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !actor.isEmpty, let url = URLComponents(string: item.url), url.scheme == "https",
      let host = url.host
    else { return nil }
    let scope: String
    let duration: TimeInterval
    if item.product == "jira",
      item.title.range(
        of: "댓글을 추가했습니다|commented on|added a comment",
        options: [.regularExpression, .caseInsensitive]) != nil,
      url.path.range(
        of: "^/browse/[A-Z][A-Z0-9_]*-[0-9]+/?$", options: [.regularExpression, .caseInsensitive])
        != nil,
      url.queryItems?.contains(where: { $0.name == "focusedCommentId" && !($0.value ?? "").isEmpty }
      ) == true
    {
      scope = url.path.uppercased()
      duration = 30
    } else if item.product == "confluence",
      item.title.range(
        of: "페이지를 업데이트했습니다|updated (?:a |the )?page|page updated",
        options: [.regularExpression, .caseInsensitive]) != nil, url.user == nil,
      url.password == nil,
      url.path.range(of: "^/wiki/spaces/[^/]+/pages/[0-9]+(?:/|$)", options: .regularExpression)
        != nil
    {
      scope = url.path.components(separatedBy: "/")[3]
      duration = 120
    } else {
      return nil
    }
    let keys = [
      item.accountID, host, String(url.port ?? 443), scope, actor, item.raw["eventType"].string,
      item.raw["category"].string, item.product == "jira" ? item.title : "page-update",
    ]
    return (JSONValue.array(keys.map(JSONValue.string)).pretty, duration)
  }
  let chronological = items.map { (item: $0, date: parsedNotificationDate($0.timestamp)) }
    .sorted { ($0.date ?? .distantPast) < ($1.date ?? .distantPast) }
  var windows: [Window] = []
  var latest: [String: Int] = [:]
  for entry in chronological {
    let item = entry.item
    guard let (key, duration) = identity(item), let time = entry.date else {
      windows.append(
        Window(
          items: [item], identity: item.id, start: .distantPast, newest: entry.date ?? .distantPast)
      )
      continue
    }
    if let index = latest[key], time.timeIntervalSince(windows[index].start) <= duration {
      windows[index].items.append(item)
      windows[index].newest = time
    } else {
      latest[key] = windows.count
      windows.append(Window(items: [item], identity: key, start: time, newest: time))
    }
  }
  return windows.sorted { $0.newest > $1.newest }
    .map { InboxBundle(items: $0.items.reversed(), identity: $0.identity) }
}

// A flat projection lets the scrolling container create individual rows lazily.
enum InboxRow: Identifiable {
  case productHeader(product: String, count: Int)
  case accountHeader(product: String, account: ConnectedAccount)
  case bundleHeader(InboxBundle)
  case notification(InboxNotification)

  var id: String {
    switch self {
    case .productHeader(let product, _): return "product:" + product
    case .accountHeader(let product, let account): return "account:" + product + ":" + account.id
    case .bundleHeader(let bundle): return bundle.id
    case .notification(let item): return item.id
    }
  }
}

func inboxRows(
  notifications: [InboxNotification], accounts: [ConnectedAccount],
  collapsedProducts: Set<String>, expandedBundleIDs: Set<String>
) -> [InboxRow] {
  let accountCounts = Dictionary(grouping: accounts, by: \.provider).mapValues { $0.count }
  var rows: [InboxRow] = []
  for product in ["jira", "gitlab", "confluence"] {
    let productItems = notifications.filter { $0.product == product }
    guard !productItems.isEmpty else { continue }
    rows.append(.productHeader(product: product, count: productItems.count))
    guard !collapsedProducts.contains(product) else { continue }
    for account in accounts {
      let members = productItems.filter { $0.accountID == account.id }
      guard !members.isEmpty else { continue }
      if accountCounts[account.provider, default: 0] > 1 {
        rows.append(.accountHeader(product: product, account: account))
      }
      for bundle in bundleInbox(members) {
        if bundle.items.count == 1, let item = bundle.items.first {
          rows.append(.notification(item))
        } else {
          rows.append(.bundleHeader(bundle))
          if expandedBundleIDs.contains(bundle.id) {
            rows.append(contentsOf: bundle.items.map(InboxRow.notification))
          }
        }
      }
    }
  }
  return rows
}
