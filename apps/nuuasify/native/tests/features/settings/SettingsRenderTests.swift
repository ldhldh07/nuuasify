import AppKit
import SwiftUI

@MainActor private func pump(_ seconds: TimeInterval = 0.2) {
  let end = Date().addingTimeInterval(seconds)
  while Date() < end {
    RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.002))
    NSApplication.shared.updateWindows()
  }
}
@MainActor private func descendants(_ object: NSObject) -> [NSObject] {
  let selector = NSSelectorFromString("accessibilityChildren")
  guard object.responds(to: selector),
    let children = object.perform(selector)?.takeUnretainedValue() as? [NSObject] else { return [] }
  return children.flatMap { [$0] + descendants($0) }
}
@MainActor private func stringAttribute(_ object: NSObject, _ name: String) -> String {
  let selector = NSSelectorFromString(name)
  guard object.responds(to: selector) else { return "" }
  return object.perform(selector)?.takeUnretainedValue() as? String ?? ""
}
@MainActor private func label(_ object: NSObject) -> String { stringAttribute(object, "accessibilityLabel") }
@MainActor private func focused(_ object: NSObject) -> Bool {
  let selector = NSSelectorFromString("isAccessibilityFocused")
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
@MainActor private func frame(_ object: NSObject) -> NSRect {
  let selector = NSSelectorFromString("accessibilityFrame")
  typealias Getter = @convention(c) (NSObject, Selector) -> NSRect
  return unsafeBitCast(object.method(for: selector), to: Getter.self)(object, selector)
}
@MainActor private func enabled(_ object: NSObject) -> Bool {
  let selector = NSSelectorFromString("isAccessibilityEnabled")
  typealias Getter = @convention(c) (NSObject, Selector) -> Bool
  return unsafeBitCast(object.method(for: selector), to: Getter.self)(object, selector)
}
@MainActor private func click(_ point: NSPoint, in window: NSWindow) {
  for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
    let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
      windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
    window.sendEvent(event)
  }
  pump(0.1)
}
private final class InputTestWindow: NSWindow {
  override var canBecomeKey: Bool { true }
}
private func rule(_ id: String, _ name: String) -> JSONValue {
  .object(["id": .string(id), "name": .string(name), "enabled": .bool(true),
    "pattern": .string("(?<actor>.+)"), "flags": .string("s"), "titleTemplate": .string("${actor}")])
}
@main struct SettingsRenderTests {
  @MainActor static func main() {
    guard CommandLine.arguments.contains("--gui-session") else {
      fatalError("Settings render tests require --gui-session and an unlocked graphical session")
    }
    NSApplication.shared.setActivationPolicy(.prohibited)
    NSApplication.shared.finishLaunching()
    NSApplication.shared.accessibilitySetValue(true,
      forAttribute: NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface"))
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message)
      checked += 1
    }
    let fixture: JSONValue = .object(["accounts": .array([]), "notifications": .array([]),
      "online": .bool(true), "settings": .object(["notificationRules": .array([
        rule("a", "Synthetic A"), rule("b", "Synthetic B")])])])
    let store = AppStore(request: { method, _ in method == "state" ? fixture : .null }, openURL: { _, _ in })
    let startup = Task { await store.start() }
    pump(0.1)
    store.selectPage(.settings)
    let window = InputTestWindow(contentRect: NSRect(x: 0, y: 0, width: 500, height: 700),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    let host = NSHostingView(rootView: RootView(store: store).frame(width: 500, height: 700))
    window.contentView = host
    window.orderBack(nil)
    defer {
      startup.cancel()
      NSApplication.shared.setActivationPolicy(.prohibited)
      window.contentView = nil
      window.close()
    }
    host.layoutSubtreeIfNeeded()
    pump(0.4)
    func button(_ text: String) -> NSObject {
      guard let object = descendants(host).first(where: { label($0) == text }) else {
        fatalError("Missing actual button \(text); labels: \(descendants(host).map(label))")
      }
      return object
    }
    func summary(_ name: String) -> NSObject {
      guard let object = descendants(host).first(where: {
        stringAttribute($0, "accessibilityRole") == "AXButton"
          && label($0).contains(name) && label($0).contains(" / ")
      }) else { fatalError("Missing summary \(name); labels: \(descendants(host).map(label))") }
      return object
    }
    func expectSummaryFocus(_ name: String, _ message: String) {
      let object = summary(name)
      if !focused(object) {
        FileHandle.standardError.write(Data("Focus diagnostics: responder=\(String(describing: window.firstResponder)); AX=\(descendants(host).filter(focused).map(label))\n".utf8))
      }
      expect(focused(object), message)
    }
    expect(press(button("규칙 편집")), "actual editor toggle accepts AX press")
    pump()
    expect(press(button("규칙 추가")), "actual add action accepts AX press")
    pump(0.4)
    expect(store.rules.drafts.count == 3, "actual add action inserts exactly one rule")
    expect((window.firstResponder as? NSTextView)?.string == "새 규칙",
      "actual added rule name becomes the window field editor responder")
    expect(press(button("새 규칙 규칙 위로")), "actual move action accepts AX press")
    pump(0.3)
    expect(store.rules.drafts[1].name == "새 규칙", "actual move preserves the same rule identity")
    expectSummaryFocus("새 규칙", "actual move restores focus to the moved summary")
    expect(press(button("새 규칙 규칙 삭제")), "actual remove action accepts AX press")
    pump(0.3)
    expectSummaryFocus("Synthetic B", "actual delete restores focus to the adjacent surviving summary")
    expect(press(button("알림에 표시할 문구 수정")), "actual nested display disclosure opens")
    pump()
    expect(press(button("고급: 댓글 인식 패턴 수정")), "actual nested advanced disclosure opens")
    pump()
    expect(press(button("이름을 넣었는데 알림이 남아 있나요?")), "actual help disclosure opens")
    pump()
    let identity = store.rules.drafts[1].id
    expect(store.rules.isExpanded(.display(identity)) && store.rules.isExpanded(.advanced(identity))
      && store.rules.isExpanded(.help), "actual disclosure presses update the stable presentation owner")
    expect(press(button("편집기 접기")), "actual editor closes")
    pump()
    expect(press(button("규칙 편집")), "actual editor remounts")
    pump(0.3)
    expect(descendants(host).contains { label($0) == "알림 제목 템플릿" }
      && descendants(host).contains { label($0) == "댓글 인식 정규식" },
      "nested display and advanced fields remount expanded after editor teardown")
    expect(press(button("알림")), "actual navigation leaves settings")
    pump()
    expect(press(button("설정")), "actual navigation returns to settings")
    pump(0.3)
    expect(store.rules.drafts[1].id == identity && store.rules.isExpanded(.help),
      "page remount retains the draft identity and global disclosure")
    expect(descendants(host).contains { label($0) == "알림 제목 템플릿" }
      && descendants(host).contains { label($0) == "댓글 인식 정규식" },
      "actual settings page remount preserves nested expanded fields")
    expect(press(button("Synthetic B 규칙 삭제")), "actual last-position delete accepts its action")
    pump(0.3)
    expectSummaryFocus("Synthetic A", "actual last-position delete focuses the preceding summary")
    expect(press(button("Synthetic A 규칙 삭제")), "actual final delete accepts its action")
    pump(0.3)
    expect(store.rules.drafts.isEmpty && focused(button("규칙 추가")),
      "deleting the final actual rule focuses the remaining add action")
    store.receive(frame: .object(["event": .string("changed"), "value": .object([
      "accounts": .array([.object(["id": .string("input-account"), "provider": .string("atlassian"), "lastSyncAt": .number(1)])]),
      "notifications": .array([]), "online": .bool(true), "settings": .object([:]),
    ])]))
    store.selectPage(.inbox)
    pump(0.3)
    for (title, unreadOnly) in [("전체", false), ("미읽음", true)] {
      let tabFrame = window.convertFromScreen(frame(button(title)))
      for offset in [NSPoint(x: -21, y: 0), NSPoint(x: 21, y: 0), NSPoint(x: 0, y: -10), NSPoint(x: 0, y: 10)] {
        store.inbox.setInboxMode(!unreadOnly)
        pump(0.05)
        click(NSPoint(x: tabFrame.midX + offset.x, y: tabFrame.midY + offset.y), in: window)
        expect(store.inbox.unreadOnly == unreadOnly, "pointer press in \(title) padding switches the inbox mode")
      }
    }
    expect(press(button("검색")), "actual search action opens its field")
    pump(0.3)
    expect(enabled(button("검색어 지우기")), "search clear stays visible and enabled before an IME commits its first character")
    guard let editor = window.firstResponder as? NSTextView else { fatalError("Search field editor did not receive focus") }
    editor.insertText("합성 검색어", replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
    pump(0.2)
    expect(store.query == "합성 검색어", "actual field editor publishes committed search input")
    let clearFrame = window.convertFromScreen(frame(button("검색어 지우기")))
    click(NSPoint(x: clearFrame.midX, y: clearFrame.midY), in: window)
    expect(store.query.isEmpty && editor.string.isEmpty && window.firstResponder === editor,
      "pointer clear removes the committed query while keeping its field editor focused")
    editor.setMarkedText("백혜인", selectedRange: NSRange(location: 3, length: 0),
      replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
    pump(0.2)
    expect(editor.hasMarkedText() && store.query.isEmpty,
      "actual Korean composition can exist before the search binding publishes a value")
    NSApplication.shared.setActivationPolicy(.accessory)
    NSApplication.shared.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
    pump(0.3)
    if NSApp.keyWindow === window {
      expect(press(button("검색어 지우기")), "actual clear action accepts a press during Korean composition")
      pump(0.2)
      expect(store.query.isEmpty && editor.string.isEmpty && !editor.hasMarkedText() && window.firstResponder === editor,
        "clear removes pending Korean composition and preserves search focus")
      editor.setMarkedText("백혜인", selectedRange: NSRange(location: 3, length: 0),
        replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
      pump(0.2)
      click(NSPoint(x: clearFrame.midX, y: clearFrame.midY), in: window)
      expect(store.query.isEmpty && editor.string.isEmpty && !editor.hasMarkedText() && window.firstResponder === editor,
        "pointer clear removes pending Korean composition and preserves search focus")
    } else {
      print("SKIP: Korean composition clear needs an active application key window")
    }
    print("Swift settings actual UI tests passed: \(checked)")
  }
}
