import Foundation

let inboxProductOrder = ["jira", "gitlab", "confluence", "figma"]

func productName(_ key: String) -> String {
  ["jira": "Jira", "gitlab": "GitLab", "confluence": "Confluence", "figma": "Figma"][key] ?? key
}
func parsedNotificationDate(_ value: String) -> Date? {
  let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
  let wholeSeconds = Date.ISO8601FormatStyle(includingFractionalSeconds: false)
  return (try? fractional.parse(value)) ?? (try? wholeSeconds.parse(value))
}

func formattedDate(_ value: String) -> String {
  guard let date = parsedNotificationDate(value) else { return value }
  return date.formatted(date: .abbreviated, time: .shortened)
}

private func jiraActivityIdentity(_ item: JSONValue) -> String? {
  let activity = item["jiraActivity"]
  guard item["product"].string == "jira", !item["accountId"].string.isEmpty,
    !activity["id"].string.isEmpty, !activity["title"].string.isEmpty
  else { return nil }
  return JSONValue.array([
    .string("jira-activity"), item["accountId"], activity["id"],
  ]).pretty
}

struct InboxArrivalPresentation {
  let items: [JSONValue]
  var count: Int {
    let activities = items.compactMap(jiraActivityIdentity)
    return items.count - activities.count + Set(activities).count
  }
  var targets: JSONValue {
    .array(items.map { .object(["id": $0["id"], "accountId": $0["accountId"]]) })
  }
}

struct InboxBundle: Identifiable {
  let items: [InboxNotification]
  let identity: String
  var openTarget: InboxNotification? {
    // Attachments can arrive after their comment; keep the comment anchor when available.
    items.first { item in
      guard item.product == "jira", let url = URLComponents(string: item.destination) else { return false }
      let reference = url.queryItems?.first { ["focusedCommentId", "commentId"].contains($0.name) }?.value
        ?? url.fragment.flatMap { $0.hasPrefix("comment-") ? String($0.dropFirst(8)) : nil }
      return reference.map { !$0.isEmpty && $0.utf8.allSatisfy { (48...57).contains($0) } } ?? false
    } ?? items.first { !$0.destination.isEmpty }
  }
  var activitySummary: [String] {
    guard let newest = items.first, jiraActivityIdentity(newest.raw) != nil else { return [] }
    return newest.raw["jiraActivity"]["summary"].array.map(\.string).filter { !$0.isEmpty }
  }
  var id: String {
    guard items.count > 1 else { return items.first?.id ?? identity }
    return "bundle:" + (items.first.flatMap { jiraActivityIdentity($0.raw) } ?? items.last?.id ?? identity)
  }
  var isRead: Bool { items.allSatisfy(\.isRead) }
  var timestamp: String { items.first?.timestamp ?? "" }
  var description: String {
    guard let newest = items.first else { return "" }
    let activityActor = newest.raw["jiraActivity"]["actorName"].string
    let actor = jiraActivityIdentity(newest.raw) != nil && !activityActor.isEmpty
      ? activityActor : newest.raw["actorName"].string
    if newest.product == "confluence" {
      let space = URL(string: newest.url)?.path.components(separatedBy: "/").dropFirst(3).first ?? ""
      var pages: [String] = []
      for item in items {
        let title = item.raw["subjectTitle"].string
        if !title.isEmpty && !pages.contains(title) { pages.append(title) }
      }
      return "\(space), \(pages.isEmpty ? "각 페이지를 펼쳐서 확인하세요" : pages.joined(separator: ", "))"
    }
    let subject = newest.raw["subjectTitle"].string
    if jiraActivityIdentity(newest.raw) != nil {
      let correlation = ["proximity": "동시 활동", "activity-window": "연속 활동", "template-window": "연속 언급"][newest.raw["jiraActivity"]["correlation"].string] ?? ""
      return [actor, subject, correlation]
        .filter { !$0.isEmpty }.joined(separator: ", ")
    }
    return "\(actor), \(subject.isEmpty ? "연속된 댓글 알림" : subject)"
  }
  var title: String {
    guard let newest = items.first else { return "" }
    if jiraActivityIdentity(newest.raw) != nil { return newest.raw["jiraActivity"]["title"].string }
    if newest.product == "confluence" {
      return "\(newest.raw["actorName"].string), 페이지 업데이트 \(items.count)개"
    }
    let key = URL(string: newest.url)?.path.components(separatedBy: "/").last ?? ""
    return "\(key), 댓글 \(items.count)개"
  }
}
func bundleInbox(_ items: [InboxNotification]) -> [InboxBundle] {
  struct Window {
    var items: [InboxNotification]
    let identity: String
    let start: Date
    var newest: Date
  }
  func identity(_ item: InboxNotification) -> (String, TimeInterval)? {
    let actor = item.raw["actorName"].string.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !actor.isEmpty, let url = URLComponents(string: item.url), url.scheme == "https",
      let host = url.host
    else { return nil }
    let scope: String
    let duration: TimeInterval
    if item.product == "jira", item.raw.object["commentRuleId"] == nil,
      item.title.range(
        of: "댓글을 추가했습니다|commented on|added a comment",
        options: [.regularExpression, .caseInsensitive]) != nil,
      url.path.range(
        of: "^/browse/[A-Z][A-Z0-9_]*-[0-9]+/?$", options: [.regularExpression, .caseInsensitive])
        != nil,
      url.queryItems?.contains(where: { $0.name == "focusedCommentId" && !($0.value ?? "").isEmpty }
      ) == true
    {
      scope = url.path.uppercased()
      duration = 30
    } else if item.product == "confluence",
      item.title.range(
        of: "페이지를 업데이트했습니다|updated (?:a |the )?page|page updated",
        options: [.regularExpression, .caseInsensitive]) != nil, url.user == nil,
      url.password == nil,
      url.path.range(of: "^/wiki/spaces/[^/]+/pages/[0-9]+(?:/|$)", options: .regularExpression)
        != nil
    {
      scope = url.path.components(separatedBy: "/")[3]
      duration = 120
    } else {
      return nil
    }
    let keys = [
      item.accountID, host, String(url.port ?? 443), scope, actor, item.raw["eventType"].string,
      item.raw["category"].string, item.product == "jira" ? item.title : "page-update",
    ]
    return (JSONValue.array(keys.map(JSONValue.string)).pretty, duration)
  }
  let chronological = items.map { (item: $0, date: parsedNotificationDate($0.timestamp)) }
    .sorted { ($0.date ?? .distantPast) < ($1.date ?? .distantPast) }
  var windows: [Window] = []
  var latest: [String: Int] = [:]
  for entry in chronological {
    let item = entry.item
    if let key = jiraActivityIdentity(item.raw) {
      let time = entry.date ?? .distantPast
      if let index = latest[key] {
        windows[index].items.append(item)
        windows[index].newest = time
      } else {
        latest[key] = windows.count
        windows.append(Window(items: [item], identity: key, start: time, newest: time))
      }
      continue
    }
    guard let (key, duration) = identity(item), let time = entry.date else {
      windows.append(
        Window(
          items: [item], identity: item.id, start: .distantPast, newest: entry.date ?? .distantPast)
      )
      continue
    }
    if let index = latest[key], time.timeIntervalSince(windows[index].start) <= duration {
      windows[index].items.append(item)
      windows[index].newest = time
    } else {
      latest[key] = windows.count
      windows.append(Window(items: [item], identity: key, start: time, newest: time))
    }
  }
  return windows.sorted { $0.newest > $1.newest }
    .map { InboxBundle(items: $0.items.reversed(), identity: $0.identity) }
}

