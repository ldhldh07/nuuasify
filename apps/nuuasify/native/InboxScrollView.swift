import AppKit
import SwiftUI

// Own this above the page switch. Only affordance/overflow boundaries publish;
// scrolling never invalidates every lazily rendered notification on every pixel.
@MainActor final class NativeScrollPosition: ObservableObject {
  @Published private(set) var showsScrollToTop = false
  @Published private(set) var hasVerticalOverflow = false
  private(set) var offset: CGFloat = 0
  private(set) var viewportHeight: CGFloat = 0
  let coordinateSpaceID = UUID()
  fileprivate weak var driver: NativeScrollDriver?
  private var affordanceScheduled = false
  private var measuredVerticalOverflow = false

  func scrollToTop() { driver?.scroll(to: 0, animated: true, focus: true) }

  // Supply frames measured in this scroll view's coordinateSpaceID. The policy
  // is the same as desktop/shared/ui/disclosure-scroll.js: keep the trigger and
  // beginning of the revealed panel visible without needlessly jumping a row.
  func revealDisclosure(
    triggerTop: CGFloat, panelBottom: CGFloat, loading: Bool = false, margin: CGFloat = 16
  ) {
    let delta = nativeDisclosureScrollDelta(
      viewportTop: 0, viewportBottom: viewportHeight, triggerTop: triggerTop,
      panelBottom: panelBottom, loading: loading, margin: margin)
    if delta > 0 { driver?.scroll(to: offset + delta, animated: true, focus: false) }
  }

  fileprivate func record(offset: CGFloat, viewportHeight: CGFloat, hasVerticalOverflow: Bool) {
    self.offset = max(0, offset)
    self.viewportHeight = viewportHeight
    measuredVerticalOverflow = hasVerticalOverflow
    guard !affordanceScheduled,
      showsScrollToTop != (self.offset >= 160) || self.hasVerticalOverflow != hasVerticalOverflow
    else { return }
    affordanceScheduled = true
    DispatchQueue.main.async { [weak self] in
      guard let self = self else { return }
      self.affordanceScheduled = false
      self.showsScrollToTop = self.offset >= 160
      self.hasVerticalOverflow = self.measuredVerticalOverflow
    }
  }
}

func nativeDisclosureScrollDelta(
  viewportTop: CGFloat, viewportBottom: CGFloat, triggerTop: CGFloat,
  panelBottom: CGFloat, loading: Bool = false, margin: CGFloat = 16
) -> CGFloat {
  let roomAbove = max(0, triggerTop - viewportTop - margin)
  let overflowBelow = max(0, panelBottom - viewportBottom + margin)
  return loading && overflowBelow > 0 ? roomAbove : min(roomAbove, overflowBelow)
}

struct NativeScrollView<Content: View>: View {
  @ObservedObject var position: NativeScrollPosition
  // Bump for content replacement, rather than unrelated SwiftUI redraws or live
  // scroll geometry changes. The existing store revision is suitable here.
  var revision: Int = 0
  var showsTopButton = true
  @ViewBuilder let content: () -> Content

  var body: some View {
    ScrollView {
      content()
        // Match the desktop's five-point scrollbar gutter only when needed,
        // while keeping AppKit's larger legacy gutter out of the viewport.
        .padding(.trailing, position.hasVerticalOverflow ? 5 : 0)
        .background(NativeScrollObserver(position: position, revision: revision))
    }.coordinateSpace(name: position.coordinateSpaceID)
      .overlay(alignment: .bottom) {
        if showsTopButton && position.showsScrollToTop {
          Button {
            position.scrollToTop()
          } label: {
            HStack(spacing: 5) {
              AppIcon(name: "chevron", size: 14).rotationEffect(.degrees(-90))
              Text("맨 위로").font(.system(size: 11))
            }.foregroundColor(AppTheme.text).padding(.horizontal, 12).padding(.vertical, 8)
              .padding(1).background(AppTheme.canvas).cornerRadius(20)
              .overlay(
                RoundedRectangle(cornerRadius: 20).strokeBorder(AppTheme.lineStrong, lineWidth: 1)
              )
              .shadow(color: Color.black.opacity(0.15), radius: 4, y: 2)
          }.buttonStyle(.plain).accessibilityLabel("맨 위로").padding(.bottom, 16)
        }
      }
  }
}

extension View {
  // Attach to a section containing its trigger followed by the expanded panel.
  // Activity, child-ticket, and reference-MR sections share this behavior.
  func nativeDisclosureReveal(
    position: NativeScrollPosition, expanded: Bool, loading: Bool = false
  ) -> some View {
    modifier(NativeDisclosureReveal(position: position, expanded: expanded, loading: loading))
  }
}

