import Foundation

struct WorkListPresentation {
  let work: JSONValue
  let mode: String
  let query: String
  let isDemo: Bool
  let online: Bool
  let error: String
  let refreshing: Bool

  var hasWorkCache: Bool {
    work["accounts"].array.contains {
      let syncedAt = $0["lastSyncAt"].string
      return !syncedAt.isEmpty && syncedAt != "0"
    }
  }
  var isCountLoading: Bool {
    guard !isDemo, error.isEmpty, online, work["online"] != .bool(false) else { return false }
    let accounts = work["accounts"].array
    let initialLoad = !work["loaded"].bool && accounts.isEmpty
    let isRefreshing = refreshing || accounts.contains { $0["loading"].bool }
    let awaitingFirstSync = accounts.isEmpty || accounts.contains {
      ($0["lastSyncAt"].string.isEmpty || $0["lastSyncAt"].string == "0")
        && $0["error"].string.isEmpty
    }
    return initialLoad || isRefreshing && awaitingFirstSync
  }
  var emptyTitle: String {
    if !query.isEmpty { return "일치하는 업무가 없어요" }
    return ["mine": "표시할 내 업무가 없어요", "reviews": "대기 중인 리뷰 요청이 없어요"][mode]
      ?? "표시할 티켓이 없어요"
  }
  var emptyDescription: String {
    ["mine": "내 담당 업무와 미읽은 멘션이 여기에 모여요.", "reviews": "나에게 검토가 요청된 MR이 여기에 모여요."][mode]
      ?? "Jira 업무와 알림의 티켓을 모아 보여드려요."
  }
}

struct WorkGroupPresentation: Identifiable {
  let id: String
  let title: String
  let count: Int
  let nodes: [WorkPresentationNode]
}

func workPresentationGroups(_ cards: [WorkCard], nodes: [WorkPresentationNode]) -> [WorkGroupPresentation] {
  let groups = [
    ("follow-up", "배포 및 검증 확인"), ("in-progress", "진행 중"),
    ("dev-deployed", "진행 중 (Dev 배포)"), ("backlog", "할 일 / 백로그"),
    ("other", "기타 확인"), ("awaiting-next-step", "후속 절차 대기"),
  ]
  let counts = Dictionary(grouping: cards, by: workPresentationGroup).mapValues(\.count)
  let groupedNodes = Dictionary(grouping: nodes) { workPresentationGroup($0.card) }
  return groups.compactMap { id, title in
    guard let members = groupedNodes[id], !members.isEmpty else { return nil }
    return WorkGroupPresentation(id: id, title: title, count: counts[id, default: 0], nodes: members)
  }
}

struct WorkCardPresentation {
  let card: WorkCard
  var roleKinds: [String] {
    let roles = card.raw["relationships"].array.map(\.string)
    let direct = roles.filter { $0 != "watcher" }
    return direct.isEmpty ? roles : direct
  }
  var activeRequests: [JSONValue] { card.mergeRequests.filter { MergeRequestPresentation(raw: $0).isActiveWork } }
  var referenceRequests: [JSONValue] { card.mergeRequests.filter { !MergeRequestPresentation(raw: $0).isActiveWork } }
  var actions: [JSONValue] {
    card.raw["actions"].array.filter { $0["kind"].string != "assigned" || !roleKinds.contains("assignee") }
  }
  var referenceTitle: String {
    referenceRequests.contains {
      $0["state"].string == "closed" && ["work", "unlinked"].contains($0["relationship"].string)
    } ? "참고 및 닫힌 MR" : "참고 MR"
  }
  var parentLabel: String {
    let parent = card.raw["issue"]["parent"]
    return parent["key"].string
      + (parent["title"].string == parent["key"].string ? "" : ", " + parent["title"].string)
  }
}

struct WorkChildrenPresentation {
  let children: JSONValue
  let nestedChildren: [WorkPresentationNode]
  var items: [JSONValue] {
    let nestedURLs = Set(nestedChildren.map { $0.card.url })
    return children["items"].array.filter { !nestedURLs.contains($0["url"].string) }
  }
  var isVisible: Bool { !items.isEmpty || children["unavailable"].bool || children["truncated"].bool }
  var completedCount: Int { items.filter { $0["statusCategory"].string == "done" }.count }
  var showsProgress: Bool { !children["unavailable"].bool && !children["truncated"].bool && !items.isEmpty }
  var completionFraction: Double { items.isEmpty ? 0 : Double(completedCount) / Double(items.count) }
  var title: String {
    children["unavailable"].bool ? "하위 작업, 확인 필요"
      : "\(nestedChildren.isEmpty ? "하위 작업" : "다른 하위 작업") \(items.count)\(children["truncated"].bool ? "+" : "")개, \(completedCount)개 완료"
  }
}

