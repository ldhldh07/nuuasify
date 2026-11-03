import AppKit

struct NativeTrayPresentation {
  let unreadCount: Int
  let hasErrors: Bool
  let hasAccounts: Bool
  let online: Bool

  init(_ snapshot: JSONValue) {
    unreadCount = snapshot["notifications"].array.filter { !$0["read"].bool }.count
    hasAccounts = !snapshot["accounts"].array.isEmpty
    hasErrors = snapshot["accounts"].array.contains { !$0["error"].string.isEmpty }
    online = snapshot["online"].bool
  }

  var imageResource: String {
    unreadCount > 0 ? "tray-badges/dot" : "trayTemplate"
  }
  var title: String { hasErrors ? "!" : "" }
  var status: String {
    if !online { return "오프라인" }
    if hasErrors { return "연결 확인 필요" }
    return hasAccounts ? "\(unreadCount)개 읽지 않음" : "계정을 연결해 주세요"
  }
  var tooltip: String { "nuuasify, " + status }
}

// The original 2x artwork stays intact; only transparent horizontal margins are removed.
@MainActor final class NativeTrayImages {
  private var images: [String: NSImage] = [:]

  func apply(_ presentation: NativeTrayPresentation, to button: NSStatusBarButton) {
    let resource = presentation.imageResource
    if images[resource] == nil,
      let path = Bundle.main.path(forResource: resource, ofType: "png"),
      let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
      let original = NSBitmapImageRep(data: data)?.cgImage,
      let cropped = original.cropping(to: CGRect(x: 4, y: 0, width: 40, height: 36))
    {
      let image = NSImage(cgImage: cropped, size: NSSize(width: 20, height: 18))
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
