import Foundation
import SwiftUI

@MainActor final class NativeNavigation: ObservableObject {
  @Published var page: AppPage = .inbox
  @Published var query = ""
}

// Ordered Rust events own server state; demo data never replaces that source.
@MainActor final class NativeSession: ObservableObject {
  @Published private(set) var snapshot: JSONValue = .object([:])
  @Published var demo: NativeDemoContent?
  @Published var loaded = false
  private(set) var snapshotRevision = 0
  private(set) var accountGeneration = 0

  var isDemo: Bool { demo != nil }
  var displayedSnapshot: JSONValue { demo?.snapshot ?? snapshot }
  var connectedAccounts: [ConnectedAccount] { snapshot["accounts"].array.map(ConnectedAccount.init) }
  var accounts: [ConnectedAccount] { displayedSnapshot["accounts"].array.map(ConnectedAccount.init) }
  var settings: JSONValue { snapshot["settings"] }
  var online: Bool { displayedSnapshot["online"] != .bool(false) }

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