struct MergeRequestPresentation {
  let raw: JSONValue
  var isActiveWork: Bool {
    ["work", "unlinked"].contains(raw["relationship"].string) && raw["state"].string != "closed"
  }
  var canOpen: Bool { raw["metadataKnown"] != .bool(false) && !raw["url"].string.isEmpty }
  var status: String {
    if raw["state"].string == "merged" { return "병합됨" }
    if raw["state"].string == "closed" { return "닫힘" }
    if raw["state"].string == "opened" { return raw["draft"].bool ? "초안" : "열림" }
    return "상태 미확인"
  }
  var relationship: String {
    if raw["relationship"].string == "work" {
      return raw["state"].string == "closed" ? "작업 MR" : "메인 작업 MR"
    }
    if raw["relationship"].string == "unlinked" { return "" }
    return raw["relationship"].string.isEmpty ? "" : "참고 MR"
  }
  var pipelineLabel: String {
    ["success": "빌드 성공", "failed": "빌드 실패", "running": "빌드 중", "pending": "빌드 대기",
      "canceled": "빌드 취소", "skipped": "빌드 생략", "manual": "수동 작업 대기"][raw["pipelineStatus"].string]
      ?? "빌드 상태 미확인"
  }
}

func workPresentationGroup(_ card: WorkCard) -> String {
  if card.status.trimmingCharacters(in: .whitespacesAndNewlines).range(
    of: "^ready[\\s_-]+for[\\s_-]+(?:merge|release)$",
    options: [.regularExpression, .caseInsensitive]
  ) != nil {
    return "awaiting-next-step"
  }
  if card.statusCategory == "indeterminate"
    && card.raw["issue"]["deploymentStatus"].string
      .trimmingCharacters(in: .whitespacesAndNewlines).range(
        of: "^dev\\s+배포$", options: [.regularExpression, .caseInsensitive]) != nil
  {
    return "dev-deployed"
  }
  if !card.raw["followUp"].isNull { return "follow-up" }
  return ["indeterminate": "in-progress", "new": "backlog"][card.statusCategory] ?? "other"
}

struct WorkPresentationNode: Identifiable {
  let card: WorkCard
  let children: [WorkPresentationNode]
  var id: String { card.id }
}

// Only already-filtered cards can be nested. A search keeps each result visible
// on its own; cross-account parents and cycles never create hidden membership.
func workPresentationNodes(_ cards: [WorkCard], mode: String, query: String)
  -> [WorkPresentationNode]
{
  let flat = { cards.map { WorkPresentationNode(card: $0, children: []) } }
  guard mode == "mine", query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
    return flat()
  }
  let byURL = cards.reduce(into: [String: WorkCard]()) { result, card in
    if !card.url.isEmpty { result[card.url] = card }
  }
  func parent(of card: WorkCard) -> WorkCard? {
    let issue = card.raw["issue"]
    guard let candidate = byURL[issue["parent"]["url"].string], candidate.id != card.id,
      issue["assignedToMe"].bool, candidate.raw["issue"]["assignedToMe"].bool,
      !issue["accountId"].string.isEmpty,
      issue["accountId"] == candidate.raw["issue"]["accountId"],
      workPresentationGroup(card) != "other",
      workPresentationGroup(card) == workPresentationGroup(candidate)
    else { return nil }
    return candidate
  }
  func hasCycle(_ card: WorkCard) -> Bool {
    var seen = Set<String>()
    var current: WorkCard? = card
    while let item = current {
      guard seen.insert(item.id).inserted else { return true }
      current = parent(of: item)
    }
    return false
  }
  let parents: [String: String] = cards.reduce(into: [:]) { result, card in
    if !hasCycle(card), let ancestor = parent(of: card) { result[card.id] = ancestor.id }
  }
  let byParent = cards.reduce(into: [String: [WorkCard]]()) { result, card in
    if let parentID = parents[card.id] { result[parentID, default: []].append(card) }
  }
  func node(_ card: WorkCard) -> WorkPresentationNode {
    WorkPresentationNode(card: card, children: (byParent[card.id] ?? []).map(node))
  }
  let ranks = cards.enumerated().reduce(into: [String: Int]()) { $0[$1.element.id] = $1.offset }
  func firstRank(_ node: WorkPresentationNode) -> Int {
    node.children.map(firstRank).reduce(ranks[node.id] ?? .max, min)
  }
  return cards.filter { parents[$0.id] == nil }.map(node).sorted { firstRank($0) < firstRank($1) }
}

func timelineDay(_ timestamp: String) -> String {
  let iso = ISO8601DateFormatter()
  iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  let date = iso.date(from: timestamp) ?? ISO8601DateFormatter().date(from: timestamp)
  guard let date = date else { return "" }
  let formatter = DateFormatter()
  formatter.locale = Locale(identifier: "ko_KR")
  formatter.dateFormat = "yyyy년 M월 d일"
  return formatter.string(from: date)
}
func timelineTime(_ timestamp: String) -> String {
  let iso = ISO8601DateFormatter()
  iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  let date = iso.date(from: timestamp) ?? ISO8601DateFormatter().date(from: timestamp)
  guard let date = date else { return "" }
  let formatter = DateFormatter()
  formatter.dateFormat = "HH:mm"
  return formatter.string(from: date)
}
