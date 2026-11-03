import AppKit

struct NativeTrayPresentation {
  let unreadCount: Int
  let showsCount: Bool
  let hasErrors: Bool
  let online: Bool

  init(_ snapshot: JSONValue) {
    unreadCount = snapshot["notifications"].array.filter { !$0["read"].bool }.count
    showsCount = snapshot["settings"]["showUnreadCount"].bool
    hasErrors = snapshot["accounts"].array.contains { !$0["error"].string.isEmpty }
    online = snapshot["online"].bool
  }

  var imageResource: String {
    guard unreadCount > 0 else { return "trayTemplate" }
    let badge = showsCount ? (unreadCount > 9 ? "9plus" : String(unreadCount)) : "dot"
    return "tray-badges/" + badge
  }
  var title: String { hasErrors ? "!" : "" }
  var status: String { !online ? "오프라인" : (hasErrors ? "연결 확인 필요" : "\(unreadCount)개 읽지 않음") }
  var tooltip: String { "nuuasify, " + status }
}

// Reuse the original Electron/Tauri 2x assets; the finite cache holds at most 12 images.
@MainActor final class NativeTrayImages {
  private var images: [String: NSImage] = [:]

  func apply(_ presentation: NativeTrayPresentation, to button: NSStatusBarButton) {
    let resource = presentation.imageResource
    if images[resource] == nil,
      let path = Bundle.main.path(forResource: resource, ofType: "png"),
      let image = NSImage(contentsOfFile: path)
    {
      image.size = NSSize(width: 24, height: 18)
      image.isTemplate = false
      images[resource] = image
    }
    button.image = images[resource]
      ?? NSImage(systemSymbolName: "bell", accessibilityDescription: "nuuasify")
    button.title = presentation.title
    button.toolTip = presentation.tooltip
    button.setAccessibilityLabel("nuuasify 열기, " + presentation.status)
  }
}
