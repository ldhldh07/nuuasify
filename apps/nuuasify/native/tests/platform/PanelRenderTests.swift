import AppKit
import SwiftUI

@MainActor private func pump() {
  let until = Date().addingTimeInterval(0.25)
  while Date() < until {
    RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.005))
    NSApp.updateWindows()
  }
}

@MainActor private func descendants(_ object: NSObject) -> [NSObject] {
  let selector = NSSelectorFromString("accessibilityChildren")
  guard object.responds(to: selector),
    let children = object.perform(selector)?.takeUnretainedValue() as? [NSObject]
  else { return [] }
  return children.flatMap { [$0] + descendants($0) }
}

@main struct PanelRenderTests {
  @MainActor static func main() {
    NSApplication.shared.setActivationPolicy(.prohibited)
    NSApplication.shared.finishLaunching()
    NSApp.perform(NSSelectorFromString("accessibilitySetValue:forAttribute:"),
      with: NSNumber(value: true), with: "AXEnhancedUserInterface")
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message)
      checked += 1
    }
    let store = AppStore(request: { _, _ in .null }, openURL: { _, _ in })
    let panel = NativePanel(rootView: RootView(store: store))
    defer { panel.contentView = nil; panel.close() }
    panel.orderBack(nil)
    expect(panel.frame.size == NSSize(width: 500, height: 400), "original default size")
    expect(panel.styleMask.contains(.resizable), "native edge resizing enabled")
    let visible = CGRect(x: -900, y: 0, width: 1440, height: 875)
    let anchor = CGRect(x: 100, y: 875, width: 24, height: 25)
    panel.position(anchor: anchor, visible: visible)
    func snapshot(online: Bool, readSyncNeedsAttention: Bool = false) {
      let account: JSONValue = .object([
        "id": .string("sample"), "provider": .string("atlassian"),
        "name": .string("합성 계정"), "baseUrl": .string("https://example.atlassian.net"),
        "error": .string(String(repeating: "합성 네트워크 오류 ", count: 50)),
        "unreadComplete": .bool(true), "lastSyncAt": .number(1),
        "readSyncNeedsAttention": .bool(readSyncNeedsAttention), "pendingReadCount": .number(2),
      ])
      store.receive(frame: .object(["event": .string("changed"), "value": .object([
        "online": .bool(online), "accounts": .array([account]),
        "notifications": .array([]), "settings": .object([:]),
      ])]))
      pump()
    }
    for height in [400.0, 650.0, 320.0] {
      panel.setContentSize(NSSize(width: 500, height: height))
      panel.position(anchor: anchor, visible: visible)
      let frame = panel.frame
      for online in [true, false, true] {
        snapshot(online: online)
        expect(panel.frame == frame, "network changes must not resize or move the panel at height \(height)")
        expect(panel.minSize.height <= 320 && panel.maxSize.width == 500,
          "SwiftUI must not replace platform resize bounds")
        for page in [AppPage.accounts, .work, .settings, .inbox] {
          store.selectPage(page)
          pump()
          expect(panel.frame == frame, "tab changes preserve user height")
        }
      }
      guard let viewport = panel.contentView, let hosting = viewport.subviews.first else {
        preconditionFailure("missing hosting viewport")
      }
      expect(hosting.frame == viewport.bounds, "hosting follows viewport without replacing its root")
      panel.orderOut(nil); panel.orderBack(nil)
      panel.position(anchor: anchor, visible: visible)
      expect(panel.frame.size.height == height, "hide/show preserves height during this launch")
    }
    snapshot(online: false)
    guard let root = panel.contentView, let detail = descendants(root).first(where: { element in
      let selector = NSSelectorFromString("accessibilityLabel")
      return element.responds(to: selector)
        && element.perform(selector)?.takeUnretainedValue() as? String == "오류 상세"
        && element.responds(to: NSSelectorFromString("accessibilityPerformPress"))
    }) else { preconditionFailure("missing error disclosure") }
    let beforeDisclosure = panel.frame
    let press = NSSelectorFromString("accessibilityPerformPress")
    typealias Press = @convention(c) (NSObject, Selector) -> Bool
    expect(unsafeBitCast(detail.method(for: press), to: Press.self)(detail, press),
      "long error detail opens through real accessibility action")
    pump()
    expect(panel.frame == beforeDisclosure, "expanded long error remains inside scrollable viewport")
    func button(_ label: String) -> NSObject? {
      descendants(root).first { element in
        let selector = NSSelectorFromString("accessibilityLabel")
        return element.responds(to: press) && element.responds(to: selector)
          && element.perform(selector)?.takeUnretainedValue() as? String == label
      }
    }
    func pressButton(_ label: String) -> Bool {
      guard let element = button(label) else { return false }
      return unsafeBitCast(element.method(for: press), to: Press.self)(element, press)
    }
    snapshot(online: true, readSyncNeedsAttention: true)
    expect(pressButton("읽음 동기화"), "read sync opens from the status bar")
    pump()
    expect(button("동기화 다시 시도") != nil, "retry is visible before the request")
    store.operations.busy.insert("retry-sample")
    pump()
    expect(button("동기화 중") != nil, "retry reflects the running request before any new account snapshot")
    store.operations.busy.remove("retry-sample")
    pump()
    expect(button("동기화 다시 시도") != nil, "retry returns when the request ends with unread changes still pending")
    expect(pressButton("읽음 동기화 상세 닫기"), "read sync details can be closed")
    pump()
    expect(button("동기화 다시 시도") == nil, "retry disappears when details are closed")
    expect(panel.frame == beforeDisclosure, "read sync details do not resize the panel")
    panel.setContentSize(NSSize(width: 500, height: 2000))
    panel.position(anchor: anchor, visible: visible)
    expect(panel.frame.height == 859 && visible.contains(panel.frame), "oversized frame fits current screen")
    let small = CGRect(x: -500, y: -300, width: 350, height: 280)
    panel.position(anchor: nil, visible: small)
    expect(panel.frame.size == NSSize(width: 334, height: 264) && small.contains(panel.frame),
      "small display keeps consistent bounds below normal minimum")
    expect(panel.minSize == panel.maxSize, "small screen cannot have contradictory resize limits")
    let reopened = NativePanel(rootView: RootView(store: store))
    expect(reopened.frame.size == NSSize(width: 500, height: 400), "a new panel starts at original default")
    reopened.contentView = nil; reopened.close()
    print("Swift production panel render checks: \(checked) passed")
  }
}
