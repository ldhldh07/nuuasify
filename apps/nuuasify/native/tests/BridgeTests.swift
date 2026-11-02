import Foundation

@_silgen_name("stub_buffers") func stubBuffers() -> Int32
@_silgen_name("stub_maximum") func stubMaximum() -> Int32
final class Counter: @unchecked Sendable {
  let lock = NSLock()
  var value = 0
  func increment() {
    lock.lock()
    value += 1
    lock.unlock()
  }
  func count() -> Int {
    lock.lock()
    defer { lock.unlock() }
    return value
  }
}
@main struct BridgeCheck {
  static func main() async throws {
    let core = try await Task.detached { try CoreBridge(config: [:]) }.value
    let count = Counter()
    core.startEvents { _ in count.increment() }
    let pending = Task { try await core.request("slow") }
    try await Task.sleep(nanoseconds: 30_000_000)
    let fastStart = Date()
    _ = try await core.request("state")
    precondition(
      Date().timeIntervalSince(fastStart) < 0.1, "slow details blocked independent state request")
    _ = try await pending.value
    try await withThrowingTaskGroup(of: Void.self) { group in
      for _ in 0..<12 { group.addTask { _ = try await core.request("slow") } }
      try await group.waitForAll()
    }
    precondition(
      stubMaximum() <= 8 && stubMaximum() > 1, "request concurrency was not bounded to eight")
    let closingRequest = Task { try await core.request("slow") }
    try await Task.sleep(nanoseconds: 30_000_000)
    let start = Date()
    core.close()
    precondition(Date().timeIntervalSince(start) < 0.1, "close blocked caller")
    let afterClose = count.count()
    await core.closeAndWait()
    do {
      _ = try await closingRequest.value
      fatalError("closed request succeeded")
    } catch {}
    try await Task.sleep(nanoseconds: 200_000_000)
    precondition(count.count() == afterClose, "late event delivered")
    precondition(stubBuffers() == 0, "FFI buffers leaked")
    print(
      "bridge checks passed: background requests, bounded concurrency, responsive state during slow detail, nonblocking close, closed request rejection, no late events, owned buffer release"
    )
  }
}
