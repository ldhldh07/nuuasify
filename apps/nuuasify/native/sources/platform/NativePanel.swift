import AppKit
import SwiftUI

@MainActor final class NativePanel: NSPanel {
  var onCancel: (() -> Void)?
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { true }
  override func cancelOperation(_ sender: Any?) { onCancel?() }

  init<Content: View>(rootView: Content) {
    super.init(contentRect: CGRect(origin: .zero, size: NativeWindowGeometry.defaultSize),
      styleMask: [.borderless, .resizable], backing: .buffered, defer: false)
    isReleasedWhenClosed = false
    isOpaque = false
    backgroundColor = .clear
    hasShadow = true
    level = .floating
    collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    hidesOnDeactivate = false
    isMovable = false

    // The AppKit viewport owns window size. Direct hosting content propagates
    // SwiftUI's unconstrained minimum text height back into NSWindow.
    let viewport = NSView(frame: contentLayoutRect)
    let hosting = NSHostingView(rootView: rootView)
    hosting.frame = viewport.bounds
    hosting.autoresizingMask = [.width, .height]
    viewport.addSubview(hosting)
    viewport.wantsLayer = true
    viewport.layer?.cornerRadius = 9
    viewport.layer?.masksToBounds = true
    contentView = viewport
    contentMinSize = NSSize(width: 500, height: 320)
    contentMaxSize = NSSize(width: 500, height: CGFloat.greatestFiniteMagnitude)
  }

  func position(anchor: CGRect?, visible: CGRect) {
    let limits = NativeWindowGeometry.resizeLimits(visible: visible)
    contentMinSize = limits.minimum
    contentMaxSize = limits.maximum
    let size = NativeWindowGeometry.size(requested: frame.size, visible: visible)
    setFrame(CGRect(origin: NativeWindowGeometry.origin(anchor: anchor, size: size, visible: visible),
      size: size), display: isVisible)
  }
}
