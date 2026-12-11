import Combine
import Foundation

@MainActor final class SettingsStore: ObservableObject {
  private let session: NativeSession
  private let operations: NativeOperations
  private var observations: [AnyCancellable] = []
  @Published var openAtLogin = false
  @Published var cliPath = ""
  @Published private var updatingSettings: Set<String> = []

  init(session: NativeSession, operations: NativeOperations) {
    self.session = session
    self.operations = operations
    observations = [session.objectWillChange, operations.objectWillChange].map { publisher in
      publisher.sink { [weak self] _ in self?.objectWillChange.send() }
    }
  }

  var isUpdatingLogin: Bool { operations.busy.contains("login") }
  var isInstallingCLI: Bool { operations.busy.contains("install-cli") }
  func value(for key: String, default defaultValue: Bool = false) -> Bool {
    let value = session.settings[key]
    return value.isNull ? defaultValue : value.bool
  }
  func isUpdating(_ key: String) -> Bool {
    updatingSettings.contains(key) || operations.busy.contains("setting-" + key)
  }

  func updateSetting(_ key: String, _ value: Bool) async {
    guard !isUpdating(key) else { return }
    updatingSettings.insert(key)
    defer { updatingSettings.remove(key) }
    switch SettingUpdatePlan(key: key, value: value) {
    case .enableNotificationsThenSave:
      guard await operations.perform("notification-enable") != nil else { return }
    case .save: break
    }
    _ = await operations.perform("settings", .object([key: .bool(value)]), key: "setting-" + key)
  }

  var figmaCommentAliases: String { session.settings["figmaCommentAliases"].string }
  var isUpdatingFigmaCommentAliases: Bool { operations.busy.contains("setting-figma-comment-aliases") }

  func saveFigmaCommentAliases(_ aliases: String) async -> Bool {
    guard !isUpdatingFigmaCommentAliases else { return false }
    return await operations.perform(
      "settings", .object(["figmaCommentAliases": .string(aliases)]),
      key: "setting-figma-comment-aliases") != nil
  }

  func isBannerEnabled(_ kind: DesktopBannerKind) -> Bool {
    session.settings[DesktopBannerKind.setting][kind.rawValue].bool
  }

  func isUpdatingBanner(_ kind: DesktopBannerKind) -> Bool {
    operations.busy.contains(kind.operationKey)
  }

  func setBanner(_ kind: DesktopBannerKind, enabled: Bool) async {
    _ = await operations.perform(
      "settings", .object([DesktopBannerKind.setting: .object([kind.rawValue: .bool(enabled)])]),
      key: kind.operationKey)
  }

  func setOpenAtLogin(_ enabled: Bool) async {
    if await operations.perform("login", .bool(enabled)) != nil { openAtLogin = enabled }
  }

  func testNotification() async {
    if await operations.perform("test-notification") != nil {
      operations.message = "테스트 알림을 요청했어요. macOS 알림 설정과 배너를 확인하세요."
    }
  }

  func openNotificationSettings() async {
    _ = await operations.perform("notification-settings")
  }

  func installCLI() async {
    if let result = await operations.perform("install-cli") {
      cliPath = result["path"].string.isEmpty ? result.string : result["path"].string
      operations.message = "CLI를 설치했어요. 새 터미널에서 nuuasify doctor로 확인하세요."
    }
  }
}
