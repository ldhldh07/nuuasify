import AppKit
import SwiftUI

// An inline attachment keeps the badge visible in the title's truncated text flow.
// Its drawing handler scales with the display instead of shipping bitmap assets.
struct NotificationTitle: View {
  let item: InboxNotification

  var body: some View {
    title.lineLimit(1).truncationMode(.tail)
      .accessibilityLabel(
        item.eventLabel.isEmpty ? item.title : item.eventLabel + " " + item.title)
  }

  private var title: Text {
    guard !item.eventLabel.isEmpty else { return Text(item.title) }
    let badge = notificationEventBadge(item.eventLabel)
    return Text(Image(nsImage: badge)).baselineOffset(-4)
      + Text("  " + item.title)
  }
}

private func notificationEventBadge(_ label: String) -> NSImage {
  let font = NSFont.systemFont(ofSize: 10, weight: .semibold)
  let attributes: [NSAttributedString.Key: Any] = [
    .font: font, .foregroundColor: NSColor(AppTheme.muted),
  ]
  let text = label as NSString
  let textSize = text.size(withAttributes: attributes)
  let size = NSSize(width: ceil(textSize.width) + 10, height: ceil(textSize.height) + 4)
  return NSImage(size: size, flipped: false) { bounds in
    NSColor(AppTheme.surface).setFill()
    NSBezierPath(roundedRect: bounds, xRadius: 4, yRadius: 4).fill()
    text.draw(at: NSPoint(x: 5, y: 2), withAttributes: attributes)
    return true
  }
}
