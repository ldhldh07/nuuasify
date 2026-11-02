// Explicit graphical-session regression, run separately from headless tests.
// Link Models/CoreBridge/NativeSystem with bridge-stub.c; no account or OS
// notification adapter is constructed, and no production app is launched.
import AppKit

@MainActor private final class TerminationDelegate: NSObject, NSApplicationDelegate {
  var core: CoreBridge?
  private var shutdownStarted: Date?
  private var replied = false

  func applicationDidFinishLaunching(_ notification: Notification) {
    Task {
      do {
        core = try await Task.detached { try CoreBridge(config: [:]) }.value
        NSApp.terminate(nil)
      } catch {
        fputs("termination fixture failed to open core\n", stderr)
        exit(1)
      }
    }
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    guard let core else { return .terminateNow }
    shutdownStarted = Date()
    NativeSystem.afterClosing(core) { [weak self] in
      guard let self, let start = self.shutdownStarted else { exit(1) }
      // The stub takes250ms to close. Reply must await it while keeping Rust
      // shutdown off the UI thread and servicing AppKit's modal termination.
      precondition(Date().timeIntervalSince(start) >= 0.2, "replied before core close")
      self.replied = true
      self.core = nil
      sender.reply(toApplicationShouldTerminate: true)
    }
    return .terminateLater
  }

  func applicationWillTerminate(_ notification: Notification) {
    precondition(replied, "termination did not complete the asynchronous close")
    print("native termination: modal-loop reply after background core close passed")
  }
}

@main private enum TerminationTests {
  @MainActor static func main() {
    guard CommandLine.arguments.contains("--gui-session") else {
      print("native termination: skipped; explicit --gui-session required")
      return
    }
    // A watchdog prevents a regressed termination loop from leaving a fixture
    // process behind. This executable owns no files, accounts, or services.
    DispatchQueue.global().asyncAfter(deadline: .now() + 5) {
      fputs("native termination fixture timed out\n", stderr)
      exit(1)
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = TerminationDelegate()
    app.delegate = delegate
    withExtendedLifetime(delegate) { app.run() }
  }
}
