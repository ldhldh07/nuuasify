import AppKit
import Network
import SwiftUI

@MainActor final class NativeHost: NSObject, NSApplicationDelegate, NSWindowDelegate {
  private let arguments: [String]
  private var core: CoreBridge?
  private var store: AppStore?
  private var system: NativeSystem?
  private var panel: NativePanel?
  private var updates: AppUpdateStore?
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
  private let windowLifecycle = NativeWindowLifecycle()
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
      if value["automation"].bool {
        self?.store?.receive(frame: .object(["event": .string("native-select"), "value": .string("settings")]))
        self?.show(preserveNavigation: true)
        NotificationCenter.default.post(name: .nativePresentation, object: "orca")
      } else {
        self?.store?.receive(frame: .object(["event": .string("navigation"), "value": value]))
        self?.show(preserveNavigation: true)
      }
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
    let updates = testDirectory == nil ? AppUpdateStore.configured() : nil
    self.updates = updates
    let panel = NativePanel(rootView: RootView(store: store, updates: updates))
    panel.delegate = self
    panel.onCancel = { [weak self] in
      if self?.dialogOpen == true {
        NotificationCenter.default.post(name: .nativeCancelDialog, object: nil)
      } else { self?.hide() }
    }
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
    windowLifecycle.cancel()
    _ = positionPanel()
    blurGraceUntil = Date().addingTimeInterval(0.25)
    NSApp.activate(ignoringOtherApps: true)
    panel.makeKeyAndOrderFront(nil)
    updates?.checkIfNeeded()
    windowLifecycle.settlePosition { [weak self] in
      guard let self, !closing, requested, showRevision == revision else { return true }
      return positionPanel()
    }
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

  @discardableResult private func positionPanel() -> Bool {
    guard let panel else { return true }
    let anchor = statusItem?.button.flatMap { button in
      button.window.map { $0.convertToScreen(button.convert(button.bounds, to: nil)) }
    }.flatMap { NativeWindowGeometry.isValidAnchor($0) ? $0 : nil }
    let anchoredScreen = anchor.flatMap { rect in
      NSScreen.screens.first { $0.frame.contains(NSPoint(x: rect.midX, y: rect.midY)) }
    }
    let activeScreen = NSScreen.screens.first { $0.frame.contains(NSEvent.mouseLocation) }
    guard let screen = anchoredScreen ?? activeScreen ?? panel.screen ?? NSScreen.main else {
      return false
    }
    panel.position(anchor: anchoredScreen == nil ? nil : anchor, visible: screen.visibleFrame)
    return anchoredScreen != nil
  }

  func windowDidChangeScreen(_ notification: Notification) {
    if requested { _ = positionPanel() }
  }

  func applicationDidChangeScreenParameters(_ notification: Notification) {
    if requested { _ = positionPanel() }
  }

