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
@MainActor private func label(_ object: NSObject) -> String {
  for name in ["accessibilityLabel", "accessibilityTitle", "accessibilityValue"] {
    let selector = NSSelectorFromString(name)
    if object.responds(to: selector),
      let text = object.perform(selector)?.takeUnretainedValue() as? String, !text.isEmpty { return text }
  }
  return ""
}
@MainActor private func press(_ object: NSObject) -> Bool {
  let selector = NSSelectorFromString("accessibilityPerformPress")
  guard object.responds(to: selector) else { return false }
  typealias Action = @convention(c) (NSObject, Selector) -> Bool
  return unsafeBitCast(object.method(for: selector), to: Action.self)(object, selector)
}
@main struct AccountRecoveryRenderTests {
  @MainActor static func main() {
    guard CommandLine.arguments.contains("--gui-session") else { fatalError("GUI session required") }
    NSApplication.shared.setActivationPolicy(.prohibited)
    NSApplication.shared.finishLaunching()
    NSApplication.shared.accessibilitySetValue(true,
      forAttribute: NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface"))
    var opened: [(String, Bool)] = []
    let store = AppStore(request: { _, _ in .null }, openURL: { opened.append(($0, $1)) })
    var checked = 0
    func expect(_ condition: Bool, _ message: String) { precondition(condition, message); checked += 1 }
    func view(_ error: String, online: Bool = true) -> some View {
      _ = store.session.applySnapshot(.object(["online": .bool(online), "accounts": .array([]), "notifications": .array([])]))
      let account = ConnectedAccount(raw: .object(["id": .string("synthetic"), "name": .string("합성 Atlassian 계정"),
        "provider": .string("atlassian"), "error": .string(error)]))
      return AccountErrorView(store: store, account: account).padding(12).frame(width: 390)
        .background(AppTheme.canvas).foregroundColor(AppTheme.text).preferredColorScheme(.light)
    }
    let authError = "Atlassian 요청이 거부됐어요. 이메일, 토큰 범위와 계정 권한을 확인해 주세요."
    let host = NSHostingView(rootView: view(authError))
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 390, height: 400),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false; window.contentView = host; window.orderBack(nil)
    defer { window.contentView = nil; window.close() }
    func update() { host.layoutSubtreeIfNeeded(); pump() }
    func button(_ text: String, in root: NSObject) -> NSObject {
      guard let result = descendants(root).first(where: { label($0) == text && $0.responds(to: NSSelectorFromString("accessibilityPerformPress")) })
      else { fatalError("Missing control \(text): \(descendants(root).map(label))") }
      return result
    }
    func snapshot(_ name: String) {
      guard let argument = CommandLine.arguments.first(where: { $0.hasPrefix("--snapshot-dir=") }) else { return }
      let directory = URL(fileURLWithPath: String(argument.dropFirst("--snapshot-dir=".count))).standardizedFileURL
      precondition(directory.path.contains("/.workflow/account-recovery/"))
      let image = host.bitmapImageRepForCachingDisplay(in: host.bounds)!
      host.cacheDisplay(in: host.bounds, to: image)
      try! FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      try! image.representation(using: .png, properties: [:])!.write(to: directory.appendingPathComponent(name + ".png"))
    }
    update()
    snapshot("credentials")
    expect(press(button("API 토큰 관리, 브라우저에서 열기", in: host)), "actual credential link accepts accessibility press")
    expect(opened.last?.0 == "https://id.atlassian.com/manage-profile/security/api-tokens" && opened.last?.1 == true,
      "credential link opens exact official issuer in background")
    expect(press(button("계정 연결 도움말, 브라우저에서 열기", in: host)), "actual help accepts accessibility press")
    expect(opened.last?.0 == AccountRecovery.helpPage.absoluteString && opened.last?.1 == true, "help link preserves window")
    _ = button("다시 연결", in: host)
    let transient = "Atlassian 서비스에 일시적인 오류가 발생했어요. 잠시 후 다시 시도해 주세요."
    host.rootView = view(transient); update(); snapshot("server")
    expect(!descendants(host).contains { label($0).contains("API 토큰 관리") }, "server failure does not prompt token changes")
    _ = button("계정 연결 도움말, 브라우저에서 열기", in: host)
    host.rootView = view(authError, online: false); update()
    expect(!descendants(host).contains { label($0).contains("브라우저에서 열기") }, "offline guidance preserves network recovery")
    _ = store.session.applySnapshot(.object(["online": .bool(true), "accounts": .array([]), "notifications": .array([])]))
    store.operations.error = authError
    let root = NSHostingView(rootView: RootView(store: store).frame(width: 500, height: 400))
    window.contentView = root; root.layoutSubtreeIfNeeded(); pump()
    expect(press(button("API 토큰 관리, 브라우저에서 열기", in: root)), "read operation authentication error also offers credential recovery")
    store.operations.error = transient; pump()
    expect(!descendants(root).contains { label($0).contains("API 토큰 관리") }, "read operation server error does not prompt token changes")
    print("Swift account recovery UI checks passed: \(checked)")
  }
}
