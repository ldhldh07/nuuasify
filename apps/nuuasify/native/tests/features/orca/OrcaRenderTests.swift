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
@MainActor private func enabled(_ object: NSObject) -> Bool {
  let selector = NSSelectorFromString("isAccessibilityEnabled")
  guard object.responds(to: selector) else { return false }
  typealias Getter = @convention(c) (NSObject, Selector) -> Bool
  return unsafeBitCast(object.method(for: selector), to: Getter.self)(object, selector)
}
private func fixture(_ revision: Int, enabled: Bool = false, manyJobs: Bool = false,
  emptyRepositories: Bool = false) -> JSONValue {
  let jobs: [JSONValue] = (manyJobs ? Array(0..<25) : Array(0..<3)).map { index in
    .object([
      "id": .string("synthetic-job-\(index)"), "kind": .string("review"),
      "reference": .string("!\(index + 1)"), "title": .string("합성 리뷰 작업 \(index)"),
      "status": .string(index == 0 ? "failed" : index == 1 ? "uncertain" : "completed"),
      "message": .string(index == 0 ? "합성 연결 실패" : "합성 작업 상태"),
      "worktreeId": .string(""), "worktreePath": .string(""), "agentHandle": .string(""),
    ])
  }
  return .object([
    "revision": .number(Double(revision)), "configRevision": .number(enabled ? 1 : 0),
    "config": .object([
      "enabled": .bool(enabled), "reviewAction": .string("prepare"),
      "assignmentAction": .string("prepare"), "agent": .string("codex"), "jiraRoutes": .array([]),
    ]), "repositories": .array(emptyRepositories ? [] : [.object([
      "id": .string("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), "name": .string("합성 저장소"),
      "path": .string("/synthetic/repository"), "remote": .string("https://git.example.test/team/project.git"),
    ])]), "jobs": .array(jobs), "error": .string(""),
  ])
}
private actor Requests {
  var methods: [String] = []
  func request(_ method: String) -> JSONValue {
    methods.append(method)
    return fixture(method == "orca-configure" ? 3 : 2, enabled: method == "orca-configure")
  }
}

@main struct OrcaRenderTests {
  @MainActor static func main() {
    guard CommandLine.arguments.contains("--gui-session") else {
      fatalError("Orca render tests require --gui-session and an unlocked graphical session")
    }
    NSApplication.shared.setActivationPolicy(.prohibited)
    NSApplication.shared.finishLaunching()
    NSApplication.shared.accessibilitySetValue(true,
      forAttribute: NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface"))
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message); checked += 1
    }
    let requests = Requests()
    let operations = NativeOperations(request: { method, _ in await requests.request(method) }, openURL: { _, _ in })
    let store = OrcaIntegrationStore(operations: operations)
    store.receive(fixture(1))
    let host = NSHostingView(rootView: OrcaIntegrationView(store: store).padding(18).frame(width: 426)
      .foregroundColor(AppTheme.text).background(AppTheme.canvas).preferredColorScheme(.light))
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 426, height: 1000),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.contentView = host
    window.orderBack(nil)
    defer { window.contentView = nil; window.close() }
    host.layoutSubtreeIfNeeded()
    pump(0.4)
    func control(_ text: String) -> NSObject {
      let matches = descendants(host).filter { label($0) == text }
      let interactiveRoles = ["AXButton", "AXDisclosureTriangle", "AXCheckBox", "AXSwitch", "AXPopUpButton", "AXTextField"]
      let interactive = matches.first { object in
        let selector = NSSelectorFromString("accessibilityRole")
        guard object.responds(to: selector), let role = object.perform(selector)?.takeUnretainedValue() as? String else { return false }
        return interactiveRoles.contains(role)
      }
      guard let object = interactive ?? matches.first else {
        fatalError("Missing actual control \(text); labels: \(descendants(host).map(label))")
      }
      return object
    }
    func snapshot(_ suffix: String) {
      guard let argument = CommandLine.arguments.first(where: { $0.hasPrefix("--snapshot=") }) else { return }
      let destination = URL(fileURLWithPath: String(argument.dropFirst("--snapshot=".count))).deletingPathExtension().appendingPathExtension(suffix + ".png").standardizedFileURL
      guard destination.path.contains("/.workflow/orca-workflow/"), destination.pathExtension == "png",
        let image = host.bitmapImageRepForCachingDisplay(in: host.bounds) else {
        fatalError("Synthetic screenshots must be under .workflow/orca-workflow")
      }
      host.cacheDisplay(in: host.bounds, to: image)
      do {
        try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard let data = image.representation(using: .png, properties: [:]) else { fatalError("PNG encoding failed") }
        try data.write(to: destination)
        print("Synthetic Orca settings snapshot: \(destination.path)")
      } catch { fatalError("Synthetic screenshot failed: \(error)") }
    }
    snapshot("collapsed")
    expect(!descendants(host).contains { label($0) == "재시도" || label($0).contains("합성 리뷰 작업") },
      "recent history starts collapsed without exposing job rows or retry controls")
    expect(press(control("최근 자동화 작업 3개")), "history disclosure accepts an actual accessibility press")
    pump()
    expect(!enabled(control("연동 설정 저장")), "save is disabled before any config changes")
    expect(press(control("Orca 저장소 확인")), "explicit discovery accepts an actual accessibility press")
    pump()
    expect(store.state?.revision == 2 && store.repositories.count == 1, "discovery updates actual rendered store state")
    expect(enabled(control("Orca 연동 사용")), "enable setting has a named and enabled actual accessibility control")
    // Configure this fixture through the store; action assertions below use actual buttons.
    store.draft.enabled = true
    pump()
    expect(store.draft.enabled && enabled(control("연동 설정 저장")), "the toggle changes only the draft and enables save")
    expect(press(control("연동 설정 저장")), "save accepts an actual accessibility press")
    pump()
    expect(!store.hasChanges && store.state?.config.enabled == true, "actual save adopts the accepted server config")
    expect(press(control("Jira 프로젝트 연결 추가")), "route add accepts an actual accessibility press")
    pump()
    expect(store.draft.jiraRoutes.count == 1 && !enabled(control("연동 설정 저장")), "incomplete route disables actual save")
    _ = control("Jira 호스트")
    _ = control("Jira 프로젝트 키")
    expect(enabled(control("티켓 제목 접두어")), "title routing has an enabled and named actual text field")
    store.draft.jiraRoutes[0].host = "jira.example.test"
    store.draft.jiraRoutes[0].project = "QA"
    store.draft.jiraRoutes[0].repoId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    store.draft.jiraRoutes[0].titlePrefix = "[Portal]"
    pump()
    expect(enabled(control("연동 설정 저장")), "a complete title-specific rule enables the actual save button")
    expect(descendants(host).contains { label($0).contains("비우면 프로젝트 기본 연결") },
      "actual form explains default routing and prefix precedence")
    snapshot("title-route")
    expect(press(control("삭제")), "route delete accepts an actual accessibility press")
    pump()
    expect(store.draft.jiraRoutes.isEmpty, "route delete removes the displayed draft")
    expect(descendants(host).filter { label($0) == "재시도" }.count == 1,
      "only the safely failed job exposes a retry control, uncertain job does not")
    expect(descendants(host).contains { label($0).contains("중복 실행을 막기 위해 재시도하지 않습니다") },
      "uncertain result renders inspection guidance")
    snapshot("expanded")
    store.receive(fixture(4, enabled: true, manyJobs: true))
    pump()
    expect(descendants(host).contains { label($0).contains("이전 작업 5개가 더 있어요") },
      "actual render exposes the omitted history count")
    expect(!descendants(host).contains { label($0).contains("합성 리뷰 작업 20") },
      "actual view excludes jobs beyond the twenty-row limit")
    expect(press(control("최근 자동화 작업 25개")), "updated history count retains the same expanded disclosure")
    pump()
    expect(!descendants(host).contains { label($0) == "재시도"
      || label($0).contains("합성 리뷰 작업") || label($0).contains("이전 작업 5개") },
      "collapsing removes all history details from the actual accessibility tree")
    store.receive(fixture(5, enabled: true, emptyRepositories: true))
    pump()
    expect(descendants(host).contains { label($0) == "저장소를 아직 확인하지 않았어요." }
      && !descendants(host).contains { label($0) == "확인된 저장소 0개" },
      "an empty runtime cache does not claim Orca has zero registered repositories")
    print("Swift Orca actual UI tests passed: \(checked)")
  }
}
