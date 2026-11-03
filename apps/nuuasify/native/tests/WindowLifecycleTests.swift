import AppKit

@main struct WindowLifecycleTests {
  @MainActor static func main() async {
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message)
      checked += 1
    }
    let lifecycle = NativeWindowLifecycle()
    var focused = false
    var keepOpen = false
    var dialogOpen = false
    var hidden = 0
    func schedule(_ grace: TimeInterval = 0.12) {
      lifecycle.dismissAfterBlur(graceUntil: Date().addingTimeInterval(grace),
        shouldDismiss: { !focused && !keepOpen && !dialogOpen }, dismiss: { hidden += 1 })
    }
    func wait(_ seconds: Double) async { try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000)) }
    schedule()
    await wait(0.03)
    expect(hidden == 0, "grace defers blur dismissal")
    await wait(0.15)
    expect(hidden == 1, "blur inside grace is rechecked and dismissed after grace")
    schedule(); focused = true
    await wait(0.15)
    expect(hidden == 1, "regained focus suppresses pending blur")
    focused = false; schedule(); keepOpen = true
    await wait(0.15)
    expect(hidden == 1, "current keep-open setting suppresses pending blur")
    keepOpen = false; schedule(); dialogOpen = true
    await wait(0.15)
    expect(hidden == 1, "current dialog suppresses pending blur")
    dialogOpen = false; schedule(); lifecycle.cancel()
    await wait(0.15)
    expect(hidden == 1, "hide or termination cancels pending blur")
    schedule(); schedule()
    await wait(0.15)
    expect(hidden == 2, "repeated blur replaces previous task")
    var positions = 0
    lifecycle.settlePosition { positions += 1; return positions == 3 }
    await wait(0.35)
    expect(positions == 3, "missing anchor retries until first valid geometry")
    lifecycle.settlePosition { positions += 1; return true }
    await wait(0.15)
    expect(positions == 4, "valid AppKit anchor needs no ten-pass settle loop")
    lifecycle.settlePosition { positions += 1; return false }
    lifecycle.cancel()
    await wait(0.15)
    expect(positions == 5, "hide cancels anchor retries")
    var attempts = 0
    lifecycle.settlePosition { attempts += 1; return false }
    await wait(1.2)
    expect(attempts == 11, "anchor fallback retries are bounded to ten")
    let area = CGRect(x: 0, y: 0, width: 1440, height: 875)
    let size = CGSize(width: 500, height: 400)
    expect(!NativeWindowGeometry.isValidAnchor(.zero), "zero anchor is not a real status item")
    expect(!NativeWindowGeometry.isValidAnchor(CGRect(x: CGFloat.infinity, y: 0, width: 24, height: 25)), "nonfinite anchor rejected")
    expect(NativeWindowGeometry.origin(anchor: CGRect(x: 700, y: 875, width: 24, height: 25), size: size, visible: area) == CGPoint(x: 462, y: 467), "menu bar geometry keeps original seven-point gap and eight-point margin")
    expect(NativeWindowGeometry.origin(anchor: CGRect(x: 0, y: 0, width: 24, height: 25), size: size, visible: area) == CGPoint(x: 8, y: 32), "bottom anchor opens above")
    expect(NativeWindowGeometry.origin(anchor: nil, size: size, visible: area) == CGPoint(x: 932, y: 467), "unavailable anchor falls back to active screen top-right")
    let small = CGRect(x: -400, y: -200, width: 300, height: 200)
    expect(NativeWindowGeometry.origin(anchor: CGRect(x: -300, y: 0, width: 24, height: 25), size: size, visible: small) == CGPoint(x: -392, y: -192), "undersized and negative-origin screens clamp consistently")
    print("Swift window lifecycle checks: \(checked) passed")
  }
}
