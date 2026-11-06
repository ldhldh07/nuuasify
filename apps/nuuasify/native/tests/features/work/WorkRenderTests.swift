import AppKit
import SwiftUI

@MainActor private func pump(_ seconds: TimeInterval = 0.02) {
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
@MainActor private func attribute(_ object: NSObject, _ name: String) -> String {
  let selector = NSSelectorFromString(name)
  guard object.responds(to: selector) else { return "" }
  return object.perform(selector)?.takeUnretainedValue() as? String ?? ""
}
@MainActor private func press(_ object: NSObject) -> Bool {
  let selector = NSSelectorFromString("accessibilityPerformPress")
  guard object.responds(to: selector) else { return false }
  typealias Action = @convention(c) (NSObject, Selector) -> Bool
  return unsafeBitCast(object.method(for: selector), to: Action.self)(object, selector)
}
private final class WorkTestWindow: NSWindow {
  override var canBecomeKey: Bool { true }
}
@MainActor private func focus(_ object: NSObject) -> Bool {
  let selector = NSSelectorFromString("setAccessibilityFocused:")
  guard object.responds(to: selector) else { return false }
  typealias Setter = @convention(c) (NSObject, Selector, Bool) -> Void
  unsafeBitCast(object.method(for: selector), to: Setter.self)(object, selector, true)
  return true
}
@MainActor private func moveRight(in window: NSWindow) {
  let key = "\u{f703}"
  let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
    context: nil, characters: key, charactersIgnoringModifiers: key, isARepeat: false, keyCode: 124)!
  window.sendEvent(event)
}
private let account: JSONValue = .object([
  "id": .string("render-work"), "provider": .string("atlassian"), "lastSyncAt": .number(1),
])
private func board(_ mode: String) -> JSONValue {
  let mine = mode == "mine"
  let issue: JSONValue = .object([
    "accountId": .string("render-work"), "assignedToMe": .bool(true),
    "statusCategory": .string("indeterminate"), "status": .string("진행 중"),
  ])
  let mr: JSONValue = .object([
    "id": .number(1), "title": .string("합성 리뷰 요청"), "state": .string("opened"),
    "url": .string("https://git.example.test/team/project/-/merge_requests/1"),
  ])
  return .object([
    "mine": .number(1), "reviews": .number(10), "total": .number(11),
    "cards": .array((0..<(mine ? 1 : 10)).map { index in .object([
      "id": .string(mine ? "mine-only" : "review-\(index)"), "key": .string(mine ? "DEMO-1" : "DEMO-2"),
      "title": .string(mine ? "합성 내 업무" : "합성 리뷰 요청"),
      "url": .string("https://team.example.test/browse/DEMO-1"),
      "issue": mine ? issue : .null,
      "relationships": .array(mine ? [.string("assignee")] : []),
      "actions": .array([.string(mine ? "assigned" : "review")]),
      "mergeRequests": .array(mine ? [] : [mr]), "notifications": .array([]),
    ]) }),
  ])
}
// Hold the existing local projection, without changing provider/network behavior.
private actor RenderReplies {
  private var holdsNext = false
  private var pending: (String, CheckedContinuation<JSONValue, Never>)?
  var waiting: Bool { pending != nil }
  func holdNext() { holdsNext = true }
  func finish() {
    guard let (mode, continuation) = pending else { return }
    pending = nil
    continuation.resume(returning: board(mode))
  }
  func request(_ method: String, _ args: [JSONValue]) async -> JSONValue {
    if method == "state" {
      return .object(["accounts": .array([account]), "notifications": .array([]),
        "online": .bool(true), "settings": .object([:])])
    }
    if method == "work" { return .object(["loaded": .bool(true), "accounts": .array([account])]) }
    guard method == "workboard" else { return .null }
    let mode = args.first?["mode"].string ?? "mine"
    if holdsNext {
      holdsNext = false
      return await withCheckedContinuation { pending = (mode, $0) }
    }
    return board(mode)
  }
}

