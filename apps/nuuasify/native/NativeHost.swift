import AppKit
import Network
import SwiftUI

private final class MenuPanel: NSPanel {
  var onCancel: (() -> Void)?
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { true }
  override func cancelOperation(_ sender: Any?) { onCancel?() }
}

@MainActor final class NativeHost: NSObject, NSApplicationDelegate, NSWindowDelegate {
  private let arguments: [String]
  private var core: CoreBridge?
  private var store: AppStore?
  private var system: NativeSystem?
  private var panel: MenuPanel?
  private var statusItem: NSStatusItem?
  private let trayImages = NativeTrayImages()
  private var keepItem: NSMenuItem?
  private var loginItem: NSMenuItem?
  private var snapshot = JSONValue.null
  private var keepOpen = false
  private var dialogOpen = false
  private var requested = false
  private var closing = false
  private var showRevision = 0
  private var blurGraceUntil = Date.distantPast
  private var testDirectory: URL?
  private var network: NWPathMonitor?
  private var signalSources: [DispatchSourceSignal] = []
  private var startupTask: Task<Void, Never>?
  private var terminationStarted = false
  private var showPending = false

  init(arguments: [String]) {
    self.arguments = arguments
    super.init()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    startupTask = Task { [weak self] in
      guard let self else { return }
      do { try await launch() } catch {
        fputs("nuuasify: \(error.localizedDescription)\n", stderr)
        if arguments.contains("--native-smoke") { exit(1) }
        let alert = NSAlert()
        alert.messageText = "nuuasify를 시작하지 못했어요."
        alert.informativeText = error.localizedDescription
        alert.runModal()
        NSApp.terminate(nil)
      }
    }
  }

  private func launch() async throws {
    let environment = ProcessInfo.processInfo.environment
    var config: [String: Any] = [:]
    let directory = environment["NUUASIFY_TEST_USER_DATA"]
    let script = environment["NUUASIFY_TEST_SCRIPT"]
    if directory != nil || script != nil || arguments.contains("--native-smoke") {
      guard let directory, directory.hasPrefix("/"), let script, script.hasPrefix("/"),
        let fixture = environment["NUUASIFY_TEST_FIXTURE"], fixture.hasPrefix("/"),
        FileManager.default.fileExists(atPath: script),
        FileManager.default.fileExists(atPath: fixture)
      else {
        throw NativeError.message("합성 테스트에는 절대 경로의 프로필, 스크립트와 fixture가 필요해요.")
      }
      testDirectory = URL(fileURLWithPath: directory, isDirectory: true)
      config = ["testProfile": ["directory": directory, "fixturePath": fixture]]
    } else if let identifier = Bundle.main.bundleIdentifier {
      // A second host must not start another poller against the same profile.
      let other = NSRunningApplication.runningApplications(withBundleIdentifier: identifier).first {
        $0.processIdentifier != ProcessInfo.processInfo.processIdentifier
      }
      if let other {
        if !arguments.contains("--background") {
          // Activation alone does not reveal an already hidden
          // accessory panel. Use the existing authenticated socket.
          _ = await Task.detached(priority: .userInitiated) {
            let argument = strdup("show")
            defer { free(argument) }
            var pointer = UnsafePointer<CChar>(argument)
            return withUnsafePointer(to: &pointer) { nuuasify_core_cli(1, $0) }
          }.value
          other.activate(options: [.activateIgnoringOtherApps])
        }
        NSApp.terminate(nil)
        return
      }
    }
    let created = try await Task.detached(priority: .userInitiated) {
      try CoreBridge(config: config)
    }.value
    guard !closing else {
      created.close()
      return
    }
    core = created
    let system = NativeSystem(testDirectory: testDirectory)
    self.system = system
    let store = AppStore(
      request: { [weak self] method, args in
        guard let self else { throw NativeError.message("앱이 종료 중이에요.") }
        return try await self.request(method, args: args)
      },
      openURL: { [weak self] url, background in
        self?.openLink(url, background: background)
      })
    self.store = store
    store.onSnapshot = { [weak self] value in self?.applySnapshot(value) }
    system.onNotification = { [weak self] value in
      self?.store?.receive(frame: .object(["event": .string("navigation"), "value": value]))
      self?.show(preserveNavigation: true)
    }
    createApplicationMenu()
    createPanel(store: store)
    createStatusItem()
    created.startEvents { [weak self] frames in
      Task { @MainActor in
        guard let self, !self.closing else { return }
        for frame in frames { self.receive(frame) }
      }
    }
    system.observeSession { [weak self] in self?.refreshAfterWake() }
    observeNetwork()
    installSignals()
    await store.start()
    if !arguments.contains("--background") && !Self.openedAtLogin { show() }
    if arguments.contains("--native-smoke") { await runSmoke() }
  }

