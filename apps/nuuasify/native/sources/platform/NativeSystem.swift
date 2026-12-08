import AppKit
import ServiceManagement
import UserNotifications

/// OS integration only. Service policy and notification contents remain in Rust.
@MainActor final class NativeSystem: NSObject, UNUserNotificationCenterDelegate {
  static func afterClosing(
    _ core: CoreBridge, completion: @escaping @MainActor @Sendable () -> Void
  ) {
    core.close {
      // terminateLater runs AppKit's modal loop, which does not service Swift
      // MainActor tasks or the main dispatch queue. Schedule the reply in that
      // run-loop mode after the background Rust shutdown has finished.
      RunLoop.main.perform(inModes: [.common, .modalPanel, .eventTracking, .default]) {
        MainActor.assumeIsolated { completion() }
      }
      CFRunLoopWakeUp(CFRunLoopGetMain())
    }
  }

  let testDirectory: URL?
  var onNotification: ((JSONValue) -> Void)?
  private let center = UNUserNotificationCenter.current()
  private var observers: [NSObjectProtocol] = []
  private var distributedObserver: NSObjectProtocol?
  private let logQueue = DispatchQueue(label: "com.doohyun.nudge.notification-log")

  init(testDirectory: URL?) {
    self.testDirectory = testDirectory
    super.init()
    if testDirectory == nil { center.delegate = self }
  }

