import Foundation

enum AppPage: String, CaseIterable, Identifiable {
  case inbox, work, filters, accounts, settings
  var id: String { rawValue }
  var title: String {
    switch self {
    case .inbox: return "알림"
    case .work: return "업무"
    case .filters: return "필터"
    case .accounts: return "계정"
    case .settings: return "설정"
    }
  }
  var icon: String {
    switch self {
    case .inbox: return "tray"
    case .work: return "checklist"
    case .filters: return "line.3.horizontal.decrease"
    case .accounts: return "person.crop.circle"
    case .settings: return "gearshape"
    }
  }
}
struct ConnectedAccount: Identifiable {
  let raw: JSONValue
  var id: String { raw["id"].string }
  var name: String { raw["name"].string }
  var provider: String { raw["provider"].string }
  var serviceName: String { provider == "gitlab" ? "GitLab" : "Atlassian" }
  var host: String { URL(string: raw["baseUrl"].string)?.host ?? raw["baseUrl"].string }
  var error: String { raw["error"].string }
  var syncing: Bool { raw["syncing"].bool }
  var hasOlder: Bool { raw["hasOlder"].bool }
}
enum InboxPresentationStatus { case loading, welcome, ready, error, empty }
enum ConnectionDotStatus { case neutral, connected, error }

struct InboxNotification: Identifiable {
  let raw: JSONValue
  var id: String { accountID + ":" + raw["id"].string }
  var serviceID: JSONValue { raw["id"] }
  var accountID: String { raw["accountId"].string }
  var title: String { raw["title"].string }
  var description: String { raw["description"].string }
  var product: String { raw["product"].string }
  var isRead: Bool { raw["read"].bool }
  var url: String { raw["url"].string }
  var timestamp: String { raw["timestamp"].string }
  var eventLabel: String {
    guard product == "gitlab" else { return "" }
    return Self.gitlabEventLabels[raw["eventType"].string] ?? "GitLab 알림"
  }
  private static let gitlabEventLabels = [
    "assigned": "담당 지정", "mentioned": "멘션", "directly_addressed": "직접 멘션",
    "review_requested": "리뷰 요청", "review_submitted": "리뷰 제출",
    "approval_required": "승인 필요", "added_approver": "승인자 지정",
    "build_failed": "빌드 실패", "unmergeable": "병합 불가", "marked": "할 일 추가",
    "merge_train_removed": "병합 대기열 제외", "member_access_requested": "접근 권한 요청",
    "okr_checkin_requested": "목표 체크인 요청", "ssh_key_expired": "SSH 키 만료",
    "ssh_key_expiring_soon": "SSH 키 만료 예정", "duo_pro_access_granted": "Duo Pro 권한 부여",
    "duo_enterprise_access_granted": "Duo Enterprise 권한 부여",
    "duo_core_access_granted": "Duo Core 권한 부여", "duo_workflow_input_required": "Duo 입력 필요",
    "transfer_failed": "이전 실패",
  ]
  var destination: String {
    let event = [raw["eventType"].string, raw["category"].string, title].joined(separator: " ")
    guard product == "confluence",
      event.range(
        of: "comment|mention|creat|댓글|멘션|생성|만들었", options: [.regularExpression, .caseInsensitive])
        == nil,
      event.range(
        of: "page[-_:]updat(?:e|ed)|페이지를 업데이트했습니다|updated (?:a |the )?page|page updated",
        options: [.regularExpression, .caseInsensitive]) != nil,
      var parts = URLComponents(string: url), parts.scheme == "https", parts.user == nil,
      parts.password == nil, parts.fragment == nil,
      !(parts.queryItems ?? []).contains(where: {
        $0.name.range(of: "comment|version", options: [.regularExpression, .caseInsensitive]) != nil
      }),
      parts.path.range(of: "^/wiki/spaces/[^/]+/pages/[0-9]+(?:/.*)?$", options: .regularExpression)
        != nil
    else { return url }
    parts.path = parts.path.replacingOccurrences(of: "/pages/", with: "/history/")
    parts.query = nil
    return parts.string ?? url
  }
}
struct WorkCard: Identifiable {
  let raw: JSONValue
  var id: String { raw["id"].string }
  var key: String { raw["key"].string }
  var title: String { raw["title"].string }
  var url: String { raw["url"].string }
  var status: String { raw["issue"]["status"].string }
  var statusCategory: String { raw["issue"]["statusCategory"].string }
  var roles: [String] {
    raw["relationships"].array.map { role in
      ["assignee": "담당자", "reporter": "보고자", "reference": "참조자", "watcher": "지켜보는 중"][role.string]
        ?? role.string
    }
  }
  var mergeRequests: [JSONValue] { raw["mergeRequests"].array }
}
struct CommentRuleDraft: Identifiable {
  // Editor identity survives editable rule IDs, reordering, and snapshot refreshes.
  let id = UUID()
  var ruleID: String, name: String, enabled: Bool, pattern: String, flags: String
  var titleTemplate: String, descriptionTemplate: String, actorMode: String, actorNames: String
  init(_ value: JSONValue) {
    ruleID = value["id"].string
    name = value["name"].string
    enabled = value["enabled"] != .bool(false)
    pattern = value["pattern"].string
    flags = value["flags"].string
    titleTemplate = value["titleTemplate"].string
    descriptionTemplate = value["descriptionTemplate"].string
    actorMode =
      value["actorFilter"]["mode"].string.isEmpty ? "all" : value["actorFilter"]["mode"].string
    actorNames = value["actorFilter"]["names"].array.map(\.string).joined(separator: "\n")
  }
  var value: JSONValue {
    .object([
      "id": .string(ruleID), "name": .string(name), "enabled": .bool(enabled),
      "pattern": .string(pattern),
      "flags": .string(flags.trimmingCharacters(in: .whitespacesAndNewlines)),
      "titleTemplate": .string(titleTemplate), "descriptionTemplate": .string(descriptionTemplate),
      "actorFilter": .object([
        "mode": .string(actorMode),
        "names": .array(
          actorNames.components(separatedBy: .newlines).map {
            $0.trimmingCharacters(in: .whitespacesAndNewlines)
          }.filter { !$0.isEmpty }.map(JSONValue.string)),
      ]),
    ])
  }
}