  private func createPanel(store: AppStore) {
    let panel = MenuPanel(
      contentRect: NSRect(x: 0, y: 0, width: 500, height: 400), styleMask: [.borderless],
      backing: .buffered, defer: false)
    panel.delegate = self
    panel.isReleasedWhenClosed = false
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    panel.hidesOnDeactivate = false
    panel.isMovable = false
    panel.onCancel = { [weak self] in
      if self?.dialogOpen == true {
        NotificationCenter.default.post(name: .nativeCancelDialog, object: nil)
      } else { self?.hide() }
    }
    let hosting = NSHostingView(rootView: RootView(store: store))
    hosting.wantsLayer = true
    hosting.layer?.cornerRadius = 9
    hosting.layer?.masksToBounds = true
    panel.contentView = hosting
    panel.setContentSize(NSSize(width: 500, height: 400))
    self.panel = panel
  }

  private func createApplicationMenu() {
    let menu = NSMenu()
    let application = NSMenuItem()
    application.submenu = NSMenu(title: "nuuasify")
    let quit = application.submenu?.addItem(
      withTitle: "nuuasify 종료", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    quit?.target = NSApp
    menu.addItem(application)
    // AppKit's responder chain provides native editing and IME behavior;
    // SwiftUI text fields need these menu equivalents in an accessory app.
    let edit = NSMenuItem(title: "편집", action: nil, keyEquivalent: "")
    edit.submenu = NSMenu(title: "편집")
    for (title, action, key) in [
      ("실행 취소", "undo:", "z"), ("다시 실행", "redo:", "Z"), ("잘라내기", "cut:", "x"), ("복사", "copy:", "c"),
      ("붙여넣기", "paste:", "v"), ("전체 선택", "selectAll:", "a"),
    ] {
      edit.submenu?.addItem(withTitle: title, action: Selector(action), keyEquivalent: key)
    }
    menu.addItem(edit)
    NSApp.mainMenu = menu
  }

  private func createStatusItem() {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    item.button?.target = self
    item.button?.action = #selector(togglePanel(_:))
    item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
    item.button?.setAccessibilityLabel("nuuasify 열기")
    item.button?.toolTip = "nuuasify"
    if let button = item.button { trayImages.apply(NativeTrayPresentation(snapshot), to: button) }
    statusItem = item
  }

  @objc private func togglePanel(_ sender: Any?) {
    if NSApp.currentEvent?.type == .rightMouseUp {
      showMenu()
      return
    }
    if panel?.isVisible == true { hide() } else { show() }
  }

  private func showMenu() {
    let menu = NSMenu()
    for (title, selector) in [
      ("열기", #selector(menuShow)), ("숨기기", #selector(menuHide)), ("새로고침", #selector(menuRefresh)),
    ] {
      let item = menu.addItem(withTitle: title, action: selector, keyEquivalent: "")
      item.target = self
    }
    menu.addItem(.separator())
    let keep = menu.addItem(
      withTitle: "다른 앱을 눌러도 창 유지", action: #selector(menuKeep), keyEquivalent: "")
    keep.target = self
    keep.state = keepOpen ? .on : .off
    keepItem = keep
    let login = menu.addItem(withTitle: "로그인 시 열기", action: #selector(menuLogin), keyEquivalent: "")
    login.target = self
    login.state = system?.loginEnabled() == true ? .on : .off
    loginItem = login
    menu.addItem(.separator())
    let quit = menu.addItem(withTitle: "종료", action: #selector(menuQuit), keyEquivalent: "q")
    quit.target = self
    guard let button = statusItem?.button else { return }
    statusItem?.menu = menu
    button.performClick(nil)
    statusItem?.menu = nil
  }
  @objc private func menuShow() { show() }
  @objc private func menuHide() { hide() }
  @objc private func menuRefresh() { perform("refresh") }
  @objc private func menuKeep() {
    perform("settings", args: [.object(["keepWindowOnBlur": .bool(!keepOpen)])])
  }
  @objc private func menuLogin() {
    perform("login", args: [.bool(!(system?.loginEnabled() ?? false))])
  }
  @objc private func menuQuit() { NSApp.terminate(nil) }

  func show(preserveNavigation: Bool = false) {
    guard !closing, let panel else { return }
    requested = true
    showRevision += 1
    showPending = true
    let revision = showRevision
    positionPanel()
    blurGraceUntil = Date().addingTimeInterval(0.2)
    NSApp.activate(ignoringOtherApps: true)
    panel.makeKeyAndOrderFront(nil)
    Task { [weak self] in
      guard let self else { return }
      let result = try? await core?.request("show")
      guard !closing, requested, showRevision == revision else { return }
      showPending = false
      if !preserveNavigation && result?["navigation"]["unreadInbox"].bool == true {
        store?.navigateToUnreadInbox()
      }
      perform("window-active", args: [.bool(panel.isKeyWindow)])
    }
  }

  private func positionPanel() {
    guard let panel else { return }
    let anchor = statusItem?.button.flatMap { button in
      button.window.map { $0.convertToScreen(button.convert(button.bounds, to: nil)) }
    }
    let screen =
      anchor.flatMap { rect in NSScreen.screens.first { $0.frame.intersects(rect) } } ?? panel
      .screen ?? NSScreen.main
    guard let screen else { return }
    let visible = screen.visibleFrame
    let x = anchor.map { $0.midX - panel.frame.width / 2 } ?? (visible.maxX - panel.frame.width - 4)
    let y = (anchor?.minY ?? visible.maxY) - panel.frame.height - 4
    panel.setFrameOrigin(
      NSPoint(
        x: min(max(x, visible.minX + 4), visible.maxX - panel.frame.width - 4),
        y: min(max(y, visible.minY + 4), visible.maxY - panel.frame.height - 4)))
  }

  func hide() {
    requested = false
    showRevision += 1
    showPending = false
    panel?.orderOut(nil)
    perform("window-active", args: [.bool(false)])
  }
  func windowDidResignKey(_ notification: Notification) {
    perform("window-active", args: [.bool(false)])
    guard !keepOpen, !dialogOpen, Date() >= blurGraceUntil else { return }
    hide()
  }
  func windowDidBecomeKey(_ notification: Notification) {
    if !showPending { perform("window-active", args: [.bool(true)]) }
  }
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool
  {
    show()
    return true
  }

  private func request(_ method: String, args: [JSONValue]) async throws -> JSONValue {
    guard !closing, let core, let system else { throw NativeError.message("앱이 종료 중이에요.") }
    switch method {
    case "get-runtime":
      return try JSONValue(any: [
        "runtime": "swift", "serviceRuntime": "rust",
        "appVersion": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString")
          as? String ?? "0.12.24", "openAtLogin": system.loginEnabled(),
      ])
    case "state":
      let result = try await core.request(method, args: args)
      guard var object = result.foundationValue as? [String: Any] else { return result }
      object["openAtLogin"] = system.loginEnabled()
      return try JSONValue(any: object)
    case "open":
      try await performOpenLink(
        args.first?.string ?? "", background: args.dropFirst().first?["background"].bool == true)
      return .null
    case "hide":
      hide()
      return .null
    case "dialog":
      dialogOpen = args.first?.bool == true
      return .null
    case "login":
      let enabled = try system.setLoginEnabled(args.first?.bool == true)
      store?.preferences.openAtLogin = enabled
      loginItem?.state = enabled ? .on : .off
      return .bool(enabled)
    case "test-notification":
      return try await system.notify(body: "테스트 알림이에요. 새 업무 알림도 여기에 표시됩니다.", targets: .array([]))
    case "notification-enable": return try await system.enableNotifications()
    case "notification-settings":
      try system.openNotificationSettings()
      return .null
    case "install-cli":
      return try await core.request(method, args: [.string(Bundle.main.bundleURL.path)])
    default: return try await core.request(method, args: args)
    }
  }

  private func perform(_ method: String, args: [JSONValue] = []) {
    Task { [weak self] in
      guard let self, !closing else { return }
      do { _ = try await request(method, args: args) } catch {
        if !closing {
          store?.receive(
            frame: .object([
              "event": .string("runtime-error"), "value": .string(error.localizedDescription),
            ]))
        }
      }
    }
  }

  private func applySnapshot(_ value: JSONValue) {
    snapshot = value
    keepOpen = value["settings"]["keepWindowOnBlur"].bool == true
    if let button = statusItem?.button { trayImages.apply(NativeTrayPresentation(value), to: button) }
    keepItem?.state = keepOpen ? .on : .off
  }

  private func receive(_ frame: JSONValue) {
    let value = frame["value"]
    switch frame["event"].string {
    case "show": show()
    case "hide": hide()
    case "new-notifications":
      guard snapshot["settings"]["desktopNotifications"].bool == true, !value.array.isEmpty else {
        return
      }
      let items = value.array
      let targets = items.map { JSONValue.object(["id": $0["id"], "accountId": $0["accountId"]]) }
      Task { [weak self] in
        guard let self else { return }
        do {
          _ = try await system?.notify(
            body: "\(items.count)개의 새 알림이 있어요.", targets: .array(targets))
        } catch {
          if !closing {
            store?.receive(
              frame: .object([
                "event": .string("runtime-error"), "value": .string(error.localizedDescription),
              ]))
          }
        }
      }
    case "native-request":
      Task { [weak self] in
        guard let self, let core else { return }
        var response: [String: JSONValue] = ["id": value["id"], "ok": .bool(true), "value": .null]
        do {
          guard value["method"].string == "open-external" else {
            throw NativeError.message("허용하지 않은 요청이에요.")
          }
          try await system?.openHTTPS(value["args"].array.first?.string ?? "", background: false)
        } catch {
          response["ok"] = .bool(false)
          response["error"] = .string("링크를 열지 못했어요.")
        }
        _ = try? await core.request("native-result", args: [.object(response)])
      }
    case "service-stopped":
      store?.receive(
        frame: .object([
          "event": .string("runtime-error"), "value": .string("동기화 서비스가 종료됐어요. 앱을 다시 실행해 주세요."),
        ]))
    default: store?.receive(frame: frame)
    }
  }

  private func openLink(_ url: String, background: Bool) {
    Task { [weak self] in
      guard let self else { return }
      do { try await performOpenLink(url, background: background) } catch {
        store?.receive(
          frame: .object([
            "event": .string("runtime-error"), "value": .string(error.localizedDescription),
          ]))
      }
    }
  }

  private func performOpenLink(_ url: String, background: Bool) async throws {
    guard !closing, let system else { throw NativeError.message("앱이 종료 중이에요.") }
    try await system.openHTTPS(url, background: background)
    if !background && !keepOpen { hide() }
  }

  private func observeNetwork() {
    let monitor = NWPathMonitor()
    monitor.pathUpdateHandler = { [weak self] path in
      Task { @MainActor in self?.perform("online", args: [.bool(path.status == .satisfied)]) }
    }
    monitor.start(queue: DispatchQueue(label: "com.doohyun.nudge.network"))
    network = monitor
  }
  private func refreshAfterWake() { perform("refresh") }
  private func installSignals() {
    for value in [SIGTERM, SIGINT] {
      signal(value, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: value, queue: .main)
      source.setEventHandler { NSApp.terminate(nil) }
      source.resume()
      signalSources.append(source)
    }
  }
  private static var openedAtLogin: Bool {
    // kAEOpenApplication / keyAEPropData / keyAELaunchedAsLogInItem.
    let event = NSAppleEventManager.shared().currentAppleEvent
    return event?.eventID == 0x6F61_7070
      && event?.paramDescriptor(forKeyword: 0x7072_6474)?.enumCodeValue == 0x6C67_6974
  }

  func applicationWillTerminate(_ notification: Notification) {
    closing = true
    startupTask?.cancel()
    requested = false
    network?.cancel()
    network = nil
    signalSources.forEach { $0.cancel() }
    signalSources.removeAll()
    system?.stop()
    core?.close()
    core = nil
    if let statusItem { NSStatusBar.system.removeStatusItem(statusItem) }
    self.statusItem = nil
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    guard !terminationStarted else { return .terminateLater }
    guard let core else { return .terminateNow }
    terminationStarted = true
    closing = true
    network?.cancel()
    system?.stop()
    NativeSystem.afterClosing(core) { [weak self] in
      self?.core = nil
      sender.reply(toApplicationShouldTerminate: true)
    }
    return .terminateLater
  }

  private func runSmoke() async {
    do {
      guard let testDirectory, let index = arguments.firstIndex(of: "--native-smoke"),
        arguments.indices.contains(index + 1), arguments[index + 1].hasPrefix("/")
      else { throw NativeError.message("합성 캡처 출력 경로가 필요해요.") }
      let output = URL(fileURLWithPath: arguments[index + 1], isDirectory: true)
      try FileManager.default.createDirectory(
        at: output, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      var results: [[String: Any]] = []
      try await Task.sleep(nanoseconds: 800_000_000)
      if let path = ProcessInfo.processInfo.environment["NUUASIFY_NATIVE_SMOKE_COMMANDS"],
        path.hasPrefix("/")
      {
        let commands = try JSONDecoder().decode(
          [JSONValue].self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        for (index, command) in commands.enumerated() {
          let method = command["method"].string
          let args = command["args"].array
          if method == "native-select" {
            store?.receive(
              frame: .object(["event": .string(method), "value": args.first ?? .null]))
            try await Task.sleep(nanoseconds: 250_000_000)
          } else if method == "native-work-group", let groupID = args.first?.string {
            store?.work.toggleGroup(groupID)
            try await Task.sleep(nanoseconds: 250_000_000)
            results.append([
              "method": method, "groupID": groupID,
              "collapsedGroupIDs": store?.work.collapsedGroupIDs.sorted() ?? [],
            ])
            continue
          } else if method == "native-capture" {
            try await Task.sleep(nanoseconds: 200_000_000)
            let name = "capture-\(index).png"
            try capture(output.appendingPathComponent(name))
            results.append(["method": method, "capture": name])
            continue
          } else if method == "native-tray-fixture", let fixture = args.first,
            let button = statusItem?.button
          {
            let original = snapshot
            applySnapshot(fixture)
            defer { applySnapshot(original) }
            let name = "tray-\(index).png"
            try capture(output.appendingPathComponent(name), view: button)
            let bitmap = button.image?.representations.compactMap { $0 as? NSBitmapImageRep }.first
            let expectedPath = Bundle.main.path(forResource: fixture["expectedImage"].string, ofType: "png")
            let expectedBitmap = expectedPath.flatMap { try? Data(contentsOf: URL(fileURLWithPath: $0)) }
              .flatMap(NSBitmapImageRep.init(data:))
            let renderedPixels = bitmap?.representation(using: .png, properties: [:])
            let expectedPixels = expectedBitmap?.representation(using: .png, properties: [:])
            var redPixels = 0
            if let bitmap {
              for y in 0..<bitmap.pixelsHigh {
                for x in 0..<bitmap.pixelsWide {
                  if let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB),
                    color.redComponent > 0.7, color.greenComponent < 0.3, color.blueComponent < 0.4,
                    color.alphaComponent > 0.8 { redPixels += 1 }
                }
              }
            }
            results.append([
              "method": method, "capture": name, "title": button.title,
              "tooltip": button.toolTip ?? "", "template": button.image?.isTemplate ?? true,
              "width": button.image?.size.width ?? 0, "height": button.image?.size.height ?? 0,
              "redPixels": redPixels,
              "matchesOriginal": renderedPixels != nil && renderedPixels == expectedPixels,
            ])
            continue
          } else if method == "native-demo-fixture", let fixture = args.first {
            store?.startDemo(NativeDemoContent(snapshot: fixture, boards: [:]))
            store?.inbox.setInboxMode(false)
            store?.inbox.collapsedProducts = []
            if let store {
              store.inbox.expandedBundleIDs = Set(bundleInbox(store.inbox.notifications).filter { $0.items.count > 1 }.map(\.id))
            }
            try await Task.sleep(nanoseconds: 250_000_000)
          } else if method == "native-presentation" {
            let action = args.first?.string ?? ""
            if action == "cancel-dialog" {
              NotificationCenter.default.post(name: .nativeCancelDialog, object: nil)
            } else {
              NotificationCenter.default.post(name: .nativePresentation, object: action)
            }
            try await Task.sleep(nanoseconds: 250_000_000)
          } else if method == "native-wait" {
            let milliseconds = min(
              max((args.first?.foundationValue as? NSNumber)?.intValue ?? 0, 0), 10000)
            try await Task.sleep(nanoseconds: UInt64(milliseconds) * 1_000_000)
          } else if method == "native-attempt", let attempt = args.first {
            do {
              let result = try await request(attempt["method"].string, args: attempt["args"].array)
              results.append(["method": method, "ok": true, "result": result.foundationValue])
            } catch {
              results.append(["method": method, "ok": false, "error": error.localizedDescription])
            }
            continue
          } else if method == "native-show" {
            show()
          } else if method == "native-hide" {
            hide()
          } else {
            let result = try await request(method, args: args)
            results.append(["method": method, "ok": true, "result": result.foundationValue])
            continue
          }
          results.append(["method": method, "ok": true])
        }
      }
      show()
      try await Task.sleep(nanoseconds: 250_000_000)
      try capture(output.appendingPathComponent("window.png"))
      let state = try await request("state", args: [])
      let report: [String: Any] = [
        "runtime": "swift", "serviceRuntime": "rust", "windowVisible": panel?.isVisible == true,
        "windowFrame": panel.map { NSStringFromRect($0.frame) } ?? "",
        "profile": testDirectory.path, "actions": results, "state": state.foundationValue,
      ]
      try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
        .write(to: output.appendingPathComponent("report.json"), options: .atomic)
      NSApp.terminate(nil)
    } catch {
      fputs("nuuasify native smoke: \(error.localizedDescription)\n", stderr)
      exit(1)
    }
  }

  private func capture(_ output: URL, view suppliedView: NSView? = nil) throws {
    guard let view = suppliedView ?? panel?.contentView else { throw NativeError.message("캡처할 창이 없어요.") }
    view.layoutSubtreeIfNeeded()
    guard let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else {
      throw NativeError.message("캡처를 만들지 못했어요.")
    }
    view.cacheDisplay(in: view.bounds, to: bitmap)
    guard let png = bitmap.representation(using: .png, properties: [:]) else {
      throw NativeError.message("캡처를 저장하지 못했어요.")
    }
    try png.write(to: output, options: .atomic)
  }
}
