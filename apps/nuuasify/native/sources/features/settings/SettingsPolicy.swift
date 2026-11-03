import Foundation

enum SettingUpdatePlan: Equatable {
  case save
  case enableNotificationsThenSave

  init(key: String, value: Bool) {
    self = key == "desktopNotifications" && value ? .enableNotificationsThenSave : .save
  }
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
