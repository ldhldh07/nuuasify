import Foundation

enum InboxPresentationStatus { case loading, checking, welcome, ready, error, empty }
enum UnreadStatusPhase { case offline, checking, failed, waiting }
struct UnreadStatusPresentation {
  let phase: UnreadStatusPhase
  let title: String
  let detail: String
  let errorDetail: String
  var isChecking: Bool { phase == .checking }
  var isWarning: Bool { phase == .offline || phase == .failed }
  var icon: String {
    switch phase {
    case .offline: return "wifi.slash"
    case .failed: return "exclamationmark.bubble"
    case .checking, .waiting: return "text.bubble"
    }
  }
}
func unreadStatusPresentation(account: ConnectedAccount, online: Bool, isRetrying: Bool) -> UnreadStatusPresentation {
  let phase: UnreadStatusPhase
  if !online { phase = .offline }
  else if account.checkingUnread || account.syncing || isRetrying { phase = .checking }
  else if !account.unreadError.isEmpty || !account.error.isEmpty { phase = .failed }
  else { phase = .waiting }

  let title: String
  let guidance: String
  switch phase {
  case .offline:
    title = "\(account.serviceName) 미읽음 확인이 중단됐어요. 연결되면 다시 확인해요."
    guidance = "연결되면 자동으로 다시 확인해요."
  case .checking:
    title = "\(account.serviceName) 미읽음 알림 확인 중…"
    guidance = "확인한 알림부터 표시해요."
  case .failed:
    title = "\(account.serviceName) 미읽음 확인을 완료하지 못했어요."
    guidance = "미읽음 다시 확인을 눌러 다시 확인해 주세요."
  case .waiting:
    title = "\(account.serviceName) 미읽음 확인 대기 중"
    guidance = "미읽음 다시 확인을 눌러 남은 알림을 확인해 주세요."
  }
  let remaining: String
  if account.unreadFailedComments > 0 {
    remaining = "댓글 \(account.unreadPendingComments)개 확인이 남아 있어요. 이 중 \(account.unreadFailedComments)개는 다시 확인해야 해요."
  } else if account.unreadPendingComments > 0 {
    remaining = "댓글 \(account.unreadPendingComments)개 확인이 남아 있어요."
  } else if !account.unreadScanComplete {
    remaining = "아직 확인하지 않은 알림이 있을 수 있어요."
  } else { remaining = "미읽음 확인이 아직 끝나지 않았어요." }
  return UnreadStatusPresentation(phase: phase, title: title, detail: remaining + " " + guidance,
    errorDetail: phase == .failed ? (account.unreadError.isEmpty ? account.error : account.unreadError) : "")
}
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
  var searchURL: String { product == "confluence" && url.isEmpty ? raw["searchUrl"].string : "" }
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
