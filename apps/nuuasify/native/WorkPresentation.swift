import Foundation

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