@main struct WorkRenderTests {
  @MainActor static func main() throws {
    guard CommandLine.arguments.contains("--gui-session") else {
      fatalError("Work render tests require --gui-session and an unlocked graphical session")
    }
    NSApplication.shared.setActivationPolicy(.prohibited)
    NSApplication.shared.finishLaunching()
    NSApplication.shared.accessibilitySetValue(true,
      forAttribute: NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface"))
    let replies = RenderReplies()
    let store = AppStore(request: { method, args in await replies.request(method, args) }, openURL: { _, _ in })
    let startup = Task { await store.start() }
    pump(0.15)
    store.selectPage(.work)
    let window = WorkTestWindow(contentRect: NSRect(x: 0, y: 0, width: 500, height: 700),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    let host = NSHostingView(rootView: RootView(store: store).frame(width: 500, height: 700))
    window.contentView = host
    window.orderBack(nil)
    defer { startup.cancel(); NSApplication.shared.setActivationPolicy(.prohibited); window.contentView = nil; window.close() }
    pump(0.35)
    func labels() -> [String] { descendants(host).map { attribute($0, "accessibilityLabel") } }
    func contains(_ text: String) -> Bool { labels().contains { $0.contains(text) } }
    func clickTab(_ title: String) {
      guard let button = descendants(host).first(where: {
        attribute($0, "accessibilityRole") == "AXButton" && attribute($0, "accessibilityLabel").hasPrefix(title)
      }) else { fatalError("Missing actual tab \(title); labels=\(labels())") }
      precondition(press(button), "Actual tab accepts AX press")
    }
    let evidence = ProcessInfo.processInfo.environment["NUUASIFY_WORK_RENDER_EVIDENCE"].map {
      URL(fileURLWithPath: $0, isDirectory: true)
    }
    if let evidence { try FileManager.default.createDirectory(at: evidence, withIntermediateDirectories: true) }
    func capture(_ name: String) throws {
      guard let evidence, let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return }
      host.cacheDisplay(in: host.bounds, to: bitmap)
      try bitmap.representation(using: .png, properties: [:])?.write(to: evidence.appendingPathComponent(name + ".png"))
    }
    precondition(contains("진행 중") && !contains("합성 내 업무"), "Initial real work group is collapsed")
    precondition(!contains("담당 업무와 리뷰 요청을 가져오고 있어요."), "Initial board has settled")
    try capture("before")
    func tabWidth() -> CGFloat {
      guard let wrapper = descendants(host).first(where: { attribute($0, "accessibilityLabel") == "업무 보기" }) else {
        fatalError("Actual work segmented wrapper is missing")
      }
      let selector = NSSelectorFromString("accessibilityFrame")
      precondition(wrapper.responds(to: selector), "Actual wrapper provides a measured frame")
      typealias Getter = @convention(c) (NSObject, Selector) -> NSRect
      let width = unsafeBitCast(wrapper.method(for: selector), to: Getter.self)(wrapper, selector).width
      precondition(width > 0, "Actual wrapper frame has a positive width")
      return width
    }
    var widths = [tabWidth()]
    var samples: [[String: Any]] = []
    var reviewVisibleAfterCommit = false
    for (next, title, current) in [("reviews", "리뷰 요청", "mine"), ("mine", "내 업무", "reviews")] {
      let hold = Task { await replies.holdNext() }
      pump()
      _ = hold
      clickTab(title)
      for index in 0..<10 {
        pump()
        widths.append(tabWidth())
        let skeleton = contains("담당 업무와 리뷰 요청을 가져오고 있어요.")
        let matchingContent = current == "mine"
          ? contains("진행 중") && !contains("합성 내 업무") && !contains("합성 리뷰 요청")
          : contains("합성 리뷰 요청") && !contains("진행 중")
        samples.append(["target": next, "mode": store.work.mode, "skeleton": skeleton,
          "matchesCommittedContent": matchingContent && store.work.mode == current])
        if index == 2 { try capture("pending-" + next) }
      }
      var waiting = false
      Task { waiting = await replies.waiting }
      pump()
      precondition(waiting, "Actual tab requests the held local projection")
      Task { await replies.finish() }
      for _ in 0..<10 { pump(); widths.append(tabWidth()) }
      if next == "reviews" {
        reviewVisibleAfterCommit = store.work.mode == "reviews" && contains("합성 리뷰 요청") && !contains("진행 중")
      }
      try capture("settled-" + next)
    }
    let report: [String: Any] = [
      "maxFrameWidthDelta": (widths.max() ?? 0) - (widths.min() ?? 0),
      "wrapperWidths": widths,
      "sampleCount": samples.count,
      "pendingSkeletonFrames": samples.filter { $0["skeleton"] as? Bool == true }.count,
      "mismatchedFrames": samples.filter { $0["matchesCommittedContent"] as? Bool != true }.count,
      "collapsedAfterReturn": store.work.mode == "mine" && contains("진행 중") && !contains("합성 내 업무"),
      "reviewVisibleAfterCommit": reviewVisibleAfterCommit, "samples": samples,
    ]
    let data = try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
    if let evidence { try data.write(to: evidence.appendingPathComponent("render.json")) }
    print(String(decoding: data, as: UTF8.self))
    precondition((report["maxFrameWidthDelta"] as? CGFloat ?? .infinity) <= 0.5,
      "Actual segmented wrapper width stays fixed across short and overflowing tabs")
    precondition(report["pendingSkeletonFrames"] as? Int == 0, "Pending tabs never replace loaded content with skeletons")
    precondition(report["mismatchedFrames"] as? Int == 0, "Pending tabs retain their matching committed content")
    precondition(reviewVisibleAfterCommit && report["collapsedAfterReturn"] as? Bool == true,
      "Target content commits and collapsed groups survive the round trip")
    // Selection may commit asynchronously; keyboard focus must still advance by
    // each requested step instead of repeatedly reading the old committed mode.
    NSApplication.shared.setActivationPolicy(.accessory)
    NSApplication.shared.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
    pump(0.2)
    if window.isKeyWindow {
      let mineButton = descendants(host).first {
        attribute($0, "accessibilityRole") == "AXButton" && attribute($0, "accessibilityLabel").hasPrefix("내 업무")
      }!
      precondition(focus(mineButton), "Actual work tab supports keyboard focus")
      pump()
      Task { await replies.holdNext() }
      pump()
      moveRight(in: window)
      pump(0.04)
      moveRight(in: window)
      pump(0.08)
      precondition(store.work.mode == "tickets", "Two right arrows reach the second next tab while the first projection is pending")
      Task { await replies.finish() }
      pump(0.08)
      precondition(store.work.mode == "tickets", "The held first keyboard selection cannot overwrite the latest selection")
      print("Swift pending work keyboard navigation passed")
    } else {
      print("SKIP: pending work keyboard navigation needs an active application key window")
    }
    print("Swift work actual UI tests passed: 20 intermediate rendered observations and both committed tabs")
  }
}
