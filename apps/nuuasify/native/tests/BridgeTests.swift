import Foundation

@_silgen_name("stub_buffers") func stubBuffers() -> Int32
@_silgen_name("stub_maximum") func stubMaximum() -> Int32
@_silgen_name("stub_blocked") func stubBlocked() -> Int32
@_silgen_name("stub_block_released") func stubBlockReleased() -> Int32
@_silgen_name("stub_close_released") func stubCloseReleased() -> Int32
@_silgen_name("stub_release_blocked") func stubReleaseBlocked()
@_silgen_name("stub_hold_close") func stubHoldClose()
@_silgen_name("stub_release_close") func stubReleaseClose()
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
    let pending = Task { try await core.request("blocked") }
    for _ in 0..<500 {
      if stubBlocked() == 1 { break }
      try await Task.sleep(nanoseconds: 10_000_000)
    }
    precondition(stubBlocked() == 1, "slow request did not reach its test gate")
    let unblockWatchdog = Task.detached {
      do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { return }
      stubReleaseBlocked()
    }
    _ = try await core.request("state")
    let stateFinishedBeforeRelease = stubBlockReleased() == 0
    stubReleaseBlocked()
    unblockWatchdog.cancel()
    _ = try await pending.value
    precondition(stateFinishedBeforeRelease, "slow details blocked independent state request")
    try await withThrowingTaskGroup(of: Void.self) { group in
      for _ in 0..<12 { group.addTask { _ = try await core.request("slow") } }
      try await group.waitForAll()
    }
    precondition(
      stubMaximum() <= 8 && stubMaximum() > 1, "request concurrency was not bounded to eight")
    let closingRequest = Task { try await core.request("slow") }
    try await Task.sleep(nanoseconds: 30_000_000)
    stubHoldClose()
    let closeWatchdog = Task.detached {
      do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { return }
      stubReleaseClose()
    }
    core.close()
    let closeReturnedBeforeRelease = stubCloseReleased() == 0
    stubReleaseClose()
    closeWatchdog.cancel()
    precondition(closeReturnedBeforeRelease, "close blocked caller")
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