private struct NativeDisclosureReveal: ViewModifier {
  let position: NativeScrollPosition
  let expanded: Bool
  let loading: Bool
  @State private var needsReveal = false

  func body(content: Content) -> some View {
    content.background(
      GeometryReader { geometry in
        Color.clear.onChange(of: expanded) { open in needsReveal = open }
          .onChange(of: needsReveal) { pending in
            guard pending else { return }
            // Measure in the render after expansion and move once. Subsequent
            // manual scrolling and asynchronous growth must never chase a panel.
            let frame = geometry.frame(in: .named(position.coordinateSpaceID))
            DispatchQueue.main.async {
              guard needsReveal else { return }
              needsReveal = false
              position.revealDisclosure(
                triggerTop: frame.minY, panelBottom: frame.maxY, loading: loading)
            }
          }
      })
  }
}

@MainActor private protocol NativeScrollDriver: AnyObject {
  func scroll(to offset: CGFloat, animated: Bool, focus: Bool)
}

private struct NativeScrollObserver: NSViewRepresentable {
  let position: NativeScrollPosition
  let revision: Int

  func makeCoordinator() -> Coordinator { Coordinator(position: position, revision: revision) }
  func makeNSView(context: Context) -> ProbeView {
    let view = ProbeView()
    view.connected = { [weak coordinator = context.coordinator] view in
      coordinator?.connect(from: view)
    }
    return view
  }
  func updateNSView(_ view: ProbeView, context: Context) {
    context.coordinator.update(position: position, revision: revision)
    context.coordinator.connect(from: view)
  }
  static func dismantleNSView(_ view: ProbeView, coordinator: Coordinator) {
    view.connected = nil
    coordinator.disconnect()
  }