// A flat projection lets the scrolling container create individual rows lazily.
enum InboxRow: Identifiable {
  case productHeader(product: String, count: Int)
  case accountHeader(product: String, account: ConnectedAccount)
  case bundleHeader(InboxBundle)
  case notification(InboxNotification)

  var id: String {
    switch self {
    case .productHeader(let product, _): return "product:" + product
    case .accountHeader(let product, let account): return "account:" + product + ":" + account.id
    case .bundleHeader(let bundle): return bundle.id
    case .notification(let item): return item.id
    }
  }
}

func inboxRows(
  notifications: [InboxNotification], accounts: [ConnectedAccount],
  collapsedProducts: Set<String>, expandedBundleIDs: Set<String>
) -> [InboxRow] {
  let accountCounts = Dictionary(grouping: accounts, by: \.provider).mapValues { $0.count }
  var rows: [InboxRow] = []
  for product in inboxProductOrder {
    let productItems = notifications.filter { $0.product == product }
    guard !productItems.isEmpty else { continue }
    rows.append(.productHeader(product: product, count: productItems.count))
    guard !collapsedProducts.contains(product) else { continue }
    for account in accounts {
      let members = productItems.filter { $0.accountID == account.id }
      guard !members.isEmpty else { continue }
      if accountCounts[account.provider, default: 0] > 1 {
        rows.append(.accountHeader(product: product, account: account))
      }
      for bundle in bundleInbox(members) {
        if bundle.items.count == 1, let item = bundle.items.first {
          rows.append(.notification(item))
        } else {
          rows.append(.bundleHeader(bundle))
          if expandedBundleIDs.contains(bundle.id) {
            rows.append(contentsOf: bundle.items.map(InboxRow.notification))
          }
        }
      }
    }
  }
  return rows
}

struct BundleChildPosition {
  let first: Bool
  let last: Bool
}
func inboxBundleChildren(_ rows: [InboxRow], expandedIDs: Set<String>) -> [String: BundleChildPosition] {
  Dictionary(uniqueKeysWithValues: rows.flatMap { row -> [(String, BundleChildPosition)] in
    guard case .bundleHeader(let bundle) = row, expandedIDs.contains(bundle.id) else { return [] }
    return bundle.items.enumerated().map { index, item in
      (item.id, BundleChildPosition(first: index == 0, last: index == bundle.items.count - 1))
    }
  })
}
