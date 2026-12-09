import Foundation

struct ConnectedAccount: Identifiable {
  let raw: JSONValue
  var id: String { raw["id"].string }
  var name: String { raw["name"].string }
  var provider: String { raw["provider"].string }
  var serviceName: String {
    switch provider {
    case "gitlab": return "GitLab"
    case "figma": return "Figma"
    default: return "Atlassian"
    }
  }
  var notificationProducts: Set<String> {
    switch provider {
    case "gitlab": return ["gitlab"]
    case "figma": return ["figma"]
    default: return ["jira", "confluence"]
    }
  }
  var host: String { URL(string: raw["baseUrl"].string)?.host ?? raw["baseUrl"].string }
  var figmaFileLinks: [String] {
    let links = raw["figmaFileLinks"].array.map(\.string)
    return links.isEmpty ? raw["figmaFiles"].array.map { "https://www.figma.com/file/\($0.string)" } : links
  }
  var error: String { raw["error"].string }
  var syncing: Bool { raw["syncing"].bool }
  var hasOlder: Bool { raw["hasOlder"].bool }
  var unreadComplete: Bool { raw["unreadComplete"] != .bool(false) }
  var unreadScanComplete: Bool { raw["unreadScanComplete"].isNull ? unreadComplete : raw["unreadScanComplete"].bool }
  var unreadPendingComments: Int { max(0, Int(raw["unreadPendingComments"].string) ?? 0) }
  var unreadFailedComments: Int { max(0, Int(raw["unreadFailedComments"].string) ?? 0) }
  var checkingUnread: Bool { raw["checkingUnread"].bool }
  var loadingUnread: Bool { raw["loadingUnread"].bool }
  var unreadError: String { raw["unreadError"].string }
  var unreadUnavailableComments: Int { max(0, Int(raw["unreadUnavailableComments"].string) ?? 0) }
}
