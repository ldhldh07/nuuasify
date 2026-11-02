import Foundation

enum NativeError: LocalizedError {
  case message(String)
  var errorDescription: String? {
    if case .message(let message) = self { return message }
    return nil
  }
}

/// Owns one Rust handle. Polling has a separate queue so native-request replies
/// can resolve a service request that is waiting for the host.
final class CoreBridge: @unchecked Sendable {
  private let lock = NSLock()
  private var handle: UInt64?
  private let requests: OperationQueue = {
    let queue = OperationQueue()
    queue.name = "com.doohyun.nudge.core.requests"
    queue.qualityOfService = .userInitiated
    queue.maxConcurrentOperationCount = 8
    return queue
  }()
  private let visibility = DispatchQueue(
    label: "com.doohyun.nudge.core.visibility", qos: .userInitiated)
  private let polling = DispatchQueue(label: "com.doohyun.nudge.core.events", qos: .utility)
  private var timer: DispatchSourceTimer?
  private let shutdown = DispatchGroup()

  init(config: [String: Any]) throws {
    let data = try JSONSerialization.data(withJSONObject: config)
    guard let input = String(data: data, encoding: .utf8) else {
      throw NativeError.message("앱 설정을 읽지 못했어요.")
    }
    let result = try input.withCString { try Self.decode(nuuasify_core_open($0)) }
    guard let number = result["handle"].foundationValue as? NSNumber, number.uint64Value > 0 else {
      throw NativeError.message("동기화 서비스를 시작하지 못했어요.")
    }
    handle = number.uint64Value
  }

  private static func decode(_ pointer: UnsafeMutablePointer<CChar>?) throws -> JSONValue {
    guard let pointer else { throw NativeError.message("동기화 서비스 응답이 없어요.") }
    defer { nuuasify_core_string_free(pointer) }
    let data = Data(String(cString: pointer).utf8)
    let envelope = try JSONDecoder().decode(JSONValue.self, from: data)
    guard envelope["ok"].bool == true else {
      throw NativeError.message(
        envelope["error"].string.isEmpty ? "요청을 처리하지 못했어요." : envelope["error"].string)
    }
    return envelope["result"]
  }

  private func currentHandle() throws -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    guard let handle else { throw NativeError.message("앱이 종료 중이에요.") }
    return handle
  }

  func request(_ method: String, args: [JSONValue] = []) async throws -> JSONValue {
    try await withCheckedThrowingContinuation { continuation in
      // Ordinary requests are bounded but independent. Read-intent
      // ordering belongs to AppStore; a slow detail must not block UI.
      let operation: @Sendable () -> Void = { [self] in
        do {
          let handle = try currentHandle()
          let data = try JSONEncoder().encode(args)
          guard let json = String(data: data, encoding: .utf8) else {
            throw NativeError.message("잘못된 요청이에요.")
          }
          let result = try method.withCString { methodPointer in
            try json.withCString {
              try Self.decode(nuuasify_core_request(handle, methodPointer, $0))
            }
          }
          // A completed operation must not update a closed host.
          lock.lock()
          guard self.handle == handle else {
            lock.unlock()
            throw NativeError.message("앱이 종료 중이에요.")
          }
          continuation.resume(returning: result)
          lock.unlock()
        } catch { continuation.resume(throwing: error) }
      }
      // Replies retain a reserved executor even when all eight request
      // slots are waiting for an operation that needs a host response.
      if method == "native-result" {
        polling.async(execute: operation)
      } else if ["show", "window-active", "inbox-selected", "ready"].contains(method) {
        // Preserve visibility intent order without putting network or
        // detail requests in front of these small lifecycle messages.
        visibility.async(execute: operation)
      } else {
        requests.addOperation(operation)
      }
    }
  }

  func startEvents(_ receive: @escaping @Sendable ([JSONValue]) -> Void) {
    lock.lock()
    defer { lock.unlock() }
    guard handle != nil, timer == nil else { return }
    let source = DispatchSource.makeTimerSource(queue: polling)
    source.schedule(deadline: .now(), repeating: .milliseconds(150))
    source.setEventHandler { [weak self] in
      guard let self, let handle = try? self.currentHandle(),
        let result = try? Self.decode(nuuasify_core_poll(handle)),
        !result.array.isEmpty,
        (try? self.currentHandle()) != nil
      else { return }
      receive(result.array)
    }
    timer = source
    source.resume()
  }

  func close() {
    lock.lock()
    let previous = handle
    handle = nil
    timer?.cancel()
    timer = nil
    if previous != nil { shutdown.enter() }
    lock.unlock()
    // Rust removes the registry entry before stopping the service; active
    // callers hold their own Arc and cannot access a freed handle.
    if let previous {
      let shutdown = shutdown
      DispatchQueue.global(qos: .utility).async {
        nuuasify_core_close(previous)
        shutdown.leave()
      }
    }
  }

  func closeAndWait() async {
    await withCheckedContinuation { continuation in
      close { continuation.resume() }
    }
  }

  func close(completion: @escaping @Sendable () -> Void) {
    close()
    shutdown.notify(queue: .global(qos: .utility), execute: completion)
  }

  deinit { close() }
}
