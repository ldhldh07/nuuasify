import Foundation

enum SettingUpdatePlan: Equatable {
  case save
  case enableNotificationsThenSave

  init(key: String, value: Bool) {
    self = key == "desktopNotifications" && value ? .enableNotificationsThenSave : .save
  }
}

enum DesktopBannerKind: String, CaseIterable, Identifiable {
  case mentions, jiraAssignments, gitlabReviewRequests
  case jiraComments, jiraIssueChanges, gitlabReviewSubmissions, gitlabOther
  case confluenceActivity, figmaReplies, figmaReactions, orcaResults, other

  static let setting = "desktopNotificationKinds"
  var id: String { rawValue }
  var title: String {
    switch self {
    case .mentions: "나를 멘션"
    case .jiraAssignments: "Jira 티켓 할당"
    case .gitlabReviewRequests: "GitLab 리뷰 요청"
    case .jiraComments: "Jira 댓글"
    case .jiraIssueChanges: "Jira 상태·첨부 등 변경"
    case .gitlabReviewSubmissions: "GitLab 리뷰 제출"
    case .gitlabOther: "기타 GitLab 활동"
    case .confluenceActivity: "Confluence 문서 활동"
    case .figmaReplies: "Figma 댓글과 답글"
    case .figmaReactions: "Figma 이모지 반응"
    case .orcaResults: "Orca 작업 결과"
    case .other: "기타 서비스 알림"
    }
  }

  var operationKey: String { "setting-banner-" + rawValue }
}

extension CommentRuleDraft {
  var actorFilterSummary: String {
    let count = actorNames.split(whereSeparator: \.isNewline)
      .filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }.count
    return actorMode == "all" ? "이름 필터 없음"
      : "\(count)개 이름 \(actorMode == "blocklist" ? "숨김" : "만 표시")"
  }
}

struct CommentRulePreview {
  let raw: JSONValue
  var isHidden: Bool { raw["hidden"].bool }
  var actorName: String { raw["matchedActor"].string }
  var title: String { raw["title"].string }
  var description: String { raw["description"].string }
  var hiddenReason: String {
    raw["hiddenReason"].string == "blocklist" ? "숨길 이름 목록에 있어요." : "표시할 이름 목록에 없어요."
  }
}
