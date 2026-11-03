import Combine
import Foundation

@MainActor final class CommentRulesStore: ObservableObject {
  private let session: NativeSession
  private let operations: NativeOperations
  private var observations: [AnyCancellable] = []
  private var isInitialized = false
  private static let maximumRules = 20
  @Published var drafts: [CommentRuleDraft] = []
  @Published private(set) var isEditing = false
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
    if isEditing { isEditing = false } else { openEditor() }
  }

  func addRule() {
    guard canAddRule, !isBusy else { return }
    drafts.append(CommentRuleDraft(.object([
      "id": .string("rule-" + UUID().uuidString.lowercased()), "name": .string("새 규칙"),
      "enabled": .bool(true), "pattern": .string(""),
      "titleTemplate": .string("${actor}님이 이 티켓을 언급했습니다"),
    ])))
  }

  func moveRule(_ id: UUID, by direction: Int) {
    guard !isBusy, let index = drafts.firstIndex(where: { $0.id == id }),
      drafts.indices.contains(index + direction)
    else { return }
    drafts.swapAt(index, index + direction)
  }

  func removeRule(_ id: UUID) {
    guard !isBusy else { return }
    drafts.removeAll { $0.id == id }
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
      drafts = defaults.array.map(CommentRuleDraft.init)
      hasPreview = false
      status = "기본 규칙을 불러왔어요. 적용하려면 저장하세요."
    }
  }

  func discardDrafts() {
    guard !isBusy else { return }
    drafts = savedRules.map(CommentRuleDraft.init)
    hasPreview = false
    status = "편집 내용을 취소했어요."
  }
}
