import Foundation
import SwiftUI

@MainActor final class NativeNavigation: ObservableObject {
  @Published var page: AppPage = .inbox
  @Published var query = ""
}

// Ordered Rust events own server state; demo data never replaces that source.
@MainActor final class NativeSession: ObservableObject {
  struct ReadIntent {
    let sequence: Int
    let isRead: Bool
    var startedAtRevision: Int?
    var requestSucceeded = false
  }
  @Published private(set) var snapshot: JSONValue = .object([:])
  @Published private(set) var readOverrides: [String: Bool] = [:]
  private(set) var pendingReads: [String: ReadIntent] = [:]
  @Published var demo: NativeDemoContent?
  @Published var loaded = false
  private(set) var snapshotRevision = 0
  private(set) var accountGeneration = 0

  var isDemo: Bool { demo != nil }
  private var displayedSource: JSONValue { demo?.snapshot ?? snapshot }
  var displayedSnapshot: JSONValue {
    if let demo { return demo.snapshot }
    return snapshot(applying: readOverrides)
  }
  func snapshot(applying overrides: [String: Bool]) -> JSONValue {
    guard !overrides.isEmpty else { return snapshot }
    var displayed = snapshot.object
    displayed["notifications"] = .array(snapshot["notifications"].array.map { raw in
      guard let read = overrides[InboxNotification(raw: raw).id] else { return raw }
      var item = raw.object
      item["read"] = .bool(read)
      return .object(item)
    })
    return .object(displayed)
  }
  var workboardReadOverrides: [JSONValue] {
    guard !isDemo else { return [] }
    return snapshot["notifications"].array.compactMap { raw in
      let item = InboxNotification(raw: raw)
      guard let read = readOverrides[item.id] else { return nil }
      return .object(["accountId": .string(item.accountID), "id": item.serviceID, "read": .bool(read)])
    }
  }
  func setPendingReads(_ intents: [String: ReadIntent]) {
    pendingReads = intents
    let projection = intents.mapValues(\.isRead)
    if projection != readOverrides { readOverrides = projection }
  }
  var connectedAccounts: [ConnectedAccount] { snapshot["accounts"].array.map(ConnectedAccount.init) }
  var accounts: [ConnectedAccount] { displayedSource["accounts"].array.map(ConnectedAccount.init) }
  var settings: JSONValue { snapshot["settings"] }
  var online: Bool { displayedSource["online"] != .bool(false) }

  // nil rejects malformed frames; false still represents an accepted snapshot.
  func applySnapshot(_ value: JSONValue) -> Bool? {
    guard case .array = value["accounts"], case .array = value["notifications"] else { return nil }
    let accountsChanged = Set(connectedAccounts.map(\.id)) != Set(value["accounts"].array.map { $0["id"].string })
    if accountsChanged { accountGeneration += 1 }
    snapshotRevision += 1
    snapshot = value
    loaded = true
    return accountsChanged
  }
}