  func observeSession(_ action: @escaping () -> Void) {
    let workspace = NSWorkspace.shared.notificationCenter
    observers.append(
      workspace.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) {
        _ in action()
      })
    distributedObserver = DistributedNotificationCenter.default().addObserver(
      forName: NSNotification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main
    ) { _ in action() }
  }

  func stop() {
    observers.forEach { NSWorkspace.shared.notificationCenter.removeObserver($0) }
    observers.removeAll()
    if let distributedObserver {
      DistributedNotificationCenter.default().removeObserver(distributedObserver)
    }
    distributedObserver = nil
    if center.delegate === self { center.delegate = nil }
    onNotification = nil
  }

  func openHTTPS(_ text: String, background: Bool) async throws {
    guard let url = URL(string: text), url.scheme?.lowercased() == "https",
      url.host?.isEmpty == false,
      url.user == nil, url.password == nil
    else { throw NativeError.message("HTTPS 링크만 열 수 있어요.") }
    if let testDirectory {
      guard ProcessInfo.processInfo.environment["NUUASIFY_TEST_EXTERNAL_OPENER"] == "record" else {
        throw NativeError.message("테스트에서는 외부 링크를 열지 않아요.")
      }
      let line =
        try JSONSerialization.data(withJSONObject: ["url": text, "background": background])
        + Data([10])
      let path = testDirectory.appendingPathComponent("external-links.jsonl")
      if !FileManager.default.fileExists(atPath: path.path) {
        FileManager.default.createFile(
          atPath: path.path, contents: nil, attributes: [.posixPermissions: 0o600])
      }
      let file = try FileHandle(forWritingTo: path)
      defer { try? file.close() }
      try file.seekToEnd()
      try file.write(contentsOf: line)
      return
    }
    let workspace = NSWorkspace.shared
    try await NativeLinkRouting.open(url, background: background, runningFigmaApplication: {
      NSRunningApplication.runningApplications(withBundleIdentifier: "com.figma.Desktop")
        .first { !$0.isTerminated && $0.isFinishedLaunching }?.bundleURL
    }, openURL: { destination, application in
      let configuration = NSWorkspace.OpenConfiguration()
      configuration.activates = !background
      do {
        if let application {
          _ = try await workspace.open([destination], withApplicationAt: application, configuration: configuration)
        } else {
          _ = try await workspace.open(destination, configuration: configuration)
        }
      } catch {
        throw NativeError.message("링크를 열지 못했어요.")
      }
    })
  }

  func openNotificationSettings() throws {
    guard testDirectory == nil else { throw NativeError.message("테스트에서는 시스템 설정을 열지 않아요.") }
    guard
      let url = URL(
        string:
          "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.doohyun.nudge"
      ), NSWorkspace.shared.open(url)
    else {
      throw NativeError.message("알림 설정을 열지 못했어요.")
    }
  }

  func enableNotifications() async throws -> JSONValue {
    guard testDirectory == nil else { throw NativeError.message("테스트에서는 알림 권한을 변경하지 않아요.") }
    _ = try await center.requestAuthorization(options: [.alert, .sound, .badge])
    let settings = await center.notificationSettings()
    let status: String
    switch settings.authorizationStatus {
    case .notDetermined: status = "not-determined"
    case .denied: status = "denied"
    case .authorized: status = "authorized"
    case .provisional: status = "provisional"
    case .ephemeral: status = "ephemeral"
    @unknown default: status = "unknown"
    }
    let opensSettings =
      settings.authorizationStatus == .denied || settings.authorizationStatus == .notDetermined
    if opensSettings { try openNotificationSettings() }
    return try JSONValue(any: ["status": status, "openedSettings": opensSettings])
  }

  func notify(body: String, targets: JSONValue, automation: Bool = false) async throws -> JSONValue {
    guard testDirectory == nil else {
      return try JSONValue(any: ["requested": false, "testMode": true])
    }
    record(stage: "requested")
    let content = UNMutableNotificationContent()
    content.title = "nuuasify"
    content.body = body
    content.sound = .default
    content.userInfo = ["targets": targets.foundationValue, "automation": automation]
    do {
      try await center.add(
        UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
      record(stage: "accepted")
      return try JSONValue(any: ["requested": true, "accepted": true])
    } catch {
      record(stage: "rejected", code: (error as NSError).code)
      throw NativeError.message("macOS가 알림 요청을 거절했어요. 시스템 알림 설정을 확인해 주세요.")
    }
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .list, .sound])
    Task { @MainActor [weak self] in self?.record(stage: "foreground_requested") }
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    let targets = response.notification.request.content.userInfo["targets"] ?? []
    let payload = try? JSONValue(any: ["targets": targets, "automation": response.notification.request.content.userInfo["automation"] as? Bool ?? false])
    Task { @MainActor [weak self] in
      self?.record(stage: "tapped")
      if let payload { self?.onNotification?(payload) }
    }
    completionHandler()
  }

  private func record(stage: String, code: Int? = nil) {
    let directory =
      testDirectory?.appendingPathComponent("logs", isDirectory: true)
      ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(
        "Library/Logs/com.doohyun.nudge", isDirectory: true)
    logQueue.async {
      // Never record server/account/body text in the OS diagnostic log.
      var entry: [String: Any] = ["timeMs": Date().timeIntervalSince1970 * 1000, "stage": stage]
      if let code { entry["code"] = code }
      guard let data = try? JSONSerialization.data(withJSONObject: entry) else { return }
      do {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let path = directory.appendingPathComponent("desktop-notifications.log")
        if let size = try? path.resourceValues(forKeys: [.fileSizeKey]).fileSize,
          size + data.count + 1 > 64 * 1024
        {
          let previous = directory.appendingPathComponent("desktop-notifications.previous.log")
          try? FileManager.default.removeItem(at: previous)
          try FileManager.default.moveItem(at: path, to: previous)
        }
        if !FileManager.default.fileExists(atPath: path.path) {
          FileManager.default.createFile(
            atPath: path.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        let file = try FileHandle(forWritingTo: path)
        defer { try? file.close() }
        try file.seekToEnd()
        try file.write(contentsOf: data + Data([10]))
      } catch { fputs("nuuasify: notification diagnostic unavailable\n", stderr) }
    }
  }

  private var agentURL: URL {
    FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(
      "Library/LaunchAgents/nuuasify.plist")
  }
  func loginEnabled() -> Bool {
    guard testDirectory == nil else { return false }
    let legacy = FileManager.default.fileExists(atPath: agentURL.path)
    if #available(macOS 13, *) { return SMAppService.mainApp.status == .enabled || legacy }
    return legacy
  }

  func setLoginEnabled(_ enabled: Bool) throws -> Bool {
    guard testDirectory == nil else { throw NativeError.message("테스트에서는 자동 실행을 변경하지 않아요.") }
    let legacy = FileManager.default.fileExists(atPath: agentURL.path)
    if enabled && loginEnabled() { return true }
    if #available(macOS 13, *) {
      if enabled {
        if SMAppService.mainApp.status == .requiresApproval {
          throw NativeError.message("macOS 로그인 항목 설정에서 nuuasify 실행을 허용해 주세요.")
        }
        try SMAppService.mainApp.register()
      } else if SMAppService.mainApp.status == .enabled
        || SMAppService.mainApp.status == .requiresApproval
      {
        try SMAppService.mainApp.unregister()
      }
    } else if enabled {
      guard let executable = Bundle.main.executableURL else {
        throw NativeError.message("앱 실행 경로를 찾지 못했어요.")
      }
      let value: [String: Any] = [
        "Label": "nuuasify", "ProgramArguments": [executable.path, "--background"],
        "RunAtLoad": true, "AssociatedBundleIdentifiers": ["com.doohyun.nudge"],
      ]
      try FileManager.default.createDirectory(
        at: agentURL.deletingLastPathComponent(), withIntermediateDirectories: true)
      try PropertyListSerialization.data(fromPropertyList: value, format: .xml, options: 0).write(
        to: agentURL, options: .atomic)
    }
    if !enabled && legacy { try FileManager.default.removeItem(at: agentURL) }
    guard loginEnabled() == enabled else {
      throw NativeError.message("자동 실행 설정을 바꾸지 못했어요. macOS 로그인 항목 설정을 확인해 주세요.")
    }
    return enabled
  }
}
