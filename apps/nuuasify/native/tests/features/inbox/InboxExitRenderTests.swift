import AppKit
import SwiftUI

@MainActor private func pump(_ seconds: TimeInterval) {
  let end = Date().addingTimeInterval(seconds)
  while Date() < end {
    RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.002))
    NSApplication.shared.updateWindows()
  }
}
@MainActor private func pump(until uptime: TimeInterval) {
  // A bitmap capture can overrun the next deadline. Still let queued layout and
  // retirement work run before the next capture instead of starving the UI.
  pump(max(0.004, uptime - ProcessInfo.processInfo.systemUptime))
}
@MainActor private func descendants(_ object: NSObject) -> [NSObject] {
  let selector = NSSelectorFromString("accessibilityChildren")
  guard object.responds(to: selector),
    let children = object.perform(selector)?.takeUnretainedValue() as? [NSObject]
  else { return [] }
  return children.flatMap { [$0] + descendants($0) }
}
@MainActor private func label(_ object: NSObject) -> String {
  let selector = NSSelectorFromString("accessibilityLabel")
  guard object.responds(to: selector) else { return "" }
  return object.perform(selector)?.takeUnretainedValue() as? String ?? ""
}
@MainActor private func accessibilityValue(_ object: NSObject) -> String {
  let selector = NSSelectorFromString("accessibilityValue")
  guard object.responds(to: selector) else { return "" }
  return object.perform(selector)?.takeUnretainedValue() as? String ?? ""
}
@MainActor private func accessibilityText(_ object: NSObject) -> String {
  let name = label(object)
  return name.isEmpty ? accessibilityValue(object) : name
}
@MainActor private func isEnabled(_ object: NSObject) -> Bool {
  let selector = NSSelectorFromString("isAccessibilityEnabled")
  guard object.responds(to: selector) else { return false }
  typealias Getter = @convention(c) (NSObject, Selector) -> Bool
  return unsafeBitCast(object.method(for: selector), to: Getter.self)(object, selector)
}
@MainActor private func press(_ object: NSObject) -> Bool {
  let selector = NSSelectorFromString("accessibilityPerformPress")
  guard object.responds(to: selector) else { return false }
  typealias Action = @convention(c) (NSObject, Selector) -> Bool
  return unsafeBitCast(object.method(for: selector), to: Action.self)(object, selector)
}
@MainActor private func scrollView(_ view: NSView) -> NSScrollView? {
  if let scroll = view as? NSScrollView { return scroll }
  return view.subviews.lazy.compactMap { scrollView($0) }.first
}
@MainActor private func sendKey(_ key: String, code: UInt16, window: NSWindow) {
  let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
    windowNumber: window.windowNumber, context: nil, characters: key,
    charactersIgnoringModifiers: key, isARepeat: false, keyCode: code)!
  NSApplication.shared.sendEvent(event)
}
@MainActor private func capture(_ view: NSView, name: String) {
  view.layoutSubtreeIfNeeded()
  view.displayIfNeeded()
  guard let image = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
  view.cacheDisplay(in: view.bounds, to: image)
  try? image.representation(using: .png, properties: [:])?.write(
    to: URL(fileURLWithPath: "/tmp/nuuasify-inbox-exit-\(name).png"))
}
@MainActor private final class Reads {
  var calls: [JSONValue] = []
  var methods: [String] = []
  func record(_ method: String) { methods.append(method) }
  var opens: [[JSONValue]] = []
  var completions: [CheckedContinuation<JSONValue, Error>] = []
  func request(_ arguments: [JSONValue]) async throws -> JSONValue {
    calls.append(arguments.first ?? .null)
    return try await withCheckedThrowingContinuation { completions.append($0) }
  }
  func finish() { completions.removeFirst().resume(returning: .null) }
  func fail() {
    completions.removeFirst().resume(throwing: NSError(domain: "synthetic", code: 500,
      userInfo: [NSLocalizedDescriptionKey: "Atlassian 서비스에 일시적인 오류가 발생했어요."]))
  }
  func open(_ arguments: [JSONValue]) { opens.append(arguments) }
}
@main struct InboxExitRenderTests {
  @MainActor static func main() {
    guard CommandLine.arguments.contains("--gui-session") else {
      fatalError("Render tests require --gui-session and an unlocked macOS graphical session")
    }
    NSApplication.shared.setActivationPolicy(.prohibited)
    NSApplication.shared.finishLaunching()
    NSApplication.shared.accessibilitySetValue(true, forAttribute: NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface"))
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message)
      checked += 1
    }
    let notifications: [JSONValue] = (1...30).map { index in .object([
      "id": .string(String(index)), "accountId": .string("account"), "product": .string("jira"),
      "read": .bool(false), "title": .string("합성 알림 \(index)"),
      "url": .string("https://example.test/browse/TEST-\(index)"),
      "timestamp": .string("2026-11-03T01:00:00Z"),
    ]) }
    let fixture: JSONValue = .object([
      "accounts": .array([.object(["id": .string("account"), "provider": .string("atlassian"),
        "name": .string("합성 계정"), "lastSyncAt": .string("2026-11-03T01:00:00Z")])]),
      "notifications": .array(notifications), "settings": .object([:]), "online": .bool(true),
    ])
    do {
      var groupedFixture = fixture.object
      groupedFixture["accounts"] = .array(fixture["accounts"].array + [.object([
        "id": .string("gitlab-account"), "provider": .string("gitlab"), "name": .string("합성 GitLab 계정"),
      ])])
      groupedFixture["notifications"] = .array(notifications + notifications.map { notification in
        var item = notification.object
        item["id"] = .string("gitlab-" + notification["id"].string)
        item["accountId"] = .string("gitlab-account")
        item["product"] = .string("gitlab")
        return .object(item)
      })
      let groupedStore = AppStore(request: { _, _ in .null }, openURL: { _, _ in })
      groupedStore.receive(frame: .object(["event": .string("changed"), "value": .object(groupedFixture)]))
      groupedStore.inbox.toggleProduct("jira")
      let groupedPosition = NativeScrollPosition()
      let groupedWindow = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 454, height: 500),
        styleMask: [.borderless], backing: .buffered, defer: false)
      groupedWindow.isReleasedWhenClosed = false
      let groupedHost = NSHostingView(rootView: VStack(spacing: 0) {
        InboxToolbar(store: groupedStore)
        InboxView(store: groupedStore, scrollPosition: groupedPosition, connect: {})
      }.frame(width: 454, height: 500).background(AppTheme.canvas))
      groupedWindow.contentView = groupedHost
      groupedWindow.orderBack(nil)
      defer { groupedWindow.contentView = nil; groupedWindow.close() }
      pump(0.25)
      guard let scroll = scrollView(groupedHost), let document = scroll.documentView else {
        fatalError("the grouped inbox must mount")
      }
      func productButton(_ product: String) -> NSObject? {
        descendants(groupedHost).first {
          label($0).hasPrefix("\(product) 알림 ") && ["펼쳐짐", "접힘"].contains(accessibilityValue($0))
        }
      }
      let offset: CGFloat = 410
      let origin = document.isFlipped ? document.bounds.minY + offset
        : document.bounds.maxY - scroll.contentView.bounds.height - offset
      scroll.contentView.scroll(to: NSPoint(x: 0, y: origin))
      scroll.reflectScrolledClipView(scroll.contentView)
      pump(0.25)
      capture(groupedHost, name: "stacked-product-headers")
      let viewport = groupedWindow.convertToScreen(scroll.convert(scroll.bounds, to: nil))
      let headerFrames = ["Jira", "GitLab"].compactMap {
        (productButton($0)?.value(forKey: "accessibilityFrame") as? NSValue)?.rectValue
      }
      expect(groupedPosition.offset > 400 && headerFrames.count == 2
        && abs(viewport.maxY - headerFrames[0].maxY) < 2
        && headerFrames[0].minY >= headerFrames[1].maxY - 1 && viewport.maxY - headerFrames[1].minY < 80,
        "Jira and GitLab buttons stack in order at the top of a scrolled GitLab section")
      expect(productButton("GitLab").map(press) == true, "the stacked GitLab button can be pressed")
      pump(0.25)
      expect(groupedStore.inbox.collapsedProducts == ["jira", "gitlab"], "the pressed GitLab section collapses independently")
      print("stacked product headers regression: ok")
    }
    do {
      let reloads = Reads()
      let reloadStore = AppStore(request: { method, arguments in
        await reloads.record(method)
        if method == "refresh" { return try await reloads.request(arguments) }
        return .null
      }, openURL: { _, _ in })
      reloadStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
      let errorMessage = "Atlassian 서비스에 일시적인 오류가 발생했어요. 잠시 후 다시 시도해 주세요."
      reloadStore.operations.error = errorMessage
      let reloadWindow = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 500, height: 500),
        styleMask: [.borderless], backing: .buffered, defer: false)
      reloadWindow.isReleasedWhenClosed = false
      let reloadHost = NSHostingView(rootView: RootView(store: reloadStore).frame(width: 500, height: 500))
      reloadWindow.contentView = reloadHost
      reloadWindow.orderBack(nil)
      defer { reloadWindow.contentView = nil; reloadWindow.close() }
      func reloadButton() -> NSObject? {
        descendants(reloadHost).first { object in
          let selector = NSSelectorFromString("accessibilityIdentifier")
          return object.responds(to: selector)
            && object.perform(selector)?.takeUnretainedValue() as? String == "inbox-error-reload"
        }
      }
      pump(0.2)
      capture(reloadHost, name: "generic-error-reload")
      expect(reloadButton().map(isEnabled) == true
        && reloadButton().map(label) == "알림 다시 불러오기",
        "a generic inbox error exposes a clearly named notification reload button")
      _ = press(reloadButton()!)
      _ = press(reloadButton()!)
      pump(0.1)
      expect(reloads.methods == ["refresh"] && reloads.calls == [.null],
        "two actual recovery presses send one read-only refresh without replaying a read")
      expect(reloadButton().map { !isEnabled($0) } == true
        && reloadButton().map(label) == "불러오는 중",
        "the actual recovery button exposes disabled loading semantics")
      capture(reloadHost, name: "generic-error-reloading")
      reloads.fail()
      pump(0.2)
      expect(reloadButton().map(isEnabled) == true && !reloadStore.operations.error.isEmpty,
        "a failed reload keeps the error and restores its manual action")
      _ = press(reloadButton()!)
      pump(0.1)
      reloads.finish()
      pump(0.2)
      expect(reloadButton() == nil && reloadStore.operations.error.isEmpty
        && reloads.methods == ["refresh", "refresh"] && reloadStore.inbox.notifications.allSatisfy { !$0.isRead },
        "a successful reload clears its banner while preserving notification read state")
      reloadStore.operations.error = errorMessage
      var offlineFixture = fixture.object
      offlineFixture["online"] = .bool(false)
      reloadStore.receive(frame: .object(["event": .string("changed"), "value": .object(offlineFixture)]))
      pump(0.2)
      expect(reloadButton().map { !isEnabled($0) } == true,
        "offline recovery remains visible but disabled")
      reloadStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
      reloadStore.selectPage(.settings)
      pump(0.2)
      expect(reloadButton() == nil, "non-inbox errors do not advertise notification reload")
      print("generic notification reload render regressions: ok")
    }
    do {
      let manualReads = Reads()
      let manualStore = AppStore(request: { method, arguments in
        if method == "read" { return try await manualReads.request(arguments) }
        return .null
      }, openURL: { _, _ in })
      manualStore.receive(frame: .object(["event": .string("changed"), "value": fixture]))
      let manualWindow = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 500, height: 500),
        styleMask: [.borderless], backing: .buffered, defer: false)
      manualWindow.isReleasedWhenClosed = false
      let manualHost = NSHostingView(rootView: RootView(store: manualStore).frame(width: 500, height: 500))
      manualWindow.contentView = manualHost
      manualWindow.orderBack(nil)
      defer { manualWindow.contentView = nil; manualWindow.close() }
      let failedTask = Task { await manualStore.inbox.markRead([manualStore.inbox.notifications[0]], read: true) }
      pump(0.1)
      manualReads.fail()
      pump(0.2)
      func manualRetry() -> NSObject? {
        descendants(manualHost).first { object in
          let selector = NSSelectorFromString("accessibilityIdentifier")
          return object.responds(to: selector)
            && object.perform(selector)?.takeUnretainedValue() as? String == "inbox-read-retry"
        }
      }
      capture(manualHost, name: "manual-read-retry")
      expect(manualRetry().map(isEnabled) == true
        && manualRetry().map(label) == "읽음 처리 다시 시도",
        "a final read failure exposes its own named manual recovery action")
      _ = press(manualRetry()!)
      _ = press(manualRetry()!)
      pump(0.1)
      expect(manualReads.calls.count == 2 && manualRetry().map { !isEnabled($0) } == true,
        "two manual recovery presses dispatch one failed read and expose disabled busy semantics")
      expect(manualReads.calls.last?["ids"].array == [.string("1")]
        && manualReads.calls.last?["read"] == .bool(true),
        "manual recovery sends only the failed original notification and read intent")
      manualReads.fail()
      pump(0.2)
      expect(manualRetry().map(isEnabled) == true && !manualStore.inbox.notifications[0].isRead,
        "a second final failure restores the unread row and leaves manual recovery available")
      _ = press(manualRetry()!)
      pump(0.1)
      expect(manualReads.calls.count == 3, "a later explicit recovery can start after another final failure")
      manualReads.finish()
      pump(0.2)
      expect(manualRetry() == nil && manualStore.operations.error.isEmpty
        && manualStore.inbox.notifications[0].isRead,
        "a successful manual retry removes its notice without a duplicate request")
      failedTask.cancel()
      print("manual read retry render regressions: ok")
    }
    let reads = Reads()
    let retries = Reads()
    let store = AppStore(request: { method, arguments in
      if method == "state" { return fixture }
      if method == "read" { return try await reads.request(arguments) }
      if method == "account-retry" { return try await retries.request(arguments) }
      if method == "open" { await reads.open(arguments) }
      return .null
    }, openURL: { _, _ in })
    let start = Task { await store.start() }
    pump(0.1)
    let position = NativeScrollPosition()
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 454, height: 500),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    let host = NSHostingView(rootView: VStack(spacing: 0) {
      InboxToolbar(store: store)
      InboxView(store: store, scrollPosition: position, connect: {})
    }.frame(width: 454, height: 500).background(AppTheme.canvas)
      .background(InboxKeyboardHandler(store: store)))
    window.contentView = host
    window.orderBack(nil)
    defer {
      start.cancel()
      window.contentView = nil
      window.close()
    }
    host.layoutSubtreeIfNeeded()
    pump(0.4)
    do {
      func jiraHeader() -> NSObject? {
        descendants(host).first { label($0).hasPrefix("Jira 알림 ") }
      }
      func headerFrame() -> NSRect? {
        guard let header = jiraHeader(), header.responds(to: NSSelectorFromString("accessibilityFrame")) else { return nil }
        return (header.value(forKey: "accessibilityFrame") as? NSValue)?.rectValue
      }
      guard let scroll = scrollView(host), let document = scroll.documentView,
        let initialFrame = headerFrame() else { fatalError("the Jira section must mount") }
      let offset: CGFloat = 240
      let origin = document.isFlipped ? document.bounds.minY + offset
        : document.bounds.maxY - scroll.contentView.bounds.height - offset
      scroll.contentView.scroll(to: NSPoint(x: 0, y: origin))
      scroll.reflectScrolledClipView(scroll.contentView)
      pump(0.25)
      capture(host, name: "pinned-product-header")
      expect(position.offset > 100 && headerFrame().map { abs($0.minY - initialFrame.minY) < 2 } == true,
        "the Jira header stays at the viewport top while its rows scroll")
      expect(jiraHeader().map(press) == true, "the pinned Jira header can be pressed")
      pump(0.25)
      expect(store.inbox.collapsedProducts.contains("jira") && jiraHeader().map(accessibilityValue) == "접힘",
        "pressing the pinned header collapses its section")
      capture(host, name: "collapsed-pinned-product-header")
      expect(jiraHeader().map(press) == true, "the collapsed header can reopen its section")
      pump(0.25)
      print("pinned product header regression: ok")
    }
    do {
      var history = fixture.object
      history["notifications"] = .array(notifications.map { notification in
        var item = notification.object
        item["read"] = .bool(true)
        return .object(item)
      })
      let allMode = descendants(host).first { label($0) == "전체" }
      expect(allMode.map(press) == true, "the actual All tab can be selected")
      store.receive(frame: .object(["event": .string("changed"), "value": .object(history)]))
      pump(0.2)
      store.inbox.toggleProduct("jira")
      pump(0.2)
      guard let scroll = scrollView(host), let document = scroll.documentView else {
        fatalError("the All tab scroll view must mount")
      }
      let bottom = document.isFlipped ? document.bounds.maxY - scroll.contentView.bounds.height : document.bounds.minY
      scroll.contentView.scroll(to: NSPoint(x: 0, y: bottom))
      scroll.reflectScrolledClipView(scroll.contentView)
      pump(0.1)
      expect(position.offset > 100, "the All tab is scrolled away from its beginning")
      history["notifications"] = .array([notifications[0]] + history["notifications"]!.array.dropFirst())
      store.receive(frame: .object(["event": .string("changed"), "value": .object(history)]))
      pump(0.2)
      let unreadMode = descendants(host).first { label($0) == "미읽음" }
      expect(unreadMode.map(press) == true, "the actual Unread tab can be selected after an arrival")
      pump(0.4)
      capture(host, name: "single-unread-from-all")
      expect(store.inbox.unreadOnly && store.inbox.unreadCount == 1
        && descendants(host).filter { label($0) == "읽음으로 표시" }.count == 1 && position.offset < 1,
        "Unread displays the one new row after switching from scrolled All history")
      store.receive(frame: .object(["event": .string("changed"), "value": fixture]))
      pump(0.2)
      print("single unread after All tab regression: ok")
    }
    var pending = fixture.object
    pending["notifications"] = .array([])
    var pendingAccount = fixture["accounts"].array[0].object
    pendingAccount["lastSyncAt"] = .null
    pendingAccount["syncing"] = .bool(true)
    pending["accounts"] = .array([.object(pendingAccount)])
    store.receive(frame: .object(["event": .string("changed"), "value": .object(pending)]))
    pump(0.4)
    func modeButtons() -> [NSObject] { descendants(host).filter { ["전체", "미읽음"].contains(label($0)) } }
    let loadingModes = modeButtons()
    capture(host, name: "initial-loading")
    expect(loadingModes.count == 2 && loadingModes.allSatisfy { !isEnabled($0) },
      "both actual inbox mode controls expose disabled semantics until the first sync finishes")
    if let allMode = loadingModes.first(where: { label($0) == "전체" }) { _ = press(allMode) }
    pump(0.02)
    expect(store.inbox.unreadOnly, "an accessibility press cannot switch the unloaded inbox mode")
    store.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    pump(0.3)
    expect(modeButtons().count == 2 && modeButtons().allSatisfy(isEnabled),
      "the first completed snapshot enables both actual mode controls")
    if let allMode = modeButtons().first(where: { label($0) == "전체" }) { _ = press(allMode) }
    pump(0.02)
    expect(!store.inbox.unreadOnly, "an enabled actual mode control switches the inbox view")
    if let unreadMode = modeButtons().first(where: { label($0) == "미읽음" }) { _ = press(unreadMode) }
    pump(0.02)
    var refreshing = fixture.object
    var refreshingAccount = fixture["accounts"].array[0].object
    refreshingAccount["syncing"] = .bool(true)
    refreshing["accounts"] = .array([.object(refreshingAccount)])
    store.receive(frame: .object(["event": .string("changed"), "value": .object(refreshing)]))
    pump(0.1)
    expect(modeButtons().allSatisfy(isEnabled) && store.inbox.unreadOnly,
      "later refreshing preserves interactive controls and the selected mode")
    var catchup = fixture.object
    catchup["notifications"] = .array([])
    var catchupAccount = fixture["accounts"].array[0].object
    catchupAccount["name"] = .string("표시하지 않을 합성 이름")
    catchupAccount["hasOlder"] = .bool(true)
    catchupAccount["unreadComplete"] = .bool(false)
    catchupAccount["loadingUnread"] = .bool(true)
    catchupAccount["unreadScanComplete"] = .bool(true)
    catchupAccount["unreadPendingComments"] = .number(4)
    catchupAccount["unreadFailedComments"] = .number(0)
    catchup["accounts"] = .array([.object(catchupAccount)])
    store.receive(frame: .object(["event": .string("changed"), "value": .object(catchup)]))
    pump(0.3)
    func control(identifier: String) -> NSObject? {
      descendants(host).first { object in
        let selector = NSSelectorFromString("accessibilityIdentifier")
        guard object.responds(to: selector) else { return false }
        return object.perform(selector)?.takeUnretainedValue() as? String == identifier
      }
    }
    expect(descendants(host).contains { accessibilityText($0) == "Atlassian 미읽음 확인 대기 중" }
      && control(identifier: "inbox-unread-retry-account").map(isEnabled) == true,
      "an idle legacy backlog renders waiting and keeps recovery enabled")
    capture(host, name: "unread-status-waiting")
    capture(host, name: "unread-checking")
    do {
      let badgeWindow = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 500, height: 500),
        styleMask: [.borderless], backing: .buffered, defer: false)
      badgeWindow.isReleasedWhenClosed = false
      let badgeHost = NSHostingView(rootView: RootView(store: store).frame(width: 500, height: 500))
      badgeWindow.contentView = badgeHost
      badgeWindow.orderBack(nil)
      defer { badgeWindow.contentView = nil; badgeWindow.close() }
      pump(0.1)
      capture(badgeHost, name: "unread-checking-header")
      expect(!descendants(host).contains { accessibilityText($0) == "알림을 가져오고 있어요." },
        "a loaded comment backlog has no initial inbox skeleton")
      expect(descendants(host).contains { accessibilityText($0).contains("댓글 4개") },
        "the incomplete status explains remaining policy checks without an invented percentage")
      expect(descendants(badgeHost).contains { accessibilityText($0) == "미읽음 확인 대기 중, 현재 불러온 알림 0개" },
        "an incomplete idle zero count is announced as waiting instead of exact unread zero")
      store.operations.error = "Atlassian 서비스에 일시적인 오류가 발생했어요."
      pump(0.1)
      capture(badgeHost, name: "unread-service-error")
      expect(!descendants(host).contains { accessibilityText($0) == "알림을 가져오고 있어요." }
        && control(identifier: "inbox-unread-retry-account").map(isEnabled) == true,
        "a global service error preserves recovery without a stale loading skeleton")
      store.operations.error = ""
      pump(0.1)
      let checkingRetry = control(identifier: "inbox-unread-retry-account")
      expect(checkingRetry != nil && isEnabled(checkingRetry!),
        "an error-free incomplete backlog exposes recovery even when loadingUnread is true")
      _ = press(checkingRetry!)
      _ = press(checkingRetry!)
      pump(0.1)
      expect(retries.calls.count == 1
        && control(identifier: "inbox-unread-retry-account").map { !isEnabled($0) } == true,
        "two actual recovery presses dispatch one keyed request and expose disabled busy semantics")
      expect(control(identifier: "inbox-unread-retry-account").map(label) == "확인 중",
        "unread retry progress uses checking semantics in its accessible button name")
      retries.finish()
      pump(0.1)
      expect(descendants(host).contains { accessibilityText($0) == "Atlassian 미읽음 확인 대기 중" },
        "finishing the keyed retry returns the incomplete card to waiting")
      catchupAccount["checkingUnread"] = .bool(true)
      catchup["accounts"] = .array([.object(catchupAccount)])
      store.receive(frame: .object(["event": .string("changed"), "value": .object(catchup)]))
      pump(0.1)
      expect(descendants(host).contains { accessibilityText($0) == "Atlassian 미읽음 알림 확인 중…" }
        && control(identifier: "inbox-unread-retry-account").map { !isEnabled($0) && label($0) == "확인 중" } == true,
        "explicit backend activity renders checking and disables the actual recovery button")
      capture(host, name: "unread-status-checking")
      catchupAccount["checkingUnread"] = .bool(false)
      catchupAccount["syncing"] = .bool(true)
      catchup["accounts"] = .array([.object(catchupAccount)])
      store.receive(frame: .object(["event": .string("changed"), "value": .object(catchup)]))
      pump(0.1)
      expect(control(identifier: "inbox-unread-retry-account").map { !isEnabled($0) } == true,
        "an actual account sync disables checking recovery")
      catchupAccount["syncing"] = .bool(false)
      catchup["accounts"] = .array([.object(catchupAccount)])
      catchup["notifications"] = .array([notifications[0]])
      store.receive(frame: .object(["event": .string("changed"), "value": .object(catchup)]))
      pump(0.2)
      capture(badgeHost, name: "unread-checking-partial")
      expect(descendants(badgeHost).contains { accessibilityText($0) == "미읽음 확인 대기 중, 현재 불러온 알림 1개" }
        && descendants(host).contains { accessibilityText($0).contains("합성 알림 1") },
        "verified partial rows render immediately with an incomplete loaded count")
      catchup["notifications"] = .array([])
      catchupAccount["unreadComplete"] = .bool(true)
      catchupAccount["loadingUnread"] = .bool(false)
      catchupAccount["unreadPendingComments"] = .number(0)
      catchup["accounts"] = .array([.object(catchupAccount)])
      store.receive(frame: .object(["event": .string("changed"), "value": .object(catchup)]))
      pump(0.3)
      capture(badgeHost, name: "unread-complete")
      expect(control(identifier: "inbox-unread-retry-account") == nil
        && descendants(host).contains { accessibilityText($0) == "모두 확인했어요" }
        && descendants(badgeHost).contains { accessibilityText($0) == "읽지 않은 알림 0개" },
        "a completed frame removes checking and restores the exact empty count")
      catchupAccount["unreadComplete"] = .bool(false)
      catchupAccount["unreadPendingComments"] = .number(4)
      catchupAccount["unreadFailedComments"] = .number(2)
      expect(modeButtons().allSatisfy(isEnabled), "exhaustive unread catchup does not disable loaded view selectors")
      expect(control(identifier: "inbox-older-account") == nil,
        "actual unread catchup has no manual history button")
      catchupAccount["loadingUnread"] = .bool(false)
      catchupAccount["unreadError"] = .string("합성 미읽음 조회 오류")
      catchup["accounts"] = .array([.object(catchupAccount)])
      store.receive(frame: .object(["event": .string("changed"), "value": .object(catchup)]))
      pump(0.2)
      let unreadRetry = control(identifier: "inbox-unread-retry-account")
      capture(host, name: "unread-failed")
      capture(host, name: "unread-status-failed")
      expect(descendants(host).contains { accessibilityText($0) == "Atlassian 미읽음 확인을 완료하지 못했어요." },
        "idle known failure renders its failure title")
      catchup["online"] = .bool(false)
      catchupAccount["checkingUnread"] = .bool(true)
      catchup["accounts"] = .array([.object(catchupAccount)])
      store.receive(frame: .object(["event": .string("changed"), "value": .object(catchup)]))
      pump(0.1)
      expect(descendants(host).contains { accessibilityText($0) == "Atlassian 미읽음 확인이 중단됐어요. 연결되면 다시 확인해요." }
        && control(identifier: "inbox-unread-retry-account").map { !isEnabled($0) && label($0) == "미읽음 다시 확인" } == true,
        "offline overrides failure and checking without advertising an active progress button")
      capture(host, name: "unread-status-offline")
      catchup["online"] = .bool(true)
      catchupAccount["checkingUnread"] = .bool(false)
      catchup["accounts"] = .array([.object(catchupAccount)])
      store.receive(frame: .object(["event": .string("changed"), "value": .object(catchup)]))
      pump(0.1)
      expect(unreadRetry != nil && isEnabled(unreadRetry!),
        "actual failed incomplete unread exposes an enabled retry")
      catchupAccount["loadingUnread"] = .bool(true)
      catchupAccount["syncing"] = .bool(true)
      catchup["accounts"] = .array([.object(catchupAccount)])
      store.receive(frame: .object(["event": .string("changed"), "value": .object(catchup)]))
      pump(0.1)
      expect(control(identifier: "inbox-unread-retry-account").map { !isEnabled($0) } == true,
        "an active account retry exposes disabled semantics")
      do {
        let connectionWindow = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 80),
          styleMask: [.borderless], backing: .buffered, defer: false)
        connectionWindow.isReleasedWhenClosed = false
        let connectionHost = NSHostingView(rootView:
          ConnectionRetryButton(isRetrying: true, isEnabled: false, action: {}).frame(width: 200, height: 80))
        connectionWindow.contentView = connectionHost
        connectionWindow.orderBack(nil)
        defer { connectionWindow.contentView = nil; connectionWindow.close() }
        pump(0.1)
        expect(descendants(connectionHost).contains { label($0) == "연결 중" && !isEnabled($0) },
          "ordinary account retry keeps its default connection-progress accessible name")
      }
      print("unread status render regressions: ok")
      print("unread loading render regressions: ok")
      retries.calls.removeAll()
    }
    store.inbox.setInboxMode(false)
    host.needsLayout = true
    host.layoutSubtreeIfNeeded()
    pump(0.3)
    capture(host, name: "all-history")
    expect(control(identifier: "inbox-older-account") != nil,
      "the empty all view can still load older history")
    catchup["notifications"] = .array([notifications[0]])
    store.receive(frame: .object(["event": .string("changed"), "value": .object(catchup)]))
    pump(0.2)
    expect(control(identifier: "inbox-older-account") == nil,
      "actual collapsed product group hides the older history control")
    guard let historyProduct = descendants(host).first(where: { label($0) == "Jira 알림 1개" }),
      press(historyProduct) else { fatalError("the Jira history group can be expanded") }
    pump(0.2)
    expect(control(identifier: "inbox-older-account") != nil,
      "expanding the actual product group shows the older history control")
    store.inbox.setInboxMode(true)
    for (name, online, error) in [("failed", true, "합성 연결 오류"), ("offline", false, "")] {
      var terminal = pending
      var account = pendingAccount
      account["error"] = .string(error)
      terminal["accounts"] = .array([.object(account)])
      terminal["online"] = .bool(online)
      store.receive(frame: .object(["event": .string("changed"), "value": .object(terminal)]))
      pump(0.1)
      expect(modeButtons().allSatisfy(isEnabled), "\(name) first sync releases disabled mode controls")
    }

    var connectionFailure = fixture.object
    var retryAccount = fixture["accounts"].array[0].object
    let connectionDetail = "합성 연결 오류: 서비스 응답을 받지 못했어요."
    retryAccount["error"] = .string(connectionDetail)
    connectionFailure["accounts"] = .array([.object(retryAccount)])
    connectionFailure["notifications"] = .array([])
    store.receive(frame: .object(["event": .string("changed"), "value": .object(connectionFailure)]))
    pump(0.2)
    expect(control(identifier: "account-retry-account").map(isEnabled) == true,
      "the connection card exposes an enabled retry when online")
    expect(!descendants(host).contains { label($0) == connectionDetail || accessibilityValue($0) == connectionDetail },
      "technical connection details are initially collapsed")
    expect(descendants(host).contains { label($0) == "오류 상세" && press($0) },
      "the native connection disclosure accepts an accessibility press")
    pump(0.2)
    expect(descendants(host).contains { label($0) == connectionDetail || accessibilityValue($0) == connectionDetail },
      "expanding the connection card preserves the original diagnostic text")
    expect(control(identifier: "account-retry-account").map(press) == true,
      "the styled retry button invokes the existing account action")
    pump(0.1)
    expect(retries.calls == [.string("account")]
      && control(identifier: "account-retry-account").map { !isEnabled($0) } == true,
      "one retry targets the selected account and remains disabled while awaiting the response")
    expect(control(identifier: "account-retry-account").map(label) == "연결 중",
      "the pending retry has a spoken progress label")
    retries.finish()
    pump(0.1)
    expect(control(identifier: "account-retry-account").map(isEnabled) == true,
      "a completed request restores the retry while the account still reports an error")
    connectionFailure["online"] = .bool(false)
    store.receive(frame: .object(["event": .string("changed"), "value": .object(connectionFailure)]))
    pump(0.1)
    expect(control(identifier: "account-retry-account").map { !isEnabled($0) } == true && retries.calls.count == 1,
      "offline disables retry without initiating another network request")
    store.receive(frame: .object(["event": .string("changed"), "value": fixture]))
    pump(0.2)
    expect(control(identifier: "account-retry-account") == nil,
      "the connection card disappears after a healthy account snapshot")
    let keyboardButton = NSButton(title: "합성 키보드 포커스", target: nil, action: nil)
    keyboardButton.frame = NSRect(x: 0, y: 0, width: 1, height: 1)
    host.addSubview(keyboardButton)
    expect(window.makeFirstResponder(keyboardButton), "synthetic native button receives keyboard focus")
    sendKey("j", code: 38, window: window)
    pump(0.01)
    expect(store.inbox.focusedNotificationID != nil, "actual j key event navigates the inbox while a native button is focused")
    let firstButtons = descendants(host).filter { label($0) == "읽음으로 표시" }
    if firstButtons.count < 2 {
      FileHandle.standardError.write(Data("Synthetic accessibility labels: \(descendants(host).map(label)) window: \(descendants(window).map(label))\n".utf8))
    }
    expect(firstButtons.count >= 2, "actual InboxView exposes visible read controls")
    capture(host, name: "before")
    let began = ProcessInfo.processInfo.systemUptime
    expect(press(firstButtons[0]), "the first actual SwiftUI read button accepts accessibility press")
    pump(until: began + 0.08)
    capture(host, name: "80ms")
    expect(reads.calls.count == 1 && store.inbox.unreadCount == 29, "first button starts the request immediately")
    pump(until: began + 0.17)
    capture(host, name: "170ms")
    pump(until: began + 0.36)
    capture(host, name: "360ms")
    expect(press(firstButtons[1]), "another actual row button remains actionable while a read is pending")
    pump(0.04)
    expect(reads.calls.count == 1 && store.inbox.unreadCount == 28, "rapid second press projects immediately and queues its request")
    window.makeFirstResponder(keyboardButton)
    sendKey("j", code: 38, window: window)
    sendKey("e", code: 14, window: window)
    pump(0.04)
    expect(reads.calls.count == 1 && store.inbox.unreadCount == 27,
      "actual e key event queues another read while a native button owns keyboard focus")
    guard let scroll = scrollView(host), let document = scroll.documentView else {
      fatalError("actual inbox scroll view did not mount")
    }
    let bottom = document.isFlipped ? document.bounds.maxY - scroll.contentView.bounds.height : document.bounds.minY
    scroll.contentView.scroll(to: NSPoint(x: 0, y: bottom))
    scroll.reflectScrolledClipView(scroll.contentView)
    pump(0.04)
    expect(position.offset > 100, "actual inbox can scroll to its last rows during pending reads")
    let all = descendants(host).first { label($0) == "불러온 알림 전체 읽음" }
    if all == nil { FileHandle.standardError.write(Data("Toolbar accessibility labels: \(descendants(host).map(label))\n".utf8)) }
    capture(host, name: "bulk-before")
    let bulkBegan = ProcessInfo.processInfo.systemUptime
    expect(all != nil && press(all!), "mark-all remains actionable during an individual request")
    pump(until: bulkBegan + 0.08)
    capture(host, name: "bulk-80ms")
    expect(store.inbox.unreadCount == 0 && store.inbox.isMarkingAllRead,
      "actual mark-all button projects remaining notifications while its queued request is pending")
    pump(until: bulkBegan + 0.17)
    capture(host, name: "bulk-170ms")
    pump(until: bulkBegan + 0.36)
    capture(host, name: "bulk-360ms")
    pump(0.2)
    capture(host, name: "after")
    expect(descendants(host).filter { label($0) == "읽음으로 표시" }.isEmpty,
      "departed controls leave the accessibility tree")
    expect(position.offset < 1, "emptying the inbox at the bottom clamps the real viewport without leaving a blank gap")
    reads.finish(); pump(0.05)
    expect(reads.calls.count == 2, "queued second row request starts after the first")
    reads.finish(); pump(0.05)
    expect(reads.calls.count == 3, "queued keyboard read starts after both individual requests")
    reads.finish(); pump(0.05)
    expect(reads.calls.count == 4, "queued mark-all starts after individual and keyboard requests")
    reads.finish(); pump(0.1)
    expect(!store.inbox.isMarkingAllRead, "mark-all releases its own duplicate guard")
    var bundleFixture = fixture.object
    var account = fixture["accounts"].array[0].object
    account["id"] = .string("bundle-account")
    bundleFixture["accounts"] = .array([.object(account)])
    bundleFixture["notifications"] = .array((0..<3).map { index in
      var item = notifications[index].object
      item["accountId"] = .string("bundle-account")
      if index < 2 {
        item["title"] = .string("합성 주체님이 댓글을 추가했습니다")
        item["actorName"] = .string("합성 주체")
        item["url"] = .string("https://example.test/browse/TEST-1?focusedCommentId=\(index)")
      }
      return .object(item)
    })
    store.receive(frame: .object(["event": .string("changed"), "value": .object(bundleFixture)]))
    pump(0.4)
    guard let bundleButton = descendants(host).first(where: { label($0) == "묶음 전체 읽음으로 표시" }) else {
      fatalError("actual bundle read button did not mount")
    }
    capture(host, name: "bundle-before")
    let bundleBegan = ProcessInfo.processInfo.systemUptime
    expect(press(bundleButton), "actual bundle read control remains actionable")
    pump(until: bundleBegan + 0.08)
    capture(host, name: "bundle-80ms")
    expect(store.inbox.unreadCount == 1 && reads.calls.last?["ids"].array.count == 2,
      "actual bundle control projects both members through one serialized request")
    pump(until: bundleBegan + 0.17)
    capture(host, name: "bundle-170ms")
    pump(until: bundleBegan + 0.36)
    capture(host, name: "bundle-360ms")
    expect(descendants(host).filter { label($0) == "묶음 전체 읽음으로 표시" }.isEmpty,
      "retired bundle control leaves the real accessibility tree")
    reads.finish(); pump(0.1)
    // A fresh account clears earlier read intents while keeping the real view mounted.
    account["id"] = .string("bundle-open-account")
    bundleFixture["accounts"] = .array([.object(account)])
    bundleFixture["settings"] = .object(["markAsReadOnOpen": .bool(true)])
    bundleFixture["notifications"] = .array(bundleFixture["notifications"]!.array.map { raw in
      var item = raw.object
      item["accountId"] = .string("bundle-open-account")
      return .object(item)
    })
    store.receive(frame: .object(["event": .string("changed"), "value": .object(bundleFixture)]))
    pump(0.4)
    guard let bundle = bundleInbox(store.inbox.notifications).first(where: { $0.items.count == 2 }),
      let disclosure = descendants(host).first(where: { label($0) == "알림 묶음 펼치기" })
    else { fatalError("actual bundle disclosure did not mount") }
    let readsBeforeOpen = reads.calls.count
    expect(press(disclosure), "separate actual disclosure accepts a press")
    pump(0.1)
    expect(store.inbox.expandedBundleIDs.contains(bundle.id) && reads.opens.isEmpty
      && reads.calls.count == readsBeforeOpen, "disclosure expands without opening or reading")
    guard let header = descendants(host).first(where: { label($0) == bundle.title }) else {
      fatalError("actual bundle link button did not mount")
    }
    capture(host, name: "bundle-open-before")
    expect(press(header), "actual bundle title accepts a link press")
    pump(0.08)
    expect(reads.opens.count == 1 && reads.opens[0].first?.string == bundle.openTarget?.destination,
      "actual header opens one representative comment link")
    expect(store.inbox.unreadCount == 1 && reads.calls.last?["ids"].array.count == 2,
      "actual header immediately reads both members while leaving another notification unread")
    pump(0.4)
    capture(host, name: "bundle-open-after")
    expect(descendants(host).allSatisfy { label($0) != bundle.title },
      "read bundle exits the actual view through its existing animation")
    reads.finish(); pump(0.1)
    let workflowTitle = "합성 주체님이 QA 상태, 상태, 댓글 멘션, 첨부파일 항목을 변경했습니다"
    let workflowSummary = ["QA 상태: 검토 중 → 확인 완료", "상태: 진행 중 → 완료", "댓글에서 회원님을 언급했습니다", "첨부파일 1개 추가"]
    let workflowMetadata: JSONValue = .object([
      "id": .string("jira-activity-window:synthetic"), "correlation": .string("activity-window"),
      "title": .string(workflowTitle), "summary": .array(workflowSummary.map(JSONValue.string)),
      "changeCount": .number(4), "hasMention": .bool(true), "attachmentCount": .number(1),
    ])
    account["id"] = .string("workflow-account")
    bundleFixture["accounts"] = .array([.object(account)])
    bundleFixture["notifications"] = .array((0..<4).map { index in
      .object([
        "id": .string("workflow-\(index)"), "accountId": .string("workflow-account"), "product": .string("jira"),
        "actorName": .string("합성 주체"), "title": .string(index == 0 ? "합성 주체님이 댓글에서 회원님을 언급했습니다" : "합성 주체님이 티켓을 변경했습니다"),
        "subjectTitle": .string("합성 QA 확인 작업"), "read": .bool(false),
        "url": .string("https://example.test/browse/TEST-1" + (index == 0 ? "?focusedCommentId=42" : "")),
        "timestamp": .string("2026-11-03T01:00:0\(index)Z"), "jiraActivity": workflowMetadata,
      ])
    })
    store.receive(frame: .object(["event": .string("changed"), "value": .object(bundleFixture)]))
    pump(0.4)
    guard let workflowHeader = descendants(host).first(where: { label($0) == workflowTitle }),
      let workflowBundle = bundleInbox(store.inbox.notifications).first
    else {
      fatalError("actual QA workflow header did not mount")
    }
    expect(!store.inbox.expandedBundleIDs.contains(workflowBundle.id),
      "a new workflow bundle starts collapsed without hiding its summary")
    expect(workflowSummary.allSatisfy { accessibilityValue(workflowHeader).contains($0) },
      "collapsed actual header exposes QA and status transitions, mention and attachment summary")
    capture(host, name: "workflow-collapsed")
    let previousOpens = reads.opens.count
    expect(press(workflowHeader), "actual collapsed workflow title accepts a press")
    pump(0.08)
    expect(reads.opens.count == previousOpens + 1
      && reads.opens.last?.first?.string == "https://example.test/browse/TEST-1?focusedCommentId=42",
      "QA workflow opens one original comment link")
    expect(store.inbox.unreadCount == 0 && reads.calls.last?["ids"].array.count == 4,
      "one workflow press immediately reads all four original activities")
    pump(0.4)
    capture(host, name: "workflow-read")
    expect(descendants(host).allSatisfy { label($0) != workflowTitle },
      "workflow bundle uses the same existing read-exit animation")
    reads.finish(); pump(0.1)
    store.receive(frame: .object(["event": .string("changed"), "value": .object([
      "accounts": .array([]), "notifications": .array([]), "settings": .object([:]), "online": .bool(true),
    ])]))
    let rootHost = NSHostingView(rootView: RootView(store: store).frame(width: 454, height: 500))
    window.contentView = rootHost
    rootHost.layoutSubtreeIfNeeded()
    pump(0.3)
    guard let refresh = descendants(rootHost).first(where: { label($0) == "새로고침" }) else {
      fatalError("actual root refresh button did not mount")
    }
    expect(press(refresh), "actual account-free refresh button accepts its action")
    pump(0.1)
    let close = descendants(rootHost).first { label($0) == "계정 연결 닫기" }
    expect(close != nil, "actual root refresh opens the connection dialog through the existing presentation intent")
    if let close = close { _ = press(close) }
    pump(0.05)
    // SwiftUI can render a snapshot before its onChange animation callback.
    // Exercise that boundary directly, rather than relying on run-loop timing.
    let presentation = InboxExitPresentation()
    let empty = InboxExitInput(rows: [], notifications: [], context: "unread")
    presentation.reconcile(empty, viewportHeight: 500, reduceMotion: false)
    let freshItem = InboxNotification(raw: notifications[0])
    let fresh = InboxExitInput(rows: [.notification(freshItem)], notifications: [freshItem], context: "unread")
    func projectionHost(_ input: InboxExitInput) -> NSHostingView<some View> {
      NSHostingView(rootView: InboxExitRows(input: input, position: position, presentation: presentation,
        header: { _ in EmptyView() }, content: { _, _, _ in Button("새 합성 알림") {} },
        footer: { EmptyView() }).frame(width: 454, height: 500))
    }
    let freshHost = projectionHost(fresh)
    window.contentView = freshHost
    pump(0.2)
    capture(freshHost, name: "current-snapshot")
    expect(descendants(freshHost).contains { label($0) == "새 합성 알림" },
      "actual rows render the current unread snapshot before animation reconciliation")
    presentation.reconcile(fresh, viewportHeight: 500, reduceMotion: false)
    presentation.record(frames: [freshItem.id: CGRect(x: 0, y: 0, width: 454, height: 40)])
    var readItem = freshItem.raw.object
    readItem["read"] = .bool(true)
    presentation.reconcile(InboxExitInput(rows: [], notifications: [InboxNotification(raw: .object(readItem))],
      context: "unread"), viewportHeight: 500, reduceMotion: false)
    pump(0.04)
    expect(presentation.fadingIDs.contains(freshItem.id), "the fixture has a real pending fade")
    let rollbackHost = projectionHost(fresh)
    window.contentView = rollbackHost
    pump(0.02)
    let returned = descendants(rollbackHost).first { label($0) == "새 합성 알림" }
    expect(returned.map(isEnabled) == true,
      "a current unread row stays visible and actionable while an obsolete fade is pending")
    presentation.cancel()
    print("Swift inbox actual UI tests passed: \(checked)")
  }
}
