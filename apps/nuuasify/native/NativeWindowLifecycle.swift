import AppKit

// Timers own scheduling; the host owns the current focus, dialog and window policy.
@MainActor final class NativeWindowLifecycle {
  private var blurTask: Task<Void, Never>?
  private var positionTask: Task<Void, Never>?

  func dismissAfterBlur(
    graceUntil: Date, shouldDismiss: @escaping () -> Bool, dismiss: @escaping () -> Void
  ) {
    cancelBlur()
    let delay = max(0.08, graceUntil.timeIntervalSinceNow)
    blurTask = Task {
      do { try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) } catch { return }
      guard !Task.isCancelled, shouldDismiss() else { return }
      dismiss()
    }
  }

  func cancelBlur() {
    blurTask?.cancel()
    blurTask = nil
  }

  func settlePosition(_ position: @escaping () -> Bool) {
    positionTask?.cancel()
    positionTask = nil
    guard !position() else { return }
    positionTask = Task {
      for _ in 0..<10 {
        do { try await Task.sleep(nanoseconds: 100_000_000) } catch { return }
        guard !Task.isCancelled else { return }
        if position() { return }
      }
    }
  }

  func cancel() {
    cancelBlur()
    positionTask?.cancel()
    positionTask = nil
  }
}

enum NativeWindowGeometry {
  static func isValidAnchor(_ rect: CGRect) -> Bool {
    [rect.origin.x, rect.origin.y, rect.width, rect.height].allSatisfy { $0.isFinite }
      && rect.width > 0 && rect.height > 0
  }

  static func origin(anchor: CGRect?, size: CGSize, visible: CGRect) -> CGPoint {
    let margin: CGFloat = 8
    func clamp(_ value: CGFloat, _ minimum: CGFloat, _ maximum: CGFloat) -> CGFloat {
      maximum < minimum ? minimum : min(max(value, minimum), maximum)
    }
    let maximumX = visible.maxX - size.width - margin
    let maximumY = visible.maxY - size.height - margin
    guard let anchor else {
      return CGPoint(x: max(visible.minX + margin, maximumX), y: max(visible.minY + margin, maximumY))
    }
    let opensBelow = anchor.minY - visible.minY >= size.height + 7
    let y = opensBelow ? anchor.minY - size.height - 7 : anchor.maxY + 7
    return CGPoint(
      x: clamp((anchor.midX - size.width / 2).rounded(), visible.minX + margin, maximumX),
      y: clamp(y.rounded(), visible.minY + margin, maximumY))
  }
}
