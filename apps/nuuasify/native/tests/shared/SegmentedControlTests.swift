import AppKit
import SwiftUI

@MainActor private final class SelectionState: ObservableObject {
  @Published var selection = "all"
  @Published var workSelection = "mine"
}

private struct SelectionFixture: View {
  @ObservedObject var state: SelectionState
  var body: some View {
    VStack(spacing: 12) {
      AppSegmentedControl(options: [("all", "전체"), ("unread", "미읽음")], selection: $state.selection)
      AppSegmentedControl(options: [("mine", "내 업무"), ("reviews", "리뷰 요청"), ("tickets", "전체 티켓")],
        selection: $state.workSelection)
    }.padding(12).frame(width: 420).background(AppTheme.surface)
  }
}

@MainActor private func pump(_ seconds: TimeInterval) {
  let end = Date().addingTimeInterval(seconds)
  while Date() < end {
    RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.002))
    NSApplication.shared.updateWindows()
  }
}

@main struct SegmentedControlTests {
  @MainActor static func main() throws {
    NSApplication.shared.setActivationPolicy(.prohibited)
    NSApplication.shared.finishLaunching()
    let state = SelectionState()
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 120),
      styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    let host = NSHostingView(rootView: SelectionFixture(state: state))
    window.contentView = host
    window.orderBack(nil)
    defer { window.contentView = nil; window.close() }
    pump(0.3)
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message)
      checked += 1
    }
    let evidence = ProcessInfo.processInfo.environment["NUUASIFY_SEGMENT_EVIDENCE"].map {
      URL(fileURLWithPath: $0, isDirectory: true)
    }
    if let evidence { try FileManager.default.createDirectory(at: evidence, withIntermediateDirectories: true) }
    func capture(_ name: String) throws -> NSBitmapImageRep {
      guard let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { fatalError("Missing bitmap") }
      host.cacheDisplay(in: host.bounds, to: bitmap)
      if let evidence {
        try bitmap.representation(using: .png, properties: [:])?.write(to: evidence.appendingPathComponent(name + ".png"))
      }
      return bitmap
    }
    // Measure only the white selection background; labels and the gray track are excluded.
    func center(_ bitmap: NSBitmapImageRep, upper: Bool) -> CGFloat {
      let height = bitmap.pixelsHigh
      let rows = upper ? (0..<height / 2) : (height / 2..<height)
      var total: CGFloat = 0
      var count: CGFloat = 0
      for y in rows {
        for x in 0..<bitmap.pixelsWide {
          guard let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB) else { continue }
          if color.redComponent > 0.99 && color.greenComponent > 0.99 && color.blueComponent > 0.99 {
            total += CGFloat(x); count += 1
          }
        }
      }
      precondition(count > 0, "Selection background must be visible")
      return total / count / CGFloat(bitmap.pixelsWide) * 420
    }
    let first = center(try capture("inbox-before"), upper: true)
    state.selection = "unread"
    pump(0.045)
    let middle = center(try capture("inbox-mid"), upper: true)
    pump(0.25)
    let last = center(try capture("inbox-after"), upper: true)
    expect(last > first + 150, "inbox selection reaches the second segment")
    expect(middle > first + 3 && middle < last - 3, "inbox selection slides through an intermediate position")
    state.selection = "all"
    pump(0.045)
    let returning = center(try capture("inbox-return-mid"), upper: true)
    expect(returning > first + 3 && returning < last - 3, "reverse selection also slides")
    state.selection = "unread"
    pump(0.3)
    expect(abs(center(try capture("inbox-interrupted"), upper: true) - last) < 2,
      "rapid reversal settles on the latest selection")
    state.workSelection = "mine"
    pump(0.3)
    let workFirst = center(try capture("work-before"), upper: false)
    state.workSelection = "tickets"
    pump(0.045)
    let workMiddle = center(try capture("work-mid"), upper: false)
    pump(0.25)
    let workLast = center(try capture("work-after"), upper: false)
    expect(workLast > workFirst + 200, "work selection reaches the last of three segments")
    expect(workMiddle > workFirst + 3 && workMiddle < workLast - 3,
      "three-option work selection slides through an intermediate position")
    expect(abs(center(try capture("independent-controls"), upper: true) - last) < 2,
      "work selection never moves the inbox indicator")
    print("Swift segmented control render tests passed: \(checked)")
  }
}
