import SwiftUI

// A render input is independent of requests. Reading, opening, keyboard actions,
// and ordered snapshots therefore share the same visual transition.
struct InboxExitInput: Equatable {
  let rows: [InboxRow]
  let notifications: [InboxNotification]
  let context: String

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.context == rhs.context
      && lhs.notifications.map(\.raw) == rhs.notifications.map(\.raw)
      && lhs.rows.map(rowValue) == rhs.rows.map(rowValue)
  }
  private static func rowValue(_ row: InboxRow) -> JSONValue {
    switch row {
    case .productHeader(let product, let count): return .array([.string(product), .number(Double(count))])
    case .accountHeader(let product, let account): return .array([.string(product), account.raw])
    case .bundleHeader(let bundle): return .array([.string(bundle.id), .array(bundle.items.map(\.raw))])
    case .notification(let item): return item.raw
    }
  }
}

func inboxReadExitIDs(previous: InboxExitInput, current: InboxExitInput) -> Set<String> {
  guard previous.context == current.context else { return [] }
  let readIDs = Set(current.notifications.filter(\.isRead).map(\.id))
  let newlyRead = Set(previous.notifications.filter { !$0.isRead && readIDs.contains($0.id) }.map(\.id))
  guard !newlyRead.isEmpty else { return [] }
  let survivingIDs = Set(current.rows.map(\.id))
  return Set(previous.rows.filter { row in
    guard !survivingIDs.contains(row.id) else { return false }
    switch row {
    case .notification(let item): return newlyRead.contains(item.id)
    case .bundleHeader(let bundle):
      // A partially dissolved bundle must not clone the unread child that has
      // already become a standalone row in the new projection.
      return bundle.items.allSatisfy { readIDs.contains($0.id) }
        && bundle.items.contains { newlyRead.contains($0.id) }
    case .productHeader(let product, _):
      return previous.notifications.contains { $0.product == product && newlyRead.contains($0.id) }
    case .accountHeader(let product, let account):
      return previous.notifications.contains {
        $0.product == product && $0.accountID == account.id && newlyRead.contains($0.id)
      }
    }
  }.map(\.id))
}

private func retainingInboxExits(
  current: [InboxRow], previous: [InboxRow], retaining: Set<String>
) -> [InboxRow] {
  guard !retaining.isEmpty else { return current }
  let currentIDs = Set(current.map(\.id))
  var before: [String: [InboxRow]] = [:]
  var tail: [InboxRow] = []
  var nextID: String?
  for row in previous.reversed() {
    if retaining.contains(row.id), !currentIDs.contains(row.id) {
      if let nextID = nextID { before[nextID, default: []].append(row) }
      else { tail.append(row) }
    }
    if currentIDs.contains(row.id) { nextID = row.id }
  }
  return current.flatMap { row in Array(before[row.id, default: []].reversed()) + [row] } + tail.reversed()
}

// Owns only the lifetime of departing pixels. Authoritative snapshots, optimistic
// read intent, request ordering, and error recovery remain with the data owners.
@MainActor final class InboxExitPresentation: ObservableObject {
  static let exitDuration: TimeInterval = 0.160
  static let settleDuration: TimeInterval = 0.200
  static let exitDistance: CGFloat = 16
  private struct Departure {
    var ids: Set<String>
    let deadline: TimeInterval
  }
  @Published private(set) var rows: [InboxRow] = []
  @Published private(set) var fadingIDs: Set<String> = []
  private var input: InboxExitInput?
  private var departures: [Departure] = []
  private var frames: [String: CGRect] = [:]
  private var viewportHeight: CGFloat = 0
  private var retainedBundlePositions: [String: BundleChildPosition] = [:]
  private var currentBundlePositions: [String: BundleChildPosition] = [:]
  private var timer: Task<Void, Never>?
  private var fadeStart: Task<Void, Never>?
  private let automaticallySchedules: Bool
  private var generation = 0
  var exitingIDs: Set<String> { departures.reduce(into: []) { $0.formUnion($1.ids) } }
  var measuredFrameCount: Int { frames.count }
  func renderedRows(for current: InboxExitInput, reduceMotion: Bool) -> [InboxRow] {
    guard let previous = input, previous.context == current.context, !reduceMotion else {
      return current.rows
    }
    // onChange owns animation scheduling, not the source of visible content.
    // A new snapshot must render even before that callback has reconciled it.
    let visibleIDs = Set(frames.filter {
      $0.value.maxY > 0 && $0.value.minY < viewportHeight
    }.map(\.key))
    let startingExits = inboxReadExitIDs(previous: previous, current: current).intersection(visibleIDs)
    return retainingInboxExits(current: current.rows, previous: rows,
      retaining: exitingIDs.union(startingExits))
  }
  func bundlePosition(for id: String) -> BundleChildPosition? {
    retainedBundlePositions[id] ?? currentBundlePositions[id]
  }
  private static func bundlePositions(_ rows: [InboxRow]) -> [String: BundleChildPosition] {
    let bundleIDs = Set(rows.compactMap { row -> String? in
      if case .bundleHeader(let bundle) = row { return bundle.id }; return nil
    })
    return inboxBundleChildren(rows, expandedIDs: bundleIDs)
  }

