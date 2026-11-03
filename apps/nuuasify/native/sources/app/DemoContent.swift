import Foundation

// Generated at packaging time from the existing desktop demo and workboard
// policies. The native app reads data only; it does not ship a JavaScript engine.
struct NativeDemoContent {
  var snapshot: JSONValue
  let boards: [String: JSONValue]

  static func bundled(now: Date = Date()) -> NativeDemoContent? {
    guard let url = Bundle.main.url(forResource: "demo", withExtension: "json"),
      let data = try? Data(contentsOf: url),
      let payload = try? JSONDecoder().decode(JSONValue.self, from: data),
      case .number(let createdAt) = payload["createdAt"] else { return nil }
    let offset = now.timeIntervalSince1970 - createdAt / 1000
    func redate(_ value: JSONValue, key: String = "") -> JSONValue {
      switch value {
      case .object(let fields): return .object(Dictionary(uniqueKeysWithValues: fields.map { ($0.key, redate($0.value, key: $0.key)) }))
      case .array(let entries): return .array(entries.map { redate($0) })
      case .number(let milliseconds) where key == "lastSyncAt": return .number(milliseconds + offset * 1000)
      case .string(let text) where ["timestamp", "updatedAt"].contains(key):
        guard let date = parsedNotificationDate(text) else { return value }
        return .string(date.addingTimeInterval(offset).ISO8601Format())
      default: return value
      }
    }
    return NativeDemoContent(snapshot: redate(payload["snapshot"]), boards: redate(payload["boards"]).object)
  }
  func board(mode: String, query: String) -> JSONValue {
    var result = (boards[mode] ?? .null).object
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if !needle.isEmpty {
      result["cards"] = .array((result["cards"] ?? .null).array.filter { card in
        let labels = ["assignee": "담당자", "reporter": "보고자", "reference": "참조자", "watcher": "지켜보는 중"]
        let names = [card["key"].string, card["title"].string, card["issue"]["assignee"].string,
          card["issue"]["parent"]["key"].string, card["issue"]["parent"]["title"].string]
          + card["relationships"].array.map { labels[$0.string] ?? "" }
          + card["mergeRequests"].array.flatMap { [$0["title"].string, $0["project"].string] }
        return names.joined(separator: " ").localizedCaseInsensitiveContains(needle)
      })
    }
    return .object(result)
  }
  mutating func markRead(items: [InboxNotification], read: Bool) {
    let ids = Set(items.map(\.id))
    var state = snapshot.object
    state["notifications"] = .array(snapshot["notifications"].array.map { raw in
      guard ids.contains(InboxNotification(raw: raw).id) else { return raw }
      var fields = raw.object; fields["read"] = .bool(read); return .object(fields)
    })
    snapshot = .object(state)
  }
}
