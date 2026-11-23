import Foundation

enum InboxPresentationStatus { case loading, checking, welcome, ready, error, empty }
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
    if product == "jira" && raw["commentTextUnavailableStatus"] == .number(404) { return "댓글 확인 불가" }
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

struct FailedReadRecovery {
  let sequence: Int
  let accountGeneration: Int
  let items: [InboxNotification]
  let isRead: Bool
  let message: String
  var retryTitle: String { isRead ? "읽음 처리 다시 시도" : "미읽음 복원 다시 시도" }
}
