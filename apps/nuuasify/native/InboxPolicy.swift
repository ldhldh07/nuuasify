import Foundation

enum NotificationOpenDecision {
  case sample(markRead: Bool)
  case open(url: String)
  case unavailable
}

func notificationOpenDecision(
  _ item: InboxNotification, original: Bool, isDemo: Bool, settings: JSONValue
) -> NotificationOpenDecision {
  let markRead = shouldMarkNotificationReadOnOpen(item, settings: settings)
  if isDemo { return .sample(markRead: markRead) }
  let target = original ? item.url : item.destination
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

enum InboxKeyboardAction {
  case focus(String)
  case toggleBundle(String)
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
  case ("enter", .bundleHeader(let bundle)): return .toggleBundle(bundle.id)
  case ("enter", .notification(let item)): return .open(item)
  case ("e", .bundleHeader(let bundle)): return .markRead(bundle.items)
  case ("e", .notification(let item)): return .markRead([item])
  default: return nil
  }
}
