import Combine
import Foundation

enum CommentRuleSection: Hashable {
  case card(UUID), display(UUID), advanced(UUID), help, defaults
  var draftID: UUID? {
    switch self {
    case .card(let id), .display(let id), .advanced(let id): return id
    case .help, .defaults: return nil
    }
  }
}

enum CommentRuleFocus: Hashable {
  case name(UUID), summary(UUID), add
}

struct CommentRuleFocusRequest: Equatable {
  let id = UUID()
  let target: CommentRuleFocus
}

@MainActor final class CommentRulesStore: ObservableObject {
  private let session: NativeSession
  private let operations: NativeOperations
  private var observations: [AnyCancellable] = []
  private var isInitialized = false
  private static let maximumRules = 20
  @Published var drafts: [CommentRuleDraft] = []
  @Published private(set) var isEditing = false
  @Published private(set) var expandedSections: Set<CommentRuleSection> = []
  @Published private(set) var focusRequest: CommentRuleFocusRequest?
  @Published var sample =
    "작성자 mentioned this issue in a merge request of Team / App on branch fix/example:\nDraft: fix(app): 예시 오류를 수정한다"
  @Published private(set) var preview: JSONValue?
  @Published private(set) var hasPreview = false
  @Published private(set) var status = ""

  init(session: NativeSession, operations: NativeOperations) {
    self.session = session
    self.operations = operations
    observations = [session.objectWillChange, operations.objectWillChange].map { publisher in
      publisher.sink { [weak self] _ in self?.objectWillChange.send() }
    }
  }

  var savedRules: [JSONValue] { session.settings["notificationRules"].array }
  var enabledSavedRuleCount: Int { savedRules.filter { $0["enabled"] != .bool(false) }.count }
  var canAddRule: Bool { drafts.count < Self.maximumRules }
  var isBusy: Bool { operations.busy.contains("rules") }
  var previewPresentation: CommentRulePreview? {
    guard let preview, !preview.isNull else { return nil }
    return CommentRulePreview(raw: preview)
  }

  func openEditor() {
    if !isInitialized {
      drafts = savedRules.map(CommentRuleDraft.init)
      isInitialized = true
    }
    isEditing = true
  }

  func toggleEditor() {
    guard !isBusy else { return }
    if isEditing { isEditing = false } else { openEditor() }
  }

  func addRule() {
    guard canAddRule, !isBusy,
      let number = (1...Self.maximumRules).first(where: { number in
        !drafts.contains { $0.ruleID == "rule-\(number)" }
      }) else { return }
    let draft = CommentRuleDraft(.object([
      "id": .string("rule-\(number)"), "name": .string("새 규칙"),
      "enabled": .bool(false), "pattern": .string("(?<actor>.+)"), "flags": .string("s"),
      "titleTemplate": .string("${actor}"), "descriptionTemplate": .string(""),
    ]))
    drafts.append(draft)
    expandedSections.insert(.card(draft.id))
    focusRequest = CommentRuleFocusRequest(target: .name(draft.id))
  }

  func moveRule(_ id: UUID, by direction: Int) {
    guard !isBusy, [-1, 1].contains(direction), let index = drafts.firstIndex(where: { $0.id == id }),
      drafts.indices.contains(index + direction)
    else { return }
    drafts.swapAt(index, index + direction)
    expandedSections.insert(.card(id))
    focusRequest = CommentRuleFocusRequest(target: .summary(id))
  }

  func removeRule(_ id: UUID) {
    guard !isBusy, let index = drafts.firstIndex(where: { $0.id == id }) else { return }
    drafts.remove(at: index)
    expandedSections = expandedSections.filter { $0.draftID != id }
    if drafts.isEmpty {
      focusRequest = CommentRuleFocusRequest(target: .add)
    } else {
      let nextID = drafts[min(index, drafts.count - 1)].id
      expandedSections.insert(.card(nextID))
      focusRequest = CommentRuleFocusRequest(target: .summary(nextID))
    }
  }

  func isExpanded(_ section: CommentRuleSection) -> Bool { expandedSections.contains(section) }

  func setExpanded(_ expanded: Bool, for section: CommentRuleSection) {
    guard !isBusy, section.draftID.map({ id in drafts.contains { $0.id == id } }) ?? true else { return }
    if expanded { expandedSections.insert(section) } else { expandedSections.remove(section) }
  }

  func consumeFocusRequest(_ id: UUID) {
    if focusRequest?.id == id { focusRequest = nil }
  }

  private func replaceDrafts(_ values: [JSONValue]) {
    drafts = values.map(CommentRuleDraft.init)
    expandedSections = []
    focusRequest = nil
  }

  @discardableResult func saveRules() async -> Bool {
    guard await operations.perform("settings",
      .object(["notificationRules": .array(drafts.map(\.value))]), key: "rules") != nil
    else { return false }
    status = "규칙을 저장했어요."
    return true
  }

  func previewDrafts() async {
    if let result = await operations.perform("comment-rules-preview",
      .object(["rules": .array(drafts.map(\.value)), "text": .string(sample)]), key: "rules") {
      preview = result["result"]
      hasPreview = true
      status = "미리보기를 확인했어요."
    }
  }

  func resetDrafts() async {
    if let defaults = await operations.perform("default-comment-rules") {
      replaceDrafts(defaults.array)
      hasPreview = false
      status = "기본 규칙을 불러왔어요. 적용하려면 저장하세요."
    }
  }

  func discardDrafts() {
    guard !isBusy else { return }
    replaceDrafts(savedRules)
    hasPreview = false
    status = "편집 내용을 취소했어요."
  }
}
