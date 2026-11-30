import Foundation
import SwiftUI

public typealias NativeRequest = @Sendable (String, [JSONValue]) async throws -> JSONValue

// Request execution and feedback are mechanisms shared by feature owners.
@MainActor final class NativeOperations: ObservableObject {
  let request: NativeRequest
  let openURL: (String, Bool) -> Void
  @Published var busy: Set<String> = []
  private(set) var errorRevision = 0
  @Published var error = "" {
    didSet { errorRevision += 1 }
  }
  @Published var message = "" {
    didSet { scheduleMessageDismissal() }
  }
  private var messageDismissal: Task<Void, Never>?

  init(request: @escaping NativeRequest, openURL: @escaping (String, Bool) -> Void) {
    self.request = request
    self.openURL = openURL
  }

  @discardableResult func perform(_ method: String, _ input: JSONValue? = nil, key: String? = nil,
    shouldReportError: () -> Bool = { true })
    async -> JSONValue?
  {
    let operation = key ?? method
    guard !busy.contains(operation) else { return nil }
    busy.insert(operation)
    defer { busy.remove(operation) }
    do { return try await request(method, input.map { [$0] } ?? []) }
    catch {
      if shouldReportError() { self.error = error.localizedDescription }
      return nil
    }
  }

  func hideWindow() async { _ = await perform("hide") }
  func dialogChanged(_ open: Bool) { Task { _ = try? await request("dialog", [.bool(open)]) } }

  private func scheduleMessageDismissal() {
    messageDismissal?.cancel()
    guard !message.isEmpty else { messageDismissal = nil; return }
    messageDismissal = Task { [weak self] in
      do { try await Task.sleep(nanoseconds: 3_000_000_000) } catch { return }
      self?.message = ""
    }
  }

  deinit { messageDismissal?.cancel() }
}