  init(automaticallySchedules: Bool = true) { self.automaticallySchedules = automaticallySchedules }
  deinit { timer?.cancel(); fadeStart?.cancel() }

  func record(frames: [String: CGRect]) {
    // LazyVStack may keep offscreen views alive. Their geometry must not become
    // an unbounded cache or a reason to retain offscreen notification content.
    self.frames = Dictionary(uniqueKeysWithValues: frames.filter {
      $0.value.height > 0 && $0.value.maxY > 0 && (viewportHeight <= 0 || $0.value.minY < viewportHeight)
    }.sorted { $0.value.minY < $1.value.minY }.prefix(128).map { ($0.key, $0.value) })
  }

  func reconcile(
    _ next: InboxExitInput, viewportHeight: CGFloat, reduceMotion: Bool,
    now: TimeInterval = ProcessInfo.processInfo.systemUptime
  ) {
    self.viewportHeight = viewportHeight
    guard let previous = input, previous.context == next.context, !reduceMotion else {
      reset(to: next)
      return
    }
    let currentIDs = Set(next.rows.map(\.id))
    // A failed or superseded request can return a row before its timer fires.
    // Remove only that row's visual intent; older timers cannot retire it later.
    departures = departures.compactMap { departure in
      let remaining = departure.ids.subtracting(currentIDs)
      return remaining.isEmpty ? nil : Departure(ids: remaining, deadline: departure.deadline)
    }
    let visibleIDs = Set(frames.filter {
      $0.value.maxY > 0 && $0.value.minY < viewportHeight
    }.map(\.key))
    let additions = inboxReadExitIDs(previous: previous, current: next)
      .intersection(visibleIDs).subtracting(exitingIDs)
    if !additions.isEmpty {
      departures.append(Departure(ids: additions, deadline: now + Self.exitDuration))
      let oldPositions = Self.bundlePositions(previous.rows)
      for id in additions { retainedBundlePositions[id] = oldPositions[id] }
    }
    let retainedIDs = exitingIDs
    fadingIDs.formIntersection(retainedIDs)
    retainedBundlePositions = retainedBundlePositions.filter { retainedIDs.contains($0.key) }
    currentBundlePositions = Self.bundlePositions(next.rows)
    rows = retainingInboxExits(current: next.rows, previous: rows, retaining: retainedIDs)
    input = next
    frames = frames.filter { currentIDs.contains($0.key) || retainedIDs.contains($0.key) }
    if automaticallySchedules {
      startFade()
      scheduleRetirement()
    }
  }

  func advance(to now: TimeInterval) {
    guard let input = input else { return }
    let previousIDs = exitingIDs
    departures.removeAll { $0.deadline <= now }
    guard previousIDs != exitingIDs else { return }
    let retainedIDs = exitingIDs
    // Only retirement owns this transaction. Filters, polling, new rows, and
    // disclosure changes never inherit a global list animation.
    withAnimation(.timingCurve(0.2, 0.8, 0.2, 1, duration: Self.settleDuration)) {
      rows = retainingInboxExits(current: input.rows, previous: rows, retaining: retainedIDs)
      fadingIDs.formIntersection(retainedIDs)
    }
    let currentIDs = Set(input.rows.map(\.id))
    frames = frames.filter { retainedIDs.contains($0.key) || currentIDs.contains($0.key) }
    retainedBundlePositions = retainedBundlePositions.filter { retainedIDs.contains($0.key) }
    if automaticallySchedules { scheduleRetirement() }
  }

  func cancel() { reset(to: nil) }

  private func reset(to next: InboxExitInput?) {
    generation += 1
    timer?.cancel(); timer = nil
    fadeStart?.cancel(); fadeStart = nil
    departures.removeAll()
    let nextIDs = Set(next?.rows.map(\.id) ?? [])
    frames = frames.filter { nextIDs.contains($0.key) }
    retainedBundlePositions.removeAll()
    currentBundlePositions = Self.bundlePositions(next?.rows ?? [])
    fadingIDs.removeAll()
    rows = next?.rows ?? []
    input = next
  }
  private func startFade() {
    fadeStart?.cancel()
    let generation = self.generation
    fadeStart = Task { @MainActor [weak self] in
      await Task.yield()
      guard !Task.isCancelled, let self = self, self.generation == generation else { return }
      withAnimation(.easeIn(duration: Self.exitDuration)) { self.fadingIDs = self.exitingIDs }
    }
  }
  private func scheduleRetirement() {
    timer?.cancel()
    guard let deadline = departures.map(\.deadline).min() else { timer = nil; return }
    let delay = max(0, deadline - ProcessInfo.processInfo.systemUptime)
    let generation = self.generation
    timer = Task { @MainActor [weak self] in
      do { try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) }
      catch { return }
      guard let self = self, self.generation == generation else { return }
      self.advance(to: ProcessInfo.processInfo.systemUptime)
    }
  }
}

