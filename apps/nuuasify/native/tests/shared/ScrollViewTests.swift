import AppKit
import SwiftUI

@MainActor private final class ScrollMeasurement {
  var contentWidth: CGFloat = 0
}
@MainActor private func sample(
  _ position: NativeScrollPosition, revision: Int = 0, count: Int = 100,
  measurement: ScrollMeasurement? = nil
) -> some View {
  NativeScrollView(position: position, revision: revision) {
    LazyVStack(alignment: .leading, spacing: 0) {
      ForEach(0..<count, id: \.self) { index in
        Text("합성 행 \(index)").frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
      }
    }.background(
      GeometryReader { geometry in
        Color.clear.onAppear { measurement?.contentWidth = geometry.size.width }
          .onChange(of: geometry.size.width) { measurement?.contentWidth = $0 }
      })
  }.frame(width: 454, height: 300)
}
@MainActor private func pump(_ seconds: TimeInterval = 0.15) {
  let until = Date().addingTimeInterval(seconds)
  while Date() < until {
    RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.01))
    NSApplication.shared.updateWindows()
  }
}
@MainActor private func scrollView(_ view: NSView) -> NSScrollView? {
  if let scroll = view as? NSScrollView { return scroll }
  return view.subviews.lazy.compactMap { scrollView($0) }.first
}
@MainActor private func setOffset(_ offset: CGFloat, in scroll: NSScrollView) {
  let document = scroll.documentView!
  let clip = scroll.contentView
  let y =
    document.isFlipped
    ? document.bounds.minY + offset : document.bounds.maxY - clip.bounds.height - offset
  let converted = clip.convert(NSPoint(x: 0, y: y), from: document)
  clip.scroll(to: NSPoint(x: clip.bounds.minX, y: converted.y))
  scroll.reflectScrolledClipView(clip)
}
@MainActor private final class DisclosureState: ObservableObject {
  @Published var expanded = false
}
private struct DisclosureFixture: View {
  let position: NativeScrollPosition
  @ObservedObject var state: DisclosureState
  var body: some View {
    NativeScrollView(position: position) {
      VStack(spacing: 0) {
        Color.clear.frame(height: 220)
        VStack(spacing: 0) {
          Text("펼침 버튼").frame(height: 30)
          if state.expanded { Text("확장된 합성 내용").frame(height: 400) }
        }.nativeDisclosureReveal(position: position, expanded: state.expanded)
        Color.clear.frame(height: 600)
      }
    }.frame(width: 454, height: 300)
  }
}
@main struct ScrollViewTests {
  @MainActor static func main() {
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message)
      checked += 1
    }
    expect(
      nativeDisclosureScrollDelta(
        viewportTop: 0, viewportBottom: 300, triggerTop: 220, panelBottom: 260) == 0,
      "already visible stays still")
    expect(
      nativeDisclosureScrollDelta(
        viewportTop: 0, viewportBottom: 300, triggerTop: 220, panelBottom: 400) == 116,
      "small overflow moves minimally")
    expect(
      nativeDisclosureScrollDelta(
        viewportTop: 0, viewportBottom: 300, triggerTop: 100, panelBottom: 900) == 84,
      "tall panel retains trigger")
    expect(
      nativeDisclosureScrollDelta(
        viewportTop: 0, viewportBottom: 300, triggerTop: 220, panelBottom: 400, loading: true)
        == 204, "loading panel leaves room for incoming content")
    expect(
      nativeDisclosureScrollDelta(
        viewportTop: 0, viewportBottom: 300, triggerTop: -20, panelBottom: 900) == 0,
      "trigger above viewport never moves farther away")
    NSApplication.shared.setActivationPolicy(.prohibited)
    NSApplication.shared.finishLaunching()
    let position = NativeScrollPosition()
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 454, height: 300), styleMask: [.borderless],
      backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    let host = NSHostingView(rootView: AnyView(sample(position)))
    window.contentView = host
    // Match the displayed native host without activating another application.
    window.orderBack(nil)
    defer {
      window.contentView = nil
      window.close()
    }
    host.layoutSubtreeIfNeeded()
    pump(0.4)
    guard let initialScroll = scrollView(host) else {
      fatalError("SwiftUI NSScrollView did not mount")
    }
    expect(initialScroll.scrollerStyle == .overlay, "uses overlay scrollbars")
    expect(initialScroll.autohidesScrollers, "autohides scrollbars")
    expect(
      initialScroll.contentView.bounds.width > 440, "legacy scrollbar gutter does not reserve12px")
    expect(abs(position.offset) < 1, "first mount starts at top")
    setOffset(500, in: initialScroll)
    pump()
    expect(abs(position.offset - 500) < 2, "native scrolling records offset")
    expect(position.showsScrollToTop, "top pill appears past160px")
    host.rootView = AnyView(sample(position, revision: 1, count: 130))
    host.layoutSubtreeIfNeeded()
    pump(0.3)
    expect(abs(position.offset - 500) < 2, "snapshot replacement preserves numeric offset")
    host.rootView = AnyView(Text("다른 페이지").frame(width: 454, height: 300))
    host.layoutSubtreeIfNeeded()
    pump()
    expect(abs(position.offset - 500) < 2, "page removal retains saved offset")
    host.rootView = AnyView(sample(position, revision: 2, count: 130))
    host.layoutSubtreeIfNeeded()
    pump(0.3)
    expect(abs(position.offset - 500) < 2, "returning page restores saved offset")
    position.scrollToTop()
    pump(0.06)
    expect(position.offset > 0 && position.offset < 500, "top action advances before animation ends")
    pump(0.3)
    expect(
      abs(position.offset) < 2 && !position.showsScrollToTop,
      "top action resets offset and affordance")
    position.revealDisclosure(triggerTop: 220, panelBottom: 400)
    pump(0.4)
    expect(abs(position.offset - 116) < 2, "disclosure reveal applies minimal native scroll")
    position.revealDisclosure(triggerTop: 220, panelBottom: 400)
    pump(0.06)
    expect(position.offset > 116 && position.offset < 232,
      "a second disclosure animates from the current offset")
    position.scrollToTop()
    pump(0.3)
    expect(abs(position.offset) < 2, "a newer scroll request cancels the previous animation")
    let activeScroll = scrollView(host)!
    setOffset(500, in: activeScroll)
    pump()
    position.scrollToTop()
    pump(0.06)
    NotificationCenter.default.post(name: NSScrollView.willStartLiveScrollNotification, object: activeScroll)
    setOffset(333, in: activeScroll)
    pump(0.3)
    expect(abs(position.offset - 333) < 2, "live scrolling cancels the owned animation")
    NotificationCenter.default.post(name: NSScrollView.didEndLiveScrollNotification, object: activeScroll)
    position.scrollToTop()
    pump(0.06)
    let beforeTermination = position.offset
    NotificationCenter.default.post(name: NSApplication.willTerminateNotification, object: NSApplication.shared)
    pump(0.3)
    expect(abs(position.offset - beforeTermination) < 2,
      "application termination cancels the owned animation")
    position.scrollToTop()
    pump(0.06)
    let beforeRemoval = position.offset
    host.rootView = AnyView(Text("다른 페이지").frame(width: 454, height: 300))
    host.layoutSubtreeIfNeeded()
    pump(0.3)
    expect(abs(position.offset - beforeRemoval) < 2,
      "page teardown cancels animation without overwriting the saved position")
    let disclosurePosition = NativeScrollPosition()
    let disclosureState = DisclosureState()
    host.rootView = AnyView(DisclosureFixture(position: disclosurePosition, state: disclosureState))
    host.layoutSubtreeIfNeeded()
    pump(0.3)
    disclosureState.expanded = true
    pump(0.5)
    expect(
      abs(disclosurePosition.offset - 204) < 2,
      "actual disclosure modifier keeps trigger and panel beginning visible")
    guard let disclosureScroll = scrollView(host) else {
      fatalError("disclosure scroll disappeared")
    }
    setOffset(300, in: disclosureScroll)
    pump(0.3)
    expect(
      abs(disclosurePosition.offset - 300) < 2,
      "expanded geometry never chases subsequent manual scroll")
    disclosureState.expanded = false
    pump(0.3)
    expect(abs(disclosurePosition.offset - 300) < 2, "collapsing does not jump the viewport")
    let measuredPosition = NativeScrollPosition()
    let measurement = ScrollMeasurement()
    host.rootView = AnyView(sample(measuredPosition, count: 1, measurement: measurement))
    host.layoutSubtreeIfNeeded()
    pump(0.3)
    expect(!measuredPosition.hasVerticalOverflow, "short content has no vertical gutter")
    expect(abs(measurement.contentWidth - 454) < 1, "nonoverflow content uses all454px")
    host.rootView = AnyView(
      sample(measuredPosition, revision: 1, count: 100, measurement: measurement))
    host.layoutSubtreeIfNeeded()
    pump(0.3)
    expect(measuredPosition.hasVerticalOverflow, "overflow publishes a boolean boundary")
    expect(
      abs(measurement.contentWidth - 449) < 1, "overflow reserves exactly5px inside full viewport")
    guard let measuredScroll = scrollView(host) else { fatalError("measured scroll disappeared") }
    expect(
      abs(measuredScroll.contentView.bounds.width - 454) < 1, "native viewport keeps full454px")
    setOffset(500, in: measuredScroll)
    pump()
    host.rootView = AnyView(
      sample(measuredPosition, revision: 2, count: 130, measurement: measurement))
    host.layoutSubtreeIfNeeded()
    pump(0.3)
    expect(
      abs(measuredPosition.offset - 500) < 2,
      "conditionalgutter keeps offset across snapshot updates")
    expect(abs(measurement.contentWidth - 449) < 1, "gutter remains exactly5px after updates")
    host.rootView = AnyView(
      sample(measuredPosition, revision: 3, count: 1, measurement: measurement))
    host.layoutSubtreeIfNeeded()
    pump(0.3)
    expect(
      !measuredPosition.hasVerticalOverflow && abs(measurement.contentWidth - 454) < 1,
      "gutter disappears when content fits again")
    expect(abs(measuredPosition.offset) < 1, "shortened content clamps stale offset to top")
    print("Swift native scroll tests passed: \(checked)")
  }
}
