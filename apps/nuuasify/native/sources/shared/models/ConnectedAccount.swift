import Foundation

enum FigmaFileIssue: String {
  case forbidden, notFound

  var message: String {
    switch self {
    case .forbidden: return "댓글 조회가 거부됐어요. 공유 권한을 확인해 주세요."
    case .notFound: return "파일을 찾을 수 없어요. 링크를 확인해 주세요."
    }
  }
}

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
  var figmaFileIssuesByLink: [String: FigmaFileIssue] {
    let keys = raw["figmaFiles"].array.map(\.string)
    return zip(keys, figmaFileLinks).reduce(into: [:]) { issues, file in
      issues[file.1] = FigmaFileIssue(rawValue: raw["figmaFileIssues"][file.0].string)
    }
  }
  var error: String { raw["error"].string }
  var syncing: Bool { raw["syncing"].bool }
  var readSyncError: String { raw["readSyncError"].string }
  var needsReadSyncAttention: Bool { raw["readSyncNeedsAttention"].bool || !readSyncError.isEmpty }
  var pendingReadCount: Int { Int(raw["pendingReadCount"].string) ?? 0 }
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
