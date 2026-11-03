import Foundation

private func card(
  _ id: String, parent: String? = nil, account: String = "account", assigned: Bool = true,
  status: String = "진행 중", category: String = "indeterminate", deployment: String = "",
  followUp: Bool = false
) -> WorkCard {
  WorkCard(
    raw: .object([
      "id": .string(id), "key": .string(id), "url": .string("https://example.test/browse/" + id),
      "issue": .object([
        "status": .string(status), "statusCategory": .string(category),
        "deploymentStatus": .string(deployment), "accountId": .string(account),
        "assignedToMe": .bool(assigned),
        "parent": parent.map { .object(["url": .string("https://example.test/browse/" + $0)]) }
          ?? .null,
      ]),
      "followUp": followUp ? .object(["url": .string("https://example.test")]) : .null,
    ]))
}
private func nodeIDs(_ nodes: [WorkPresentationNode]) -> [String] {
  nodes.flatMap { [$0.id] + nodeIDs($0.children) }
}

@main struct WorkPresentationTests {
  static func main() {
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message)
      checked += 1
    }
    expect(workPresentationGroup(card("A", followUp: true)) == "follow-up", "follow-up group")
    expect(workPresentationGroup(card("A")) == "in-progress", "in-progress group")
    expect(
      workPresentationGroup(card("A", deployment: " Dev 배포 ", followUp: true)) == "dev-deployed",
      "deployed wins follow-up")
    expect(
      workPresentationGroup(
        card("A", status: " READY_for-release ", deployment: "Dev 배포", followUp: true))
        == "awaiting-next-step", "awaiting wins all other groups")
    expect(workPresentationGroup(card("A", category: "new")) == "backlog", "backlog group")
    expect(workPresentationGroup(card("A", category: "done")) == "other", "other group")
    expect(
      workPresentationGroup(card("A", category: "done", deployment: "Dev 배포")) == "other",
      "deployment alone does not change completed membership")
    let parent = card("P")
    let child = card("C", parent: "P")
    let nodes = workPresentationNodes([child, parent], mode: "mine", query: "")
    expect(nodes.map(\.id) == ["P"], "mine nests assigned child")
    expect(nodes[0].children.map(\.id) == ["C"], "child preserved inside parent")
    expect(Set(nodeIDs(nodes)) == Set(["P", "C"]), "nesting preserves exact membership")
    expect(
      workPresentationNodes([child, parent], mode: "mine", query: "키워드").map(\.id) == ["C", "P"],
      "search remains flat")
    expect(
      workPresentationNodes([child, parent], mode: "tickets", query: "").map(\.id) == ["C", "P"],
      "all tickets remains flat")
    expect(
      workPresentationNodes([child, parent], mode: "reviews", query: "").map(\.id) == ["C", "P"],
      "reviews remains flat")
    expect(
      workPresentationNodes([child, parent], mode: "mine", query: " \n ").count == 1,
      "whitespace query still nests")
    expect(
      workPresentationNodes(
        [card("C", parent: "P", account: "other"), parent], mode: "mine", query: ""
      ).count == 2, "cross-account child stays flat")
    expect(
      workPresentationNodes([card("C", parent: "P", account: ""), parent], mode: "mine", query: "")
        .count == 2, "missing account stays flat")
    expect(
      workPresentationNodes(
        [card("C", parent: "P", assigned: false), parent], mode: "mine", query: ""
      ).count == 2, "unassigned child stays flat")
    expect(
      workPresentationNodes([child, card("P", assigned: false)], mode: "mine", query: "").count
        == 2, "unassigned parent stays flat")
    expect(
      workPresentationNodes(
        [card("C", parent: "P", category: "new"), parent], mode: "mine", query: ""
      ).count == 2, "different groups stay flat")
    expect(
      workPresentationNodes(
        [card("C", parent: "P", category: "done"), card("P", category: "done")], mode: "mine",
        query: ""
      ).count == 2, "other group stays flat")
    expect(
      workPresentationNodes([card("C", parent: "missing")], mode: "mine", query: "").map(\.id) == [
        "C"
      ], "missing parent stays visible")
    expect(
      workPresentationNodes([card("A", parent: "A")], mode: "mine", query: "").map(\.id) == ["A"],
      "self parent stays visible")
    expect(
      workPresentationNodes(
        [card("A", parent: "B"), card("B", parent: "A"), card("C", parent: "A")], mode: "mine",
        query: ""
      ).count == 3, "cycles and descendants never hide cards")
    let ordered = workPresentationNodes([child, card("U"), parent], mode: "mine", query: "")
    expect(ordered.map(\.id) == ["P", "U"], "parent takes earliest descendant rank")
    let deep = workPresentationNodes(
      [card("G", parent: "C"), child, parent], mode: "mine", query: "")
    expect(
      deep.count == 1 && deep[0].children[0].children[0].id == "G",
      "multi-level hierarchy preserved")
    expect(nodeIDs(deep).count == 3, "deep hierarchy has no duplicates")
    let groupedCards = [card("B", category: "new"), child, parent]
    let displayedGroups = workPresentationGroups(groupedCards,
      nodes: workPresentationNodes(groupedCards, mode: "mine", query: ""))
    expect(displayedGroups.map(\.id) == ["in-progress", "backlog"],
      "work groups preserve the original category order independent of card order")
    expect(displayedGroups[0].count == 2 && displayedGroups[0].nodes.map(\.id) == ["P"],
      "group count includes nested children without rendering duplicate roots")
    expect(workPresentationGroups([], nodes: []).isEmpty,
      "empty groups do not create disclosure headers")
    func list(
      _ work: JSONValue = .null, mode: String = "mine", query: String = "",
      demo: Bool = false, online: Bool = true, error: String = "", refreshing: Bool = false
    ) -> WorkListPresentation {
      WorkListPresentation(work: work, mode: mode, query: query, isDemo: demo,
        online: online, error: error, refreshing: refreshing)
    }
    expect(list().isCountLoading && !list().hasWorkCache, "first work load shows a skeleton")
    expect(!list(demo: true).isCountLoading, "sample data never shows provider loading")
    expect(!list(online: false).isCountLoading, "offline does not wait for first sync")
    expect(!list(error: "합성 오류").isCountLoading, "request error takes precedence over skeleton")
    expect(!list(.object(["online": .bool(false)])).isCountLoading,
      "work-specific offline state suppresses loading")
    expect(!list(.object(["loaded": .bool(true)])).isCountLoading,
      "completed empty work response is not loading")
    let pendingWork = JSONValue.object(["accounts": .array([.object(["loading": .bool(true)])])])
    expect(list(pendingWork).isCountLoading && !list(pendingWork).hasWorkCache,
      "pending first account sync keeps loading counts")
    let syncedWork = JSONValue.object(["accounts": .array([
      .object(["lastSyncAt": .number(1), "loading": .bool(true)])])])
    expect(!list(syncedWork, refreshing: true).isCountLoading && list(syncedWork).hasWorkCache,
      "refresh preserves usable cached work without skeleton")
    let failedWork = JSONValue.object(["accounts": .array([
      .object(["lastSyncAt": .number(0), "error": .string("합성 계정 오류"), "loading": .bool(true)])])])
    expect(!list(failedWork).isCountLoading && !list(failedWork).hasWorkCache,
      "failed first account sync is not perpetual loading")
    expect(list(query: " ").emptyTitle == "일치하는 업무가 없어요",
      "nonempty search draft preserves filtered-empty wording")
    expect(list(mode: "reviews").emptyTitle == "대기 중인 리뷰 요청이 없어요"
      && list(mode: "tickets").emptyDescription == "Jira 업무와 알림의 티켓을 모아 보여드려요.",
      "work modes retain their empty labels")

    func mergeRequest(_ state: String, relationship: String = "work", draft: Bool = false,
      metadata: Bool = true, url: String = "https://example.test/mr/1") -> JSONValue {
      .object(["state": .string(state), "relationship": .string(relationship), "draft": .bool(draft),
        "metadataKnown": .bool(metadata), "url": .string(url)])
    }
    let opened = MergeRequestPresentation(raw: mergeRequest("opened", draft: true))
    expect(opened.isActiveWork && opened.status == "초안" && opened.relationship == "메인 작업 MR",
      "draft work MR remains active with its original labels")
    let closed = MergeRequestPresentation(raw: mergeRequest("closed"))
    expect(!closed.isActiveWork && closed.status == "닫힘" && closed.relationship == "작업 MR",
      "closed work MR moves to references and loses main-work label")
    let merged = MergeRequestPresentation(raw: mergeRequest("merged", relationship: "unlinked"))
    expect(merged.isActiveWork && merged.status == "병합됨" && merged.relationship.isEmpty,
      "merged unlinked MR preserves existing active presentation and empty relationship")
    let reference = MergeRequestPresentation(raw: mergeRequest("opened", relationship: "reference"))
    expect(!reference.isActiveWork && reference.relationship == "참고 MR", "reference relation remains secondary")
    expect(!MergeRequestPresentation(raw: mergeRequest("opened", metadata: false)).canOpen
      && !MergeRequestPresentation(raw: mergeRequest("opened", url: "")).canOpen,
      "missing metadata or destination disables MR open action")
    expect(MergeRequestPresentation(raw: .object([:])).status == "상태 미확인"
      && MergeRequestPresentation(raw: .object([:])).pipelineLabel == "빌드 상태 미확인",
      "unknown MR and pipeline data retain explicit unknown labels")
    expect(MergeRequestPresentation(raw: .object(["pipelineStatus": .string("success")])).pipelineLabel == "빌드 성공",
      "known pipeline labels remain unchanged")

    let assignedPresentation = WorkCardPresentation(card: WorkCard(raw: .object([
      "relationships": .array([.string("watcher"), .string("assignee")]),
      "mergeRequests": .array([mergeRequest("opened"), mergeRequest("closed"), mergeRequest("opened", relationship: "reference")]),
      "actions": .array([.object(["kind": .string("assigned")]), .object(["kind": .string("mentioned")])]),
    ])))
    expect(assignedPresentation.roleKinds == ["assignee"] && assignedPresentation.actions.count == 1,
      "direct role replaces watcher and redundant assigned action is hidden")
    expect(assignedPresentation.activeRequests.count == 1 && assignedPresentation.referenceRequests.count == 2
      && assignedPresentation.referenceTitle == "참고 및 닫힌 MR",
      "MR partition preserves every MR and closed-work reference wording")
    expect(WorkCardPresentation(card: WorkCard(raw: .object([
      "relationships": .array([.string("watcher")])]))).roleKinds == ["watcher"],
      "watcher is retained when there is no direct role")

    let children = JSONValue.object(["items": .array([
      .object(["url": .string(parent.url), "statusCategory": .string("done")]),
      .object(["url": .string("https://example.test/other"), "statusCategory": .string("new")]),
    ])])
    let remaining = WorkChildrenPresentation(children: children, nestedChildren: [WorkPresentationNode(card: parent, children: [])])
    expect(remaining.items.count == 1 && remaining.completedCount == 0 && remaining.showsProgress
      && remaining.title == "다른 하위 작업 1개, 0개 완료",
      "nested cards are excluded from secondary child count and progress")
    let allChildren = WorkChildrenPresentation(children: children, nestedChildren: [])
    expect(allChildren.completionFraction == 0.5 && allChildren.title == "하위 작업 2개, 1개 완료",
      "complete child result derives count and fraction from the same members")
    let partialChildren = WorkChildrenPresentation(children: .object(["truncated": .bool(true)]), nestedChildren: [])
    expect(partialChildren.isVisible && !partialChildren.showsProgress && partialChildren.completionFraction == 0,
      "partial child result remains visible without misleading complete progress")
    let unavailable = WorkChildrenPresentation(children: .object(["unavailable": .bool(true)]), nestedChildren: [])
    expect(unavailable.isVisible && unavailable.title == "하위 작업, 확인 필요" && !unavailable.showsProgress,
      "unavailable child result remains distinct from empty")
    expect(timelineDay("invalid").isEmpty && timelineTime("invalid").isEmpty,
      "invalid timeline timestamps do not invent a date")
    expect(timelineDay("2026-11-02T02:00:00.125Z") == timelineDay("2026-11-02T11:00:00.125+09:00")
      && timelineTime("2026-11-02T02:00:00.125Z") == timelineTime("2026-11-02T11:00:00.125+09:00"),
      "timeline formatting preserves fractional timestamp and timezone identity")
    expect(list(error: "연결 실패").emptyTitle == "업무를 확인하지 못했어요"
      && list(error: "연결 실패").emptyDescription == "위의 연결 안내를 확인해 주세요.",
      "work errors remain distinct from an empty successful result")
    let unavailableWork = list(.object(["online": .bool(false), "accounts": .array([
      .object(["provider": .string("gitlab"), "error": .string("접속 실패"), "nextRetryAt": .number(1)]),
      .object(["commentsUnavailable": .bool(true)]), .object(["commentsUnavailable": .bool(true)]),
    ])]))
    expect(unavailableWork.errors == ["GitLab 업무, 접속 실패 잠시 후 자동으로 다시 확인해요."]
      && unavailableWork.warnings.count == 2 && unavailableWork.emptyTitle == "업무를 확인하지 못했어요",
      "offline cached-work warning, retry guidance and deduplicated comment warning retain original meaning")
    expect(list(error: "실패").hidesUncachedCounts
      && !list(.object(["accounts": .array([.object(["lastSyncAt": .number(1)])])]), error: "실패").hidesUncachedCounts,
      "failed initial work does not imply zero counts while existing cached counts remain")
    let event = JSONValue.object(["kind": .string("mr-created"), "timestamp": .string("2026-10-20T09:00:00Z")])
    let fallbackCard = WorkCard(raw: .object(["key": .null, "timeline": .object(["items": .array([event])])]))
    func activity(_ context: JSONValue = .null, error: String? = nil, loading: Bool = false) -> WorkActivityPresentation {
      WorkActivityPresentation(card: fallbackCard, context: context, error: error, isLoading: loading)
    }
    expect(activity().events == [event], "standalone MR source milestones remain available without detail request")
    expect(activity(loading: true).events.isEmpty && activity(loading: true).isInitialLoading,
      "first detail loading replaces fallback history")
    let cachedHistory = JSONValue.object(["timeline": .object(["items": .array([event])])])
    expect(activity(cachedHistory, loading: true).events == [event]
      && !activity(cachedHistory, loading: true).isInitialLoading,
      "refresh retains cached history without initial loading skeleton")
    expect(activity(cachedHistory, error: "실패").errorText == "실패 이전 활동을 표시합니다."
      && activity(cachedHistory, error: "실패").refreshLabel == "다시 확인",
      "failed refresh retains history with retry and stale guidance")
    let incompleteHistory = JSONValue.object(["partial": .bool(true), "changes": .object(["unavailable": .bool(true)]),
      "timeline": .object(["items": .array([]), "truncated": .bool(true), "undated": .number(2)])])
    expect(activity(incompleteHistory).warnings == ["상태 변경 이력을 가져오지 못했어요.", "최근 활동 일부를 표시하고 있어요.", "시각이 없는 활동은 제외했어요."],
      "specific timeline limitations remain distinguishable instead of one generic warning")
    expect(activity(.object(["partial": .bool(true)])).warnings == ["일부 서비스의 활동을 확인하지 못했어요."],
      "generic partial warning is used only without a specific source warning")
    print("Swift work presentation tests passed: \(checked)")
  }
}