private struct InboxRowFrames: PreferenceKey {
  static var defaultValue: [String: CGRect] = [:]
  static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
    value.merge(nextValue(), uniquingKeysWith: { _, new in new })
  }
}

enum InboxProductHeaderLayout {
  static let rowHeight: CGFloat = 33
  static let sectionGap: CGFloat = 6
  static func height(isFirst: Bool) -> CGFloat { rowHeight + (isFirst ? 0 : sectionGap) }
}

// Rendering consumes a visual projection; it does not start or delay reads.
struct InboxExitRows<RowContent: View, Header: View, Footer: View>: View {
  let input: InboxExitInput
  let position: NativeScrollPosition
  @ObservedObject var presentation: InboxExitPresentation
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @ViewBuilder let header: (Bool) -> Header
  @ViewBuilder let content: (Int, InboxRow, BundleChildPosition?) -> RowContent
  @ViewBuilder let footer: () -> Footer

  var body: some View {
    let rows = presentation.renderedRows(for: input, reduceMotion: reduceMotion)
    let productStarts = rows.indices.filter { index in
      if case .productHeader = rows[index] { return true }
      return false
    }
    let sections = zip(productStarts, productStarts.dropFirst() + [rows.endIndex]).enumerated().map { index, bounds in
      let (start, end) = bounds
      return (id: rows[start].id, index: index, headerIndex: start, rows: rows[(start + 1)..<end])
    }
    let firstHeaderHeight = InboxProductHeaderLayout.height(isFirst: productStarts.first == 0)
    let followingHeaderHeight = InboxProductHeaderLayout.height(isFirst: false)
    let currentIDs = Set(input.rows.map(\.id))
    let currentBundleIDs = Set(input.rows.compactMap { row -> String? in
      if case .bundleHeader(let bundle) = row { return bundle.id }; return nil
    })
    let currentBundlePositions = inboxBundleChildren(input.rows, expandedIDs: currentBundleIDs)
    VStack(alignment: .leading, spacing: 0) {
      header(rows.isEmpty)
      LazyVStack(alignment: .leading, spacing: 0) {
        renderRows(rows.prefix(upTo: productStarts.first ?? rows.endIndex),
          currentIDs: currentIDs, bundlePositions: currentBundlePositions)
      }
      ForEach(sections, id: \.id) { section in
        let stickyTop = section.index == 0 ? 0 : firstHeaderHeight
          + CGFloat(section.index - 1) * followingHeaderHeight
        // Keep the header mounted even when all its rows have scrolled away.
        GeometryReader { geometry in
          let naturalTop = geometry.frame(in: .named(position.coordinateSpaceID)).minY
          content(section.headerIndex, rows[section.headerIndex], nil)
            .offset(y: max(0, stickyTop - naturalTop))
        }.frame(height: InboxProductHeaderLayout.height(isFirst: section.headerIndex == 0)).zIndex(1)
        LazyVStack(alignment: .leading, spacing: 0) {
          renderRows(section.rows, currentIDs: currentIDs, bundlePositions: currentBundlePositions)
        }
      }
      footer()
    }
    .onPreferenceChange(InboxRowFrames.self) { presentation.record(frames: $0) }
  }

  private func renderRows(
    _ rows: ArraySlice<InboxRow>, currentIDs: Set<String>, bundlePositions: [String: BundleChildPosition]
  ) -> some View {
    ForEach(Array(rows.enumerated()), id: \.element.id) { offset, row in
      let isCurrent = currentIDs.contains(row.id)
      let isExiting = !isCurrent && presentation.exitingIDs.contains(row.id)
      let isFading = isExiting && presentation.fadingIDs.contains(row.id)
      content(rows.startIndex + offset, row,
        isCurrent ? bundlePositions[row.id] : presentation.bundlePosition(for: row.id))
        .background(GeometryReader { geometry in
          Color.clear.preference(key: InboxRowFrames.self,
            value: [row.id: geometry.frame(in: .named(position.coordinateSpaceID))])
        })
        .offset(x: isFading ? InboxExitPresentation.exitDistance : 0)
        .opacity(isFading ? 0 : 1)
        .disabled(isExiting)
        .allowsHitTesting(!isExiting)
        .accessibilityHidden(isExiting)
        .transition(.identity)
    }
  }
}