  final class ProbeView: NSView {
    var connected: ((NSView) -> Void)?
    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      connected?(self)
    }
    override func viewDidMoveToSuperview() {
      super.viewDidMoveToSuperview()
      connected?(self)
    }
    override func layout() {
      super.layout()
      connected?(self)
    }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override func isAccessibilityElement() -> Bool { false }
  }

  @MainActor final class Coordinator: NSObject, NativeScrollDriver {
    private var position: NativeScrollPosition
    private var revision: Int
    private weak var scrollView: NSScrollView?
    private weak var documentView: NSView?
    private var restoreOffset: CGFloat?
    private var restoreScheduled = false
    private var restoring = false
    private var liveScrolling = false
    private var restoreAttempts = 0
    private var scrollAnimation: Task<Void, Never>?

    init(position: NativeScrollPosition, revision: Int) {
      self.position = position
      self.revision = revision
      super.init()
    }
    deinit {
      scrollAnimation?.cancel()
      NotificationCenter.default.removeObserver(self)
    }

    func update(position: NativeScrollPosition, revision: Int) {
      if self.position !== position {
        disconnect()
        self.position = position
        self.revision = revision
      } else if self.revision != revision {
        self.revision = revision
        if !liveScrolling { requestRestoration(position.offset) }
      }
    }
    func connect(from view: NSView) {
      guard view.window != nil, let scroll = view.enclosingScrollView else { return }
      // Overlay scrollers preserve the product's full content width; legacy
      // macOS scrollers reserve a gutter that changes every card/form width.
      scroll.scrollerStyle = .overlay
      scroll.autohidesScrollers = true
      guard scroll !== scrollView || scroll.documentView !== documentView else { return }
      disconnect()
      scrollView = scroll
      documentView = scroll.documentView
      position.driver = self
      let center = NotificationCenter.default
      scroll.contentView.postsBoundsChangedNotifications = true
      scroll.documentView?.postsFrameChangedNotifications = true
      center.addObserver(
        self, selector: #selector(boundsChanged), name: NSView.boundsDidChangeNotification,
        object: scroll.contentView)
      center.addObserver(
        self, selector: #selector(documentChanged), name: NSView.frameDidChangeNotification,
        object: scroll.documentView)
      center.addObserver(
        self, selector: #selector(liveScrollStarted),
        name: NSScrollView.willStartLiveScrollNotification, object: scroll)
      center.addObserver(
        self, selector: #selector(liveScrollEnded), name: NSScrollView.didEndLiveScrollNotification,
        object: scroll)
      center.addObserver(
        self, selector: #selector(applicationWillTerminate),
        name: NSApplication.willTerminateNotification, object: NSApplication.shared)
      requestRestoration(position.offset)
    }
    func disconnect() {
      cancelScrollAnimation()
      if position.driver === self {
        if restoreOffset == nil && !restoring { recordCurrentPosition() }
        position.driver = nil
      }
      NotificationCenter.default.removeObserver(self)
      scrollView = nil
      documentView = nil
      restoreOffset = nil
      restoreScheduled = false
      liveScrolling = false
    }
    private func requestRestoration(_ offset: CGFloat) {
      cancelScrollAnimation()
      restoreOffset = offset
      restoreAttempts = 0
      scheduleRestoration()
    }
    private func scheduleRestoration() {
      guard !restoreScheduled, scrollView != nil else { return }
      restoreScheduled = true
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        self.restoreScheduled = false
        self.restoreAfterLayout()
      }
    }
    private func restoreAfterLayout() {
      guard let requested = restoreOffset, let scroll = scrollView,
        let document = scroll.documentView, !liveScrolling
      else { return }
      restoring = true
      scroll.layoutSubtreeIfNeeded()
      document.layoutSubtreeIfNeeded()
      let maximum = max(0, document.bounds.height - scroll.contentView.bounds.height)
      setOffset(min(requested, maximum), animated: false)
      restoring = false
      // SwiftUI can lay out a freshly mounted lazy document over more than one
      // turn. Let its estimated height settle before clamping a saved position.
      if requested > maximum && restoreAttempts < 2 {
        restoreAttempts += 1
        scheduleRestoration()
      } else {
        restoreOffset = nil
        recordCurrentPosition()
      }
    }
    @objc private func boundsChanged(_ notification: Notification) {
      if restoreOffset == nil && !restoring { recordCurrentPosition() }
    }
    @objc private func documentChanged(_ notification: Notification) {
      if restoreOffset != nil {
        scheduleRestoration()
      } else if !restoring {
        recordCurrentPosition()
      }
    }
    @objc private func applicationWillTerminate(_ notification: Notification) {
      cancelScrollAnimation()
    }
    @objc private func liveScrollStarted(_ notification: Notification) {
      cancelScrollAnimation()
      liveScrolling = true
      restoreOffset = nil
    }
    @objc private func liveScrollEnded(_ notification: Notification) {
      liveScrolling = false
      recordCurrentPosition()
    }
    private func recordCurrentPosition() {
      guard let scroll = scrollView, let document = scroll.documentView else { return }
      let visible = document.convert(scroll.contentView.bounds, from: scroll.contentView)
      let offset =
        document.isFlipped
        ? visible.minY - document.bounds.minY : document.bounds.maxY - visible.maxY
      position.record(
        offset: offset, viewportHeight: scroll.contentView.bounds.height,
        hasVerticalOverflow: document.bounds.height > scroll.contentView.bounds.height + 0.5)
    }
    func scroll(to offset: CGFloat, animated: Bool, focus: Bool) {
      restoreOffset = nil
      setOffset(offset, animated: animated)
      if focus, let scroll = scrollView { scroll.window?.makeFirstResponder(scroll) }
    }
    private func cancelScrollAnimation() {
      scrollAnimation?.cancel()
      scrollAnimation = nil
    }
    private func setOffset(_ offset: CGFloat, animated: Bool) {
      cancelScrollAnimation()
      guard let scroll = scrollView, let document = scroll.documentView else { return }
      let clip = scroll.contentView
      let maximum = max(0, document.bounds.height - clip.bounds.height)
      let clamped = max(0, min(offset, maximum))
      let documentY =
        document.isFlipped
        ? document.bounds.minY + clamped : document.bounds.maxY - clip.bounds.height - clamped
      let point = clip.convert(NSPoint(x: document.bounds.minX, y: documentY), from: document)
      let target = NSPoint(x: clip.bounds.origin.x, y: point.y)
      if animated && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
        let origin = clip.bounds.origin
        let started = ProcessInfo.processInfo.systemUptime
        // NSClipView's animator can leave both bounds and completion unchanged.
        // Own the short animation so new commands and live scrolling can cancel it.
        scrollAnimation = Task { @MainActor [weak scroll, weak clip] in
          while !Task.isCancelled {
            guard let scroll = scroll, let clip = clip else { return }
            let progress = min(1, (ProcessInfo.processInfo.systemUptime - started) / 0.18)
            let remaining = 1 - progress
            let eased = 1 - remaining * remaining * remaining
            clip.scroll(to: NSPoint(
              x: origin.x + (target.x - origin.x) * eased,
              y: origin.y + (target.y - origin.y) * eased))
            scroll.reflectScrolledClipView(clip)
            if progress >= 1 { return }
            do { try await Task.sleep(nanoseconds: 16_666_667) }
            catch { return }
          }
        }
      } else {
        clip.scroll(to: target)
        scroll.reflectScrolledClipView(clip)
      }
    }
  }
}