  func hide() {
    windowLifecycle.cancel()
    requested = false
    showRevision += 1
    showPending = false
    panel?.orderOut(nil)
    perform("window-active", args: [.bool(false)])
  }
  func windowDidResignKey(_ notification: Notification) {
    perform("window-active", args: [.bool(false)])
    windowLifecycle.dismissAfterBlur(
      graceUntil: blurGraceUntil,
      shouldDismiss: { [weak self] in
        guard let self else { return false }
        return !closing && requested && panel?.isVisible == true && panel?.isKeyWindow != true
          && !keepOpen && !dialogOpen
      }, dismiss: { [weak self] in self?.hide() })
  }
  func windowDidBecomeKey(_ notification: Notification) {
    windowLifecycle.cancelBlur()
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
    case "desktop-banner":
      guard !value.array.isEmpty else { return }
      let arrival = InboxArrivalPresentation(items: value.array)
      Task { [weak self] in
        guard let self else { return }
        do {
          _ = try await system?.notify(
            body: "\(arrival.count)개의 새 알림이 있어요.", targets: arrival.targets)
        } catch {
          if !closing {
            store?.receive(
              frame: .object([
                "event": .string("runtime-error"), "value": .string(error.localizedDescription),
              ]))
          }
        }
      }
    case "orca-banner":
      let outcome: String
      switch value["outcome"].string {
      case "completed": outcome = "완료"
      case "needs-input": outcome = "답변 필요"
      default: outcome = "실패"
      }
      let body = "Orca 작업 \(outcome): " + String(value["title"].string.prefix(180))
      Task { [weak self] in
        guard let self, !closing else { return }
        do { _ = try await system?.notify(body: body, targets: .array([]), automation: true) }
        catch { store?.receive(frame: .object(["event": .string("runtime-error"), "value": .string(error.localizedDescription)])) }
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
    windowLifecycle.cancel()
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
    windowLifecycle.cancel()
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
      // SwiftUI exposes its complete in-process test tree for this legacy AX
      // attribute, which has no typed setter in the modern accessibility protocol.
      NSApp.perform(NSSelectorFromString("accessibilitySetValue:forAttribute:"),
        with: NSNumber(value: true), with: "AXEnhancedUserInterface")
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
          } else if method == "native-press", let label = args.first?.string {
            guard let view = panel?.contentView else { throw NativeError.message("합성 검증 창이 없어요.") }
            var control: NSObject?
            for _ in 0..<50 {
              view.layoutSubtreeIfNeeded()
              control = smokeAccessibilityDescendants(view).first {
                smokeAccessibilityLabel($0) == label
                  && $0.responds(to: NSSelectorFromString("accessibilityPerformPress"))
              }
              if control != nil { break }
              try await Task.sleep(nanoseconds: 100_000_000)
            }
            guard let control else { throw NativeError.message("합성 화면 버튼을 찾지 못했어요: \(label)") }
            let selector = NSSelectorFromString("accessibilityPerformPress")
            typealias Action = @convention(c) (NSObject, Selector) -> Bool
            let pressed = unsafeBitCast(control.method(for: selector), to: Action.self)(control, selector)
            guard pressed else { throw NativeError.message("합성 화면 버튼이 응답하지 않았어요: \(label)") }
            results.append(["method": method, "label": label, "pressed": pressed])
            continue
          } else if method == "native-click", let panel, let view = panel.contentView,
            let x = args.first?["x"].foundationValue as? NSNumber,
            let y = args.first?["y"].foundationValue as? NSNumber
          {
            // Deliver a click to the isolated window without moving the system pointer.
            let point = view.convert(NSPoint(x: x.doubleValue, y: y.doubleValue), to: nil)
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
              guard let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber,
                context: nil, eventNumber: index, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0)
              else { throw NativeError.message("합성 화면 클릭을 만들지 못했어요.") }
              panel.sendEvent(event)
            }
          } else if method == "native-scroll" {
            guard let root = panel?.contentView, let scroll = smokeScrollView(root),
              let document = scroll.documentView else { throw NativeError.message("합성 스크롤 화면이 없어요.") }
            root.layoutSubtreeIfNeeded()
            let maxOffset = max(0, document.bounds.height - scroll.contentView.bounds.height)
            let requestedOffset = args.first?.string == "bottom"
              ? maxOffset : (args.first?.foundationValue as? NSNumber).map { CGFloat($0.doubleValue) }
            if let requestedOffset {
              let offset = min(max(requestedOffset, 0), maxOffset)
              let y = document.isFlipped ? document.bounds.minY + offset
                : document.bounds.maxY - scroll.contentView.bounds.height - offset
              let point = scroll.contentView.convert(NSPoint(x: 0, y: y), from: document)
              scroll.contentView.scroll(to: point)
              scroll.reflectScrolledClipView(scroll.contentView)
              try await Task.sleep(nanoseconds: 100_000_000)
            }
            let visible = document.convert(scroll.contentView.bounds, from: scroll.contentView)
            let offset = document.isFlipped ? visible.minY - document.bounds.minY : document.bounds.maxY - visible.maxY
            results.append(["method": method, "offset": offset, "applicationRunning": NSApp.isRunning])
            continue
          } else if method == "native-wait-idle", let store {
            // AX actions start Tasks; wait for their observed completion instead
            // of assuming that a fixed screenshot delay also completes I/O.
            for attempt in 0..<100 {
              try await Task.sleep(nanoseconds: 100_000_000)
              if store.operations.busy.isEmpty && !store.session.accounts.contains(where: { $0.syncing }) { break }
              if attempt == 99 { throw NativeError.message("합성 화면 요청이 끝나지 않았어요.") }
            }
          } else if method == "native-work-mode", let mode = args.first?.string, let store {
            guard ["mine", "reviews", "tickets"].contains(mode) else {
              throw NativeError.message("합성 업무 보기 종류가 올바르지 않아요.")
            }
            store.work.selectMode(mode)
            try await Task.sleep(nanoseconds: 250_000_000)
            results.append(["method": method, "workMode": store.work.mode])
            continue
          } else if method == "native-work-state", let store {
            results.append([
              "method": method, "workMode": store.work.mode,
              "workCardIDs": store.work.cards.map(\.id),
              "expandedGroupIDs": store.work.expandedGroupIDs.sorted(),
              "isWorkBoardLoading": store.work.isBoardLoading,
            ])
            continue
          } else if method == "native-ui-state", let store {
            results.append([
              "method": method, "page": store.page.rawValue,
              "unread": store.inbox.unreadCount,
              "expandedActivityIDs": store.work.expandedActivityIDs.sorted(),
              "contextCount": store.work.contexts.count,
            ])
            continue
          } else if method == "native-work-group", let groupID = args.first?.string {
            store?.work.toggleGroup(groupID)
            try await Task.sleep(nanoseconds: 250_000_000)
            results.append([
              "method": method, "groupID": groupID,
              "expandedGroupIDs": store?.work.expandedGroupIDs.sorted() ?? [],
            ])
            continue
          } else if method == "native-capture" {
            try await Task.sleep(nanoseconds: 200_000_000)
            let name = "capture-\(index).png"
            try capture(output.appendingPathComponent(name))
            results.append(["method": method, "capture": name])
            continue
          } else if method == "native-tray-state", let button = statusItem?.button {
            let name = "tray-state-\(index).png"
            try capture(output.appendingPathComponent(name), view: button)
            results.append([
              "method": method, "capture": name, "reading": store?.inbox.isReading ?? false,
              "unread": store?.inbox.unreadCount ?? 0, "tooltip": button.toolTip ?? "",
              "redPixels": smokeRedPixelCount(button.image),
            ])
            continue
          } else if method == "native-tray-fixture", let fixture = args.first,
            let button = statusItem?.button
          {
            let original = snapshot
            applySnapshot(fixture)
            defer { applySnapshot(original) }
            let name = "tray-\(index).png"
            try capture(output.appendingPathComponent(name), view: button)
            let bitmap = button.image?.cgImage(forProposedRect: nil, context: nil, hints: nil)
              .map(NSBitmapImageRep.init(cgImage:))
            let expectedPath = Bundle.main.path(forResource: fixture["expectedImage"].string, ofType: "png")
            let expectedBitmap = expectedPath.flatMap { try? Data(contentsOf: URL(fileURLWithPath: $0)) }
              .flatMap(NSBitmapImageRep.init(data:))
            var matchesCroppedArtwork = false
            if let bitmap, let expectedBitmap,
              bitmap.pixelsWide == 40, bitmap.pixelsHigh == 36,
              expectedBitmap.pixelsWide == 48, expectedBitmap.pixelsHigh == 36
            {
              matchesCroppedArtwork = (0..<36).allSatisfy { y in
                (0..<48).allSatisfy { x in
                  guard let expected = expectedBitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB)
                  else { return false }
                  guard (4..<44).contains(x) else { return expected.alphaComponent == 0 }
                  guard let actual = bitmap.colorAt(x: x - 4, y: y)?.usingColorSpace(.deviceRGB)
                  else { return false }
                  let alphaMatches = abs(actual.alphaComponent - expected.alphaComponent) < 0.005
                  return alphaMatches && (expected.alphaComponent == 0
                    || (abs(actual.redComponent - expected.redComponent) < 0.005
                      && abs(actual.greenComponent - expected.greenComponent) < 0.005
                      && abs(actual.blueComponent - expected.blueComponent) < 0.005))
                }
              }
            }
            let redPixels = smokeRedPixelCount(button.image)
            results.append([
              "method": method, "capture": name, "title": button.title,
              "tooltip": button.toolTip ?? "", "template": button.image?.isTemplate ?? true,
              "width": button.image?.size.width ?? 0, "height": button.image?.size.height ?? 0,
              "buttonWidth": button.frame.width,
              "redPixels": redPixels,
              "matchesCroppedArtwork": matchesCroppedArtwork,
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

  // Only the isolated smoke script calls these in-process accessibility actions.
  // Production controls still receive their normal SwiftUI actions.
  private func smokeRedPixelCount(_ image: NSImage?) -> Int {
    guard let bitmap = image?.cgImage(forProposedRect: nil, context: nil, hints: nil)
      .map(NSBitmapImageRep.init(cgImage:)) else { return 0 }
    var count = 0
    for y in 0..<bitmap.pixelsHigh {
      for x in 0..<bitmap.pixelsWide {
        if let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB),
          color.redComponent > 0.7, color.greenComponent < 0.3, color.blueComponent < 0.4,
          color.alphaComponent > 0.8 { count += 1 }
      }
    }
    return count
  }
  private func smokeAccessibilityDescendants(_ object: NSObject) -> [NSObject] {
    let selector = NSSelectorFromString("accessibilityChildren")
    guard object.responds(to: selector),
      let children = object.perform(selector)?.takeUnretainedValue() as? [NSObject] else { return [] }
    return children.flatMap { [$0] + smokeAccessibilityDescendants($0) }
  }
  private func smokeAccessibilityLabel(_ object: NSObject) -> String {
    let selector = NSSelectorFromString("accessibilityLabel")
    guard object.responds(to: selector) else { return "" }
    return object.perform(selector)?.takeUnretainedValue() as? String ?? ""
  }
  private func smokeScrollView(_ view: NSView) -> NSScrollView? {
    if let scroll = view as? NSScrollView { return scroll }
    return view.subviews.lazy.compactMap { self.smokeScrollView($0) }.first
  }
}
