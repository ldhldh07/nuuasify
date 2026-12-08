import Foundation

enum NotificationOpenDecision {
  case sample
  case open(url: String)
  case unavailable
}

func notificationOpenDecision(
  _ item: InboxNotification, original: Bool, isDemo: Bool
) -> NotificationOpenDecision {
  if isDemo { return .sample }
  let target = original ? item.url : (item.destination.isEmpty ? item.searchURL : item.destination)
  return target.isEmpty ? .unavailable : .open(url: target)
}

func shouldMarkNotificationReadOnOpen(_ item: InboxNotification, settings: JSONValue) -> Bool {
  settings["markAsReadOnOpen"].bool && !item.isRead
}

struct NotificationReadBatch {
  let accountID: String
  let items: [InboxNotification]
}

// Provider mutations are account-scoped and retain the existing 1000-ID limit.
func notificationReadBatches(_ items: [InboxNotification]) -> [NotificationReadBatch] {
  Set(items.map(\.accountID)).flatMap { account in
    let members = items.filter { $0.accountID == account }
    return stride(from: 0, to: members.count, by: 1000).map { offset in
      NotificationReadBatch(accountID: account, items: Array(members[offset..<min(offset + 1000, members.count)]))
    }
  }
}

// A late detail can move a window's anchor. Preserve navigation by original
// account-scoped notification identity rather than retaining an obsolete header ID.
func reconcileInboxBundleNavigation(
  previous: [InboxBundle], current: [InboxBundle], expandedIDs: Set<String>, focusedID: String?
) -> (expandedIDs: Set<String>, focusedID: String?) {
  var nextExpanded = expandedIDs
  var nextFocus = focusedID
  for old in previous where old.items.count > 1
    && (expandedIDs.contains(old.id) || focusedID == old.id)
  {
    let members = Set(old.items.map(\.id))
    let replacements = current.compactMap { bundle -> (bundle: InboxBundle, overlap: Int)? in
      let overlap = bundle.items.filter { members.contains($0.id) }.count
      return overlap > 0 ? (bundle, overlap) : nil
    }
    if expandedIDs.contains(old.id) {
      nextExpanded.remove(old.id)
      nextExpanded.formUnion(replacements.filter { $0.bundle.items.count > 1 }.map { $0.bundle.id })
    }
    if focusedID == old.id {
      nextFocus = replacements.max { $0.overlap < $1.overlap }?.bundle.id
    }
  }
  return (nextExpanded, nextFocus)
}

enum InboxKeyboardAction {
  case focus(String)
  case toggleBundle(String)
  case openBundle(InboxBundle)
  case open(InboxNotification)
  case markRead([InboxNotification])
}

func inboxKeyboardAction(_ key: String, focusedID: String?, rows: [InboxRow]) -> InboxKeyboardAction? {
  let selectableRows = rows.filter {
    switch $0 {
    case .notification, .bundleHeader: return true
    case .productHeader, .accountHeader: return false
    }
  }
  guard !selectableRows.isEmpty else { return nil }
  let current = selectableRows.firstIndex { $0.id == focusedID }
  if ["j", "down", "k", "up"].contains(key) {
    let step = key == "j" || key == "down" ? 1 : -1
    let index = current.map { min(max($0 + step, 0), selectableRows.count - 1) } ?? 0
    return .focus(selectableRows[index].id)
  }
  guard let current else { return nil }
  switch (key, selectableRows[current]) {
  case ("enter", .bundleHeader(let bundle)): return .openBundle(bundle)
  case (" ", .bundleHeader(let bundle)): return .toggleBundle(bundle.id)
  case ("enter", .notification(let item)): return .open(item)
  case ("e", .bundleHeader(let bundle)): return .markRead(bundle.items)
  case ("e", .notification(let item)): return .markRead([item])
  default: return nil
  }
}
