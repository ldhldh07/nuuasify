import AppKit
import SwiftUI

// The Rust board owns membership and ordering. These projections only describe
// the original desktop grouping, labels, and disclosure presentation.
private struct WorkStatusGroup: Identifiable {
  let id: String
  let title: String
  let color: Color
}
private let workStatusGroups = [
  WorkStatusGroup(id: "follow-up", title: "배포 및 검증 확인", color: AppTheme.warningLabel),
  WorkStatusGroup(
    id: "in-progress", title: "진행 중", color: Color(red: 0.141, green: 0.373, blue: 0.729)),
  WorkStatusGroup(
    id: "dev-deployed", title: "진행 중 (Dev 배포)", color: Color(red: 0.133, green: 0.427, blue: 0.384)),
  WorkStatusGroup(id: "backlog", title: "할 일 / 백로그", color: AppTheme.muted),
  WorkStatusGroup(id: "other", title: "기타 확인", color: AppTheme.muted),
  WorkStatusGroup(
    id: "awaiting-next-step", title: "후속 절차 대기", color: Color(red: 0.439, green: 0.325, blue: 0.647)
  ),
]

struct WorkView: View {
  @ObservedObject var store: AppStore
  let scrollPosition: NativeScrollPosition
  var body: some View {
    let nodes = workPresentationNodes(store.cards, mode: store.workMode, query: store.query)
    NativeScrollView(position: scrollPosition) {
      LazyVStack(alignment: .leading, spacing: 0) {
        AppSegmentedControl(
          options: [("mine", "내 업무"), ("reviews", "리뷰 요청"), ("tickets", "전체 티켓")],
          counts: [
            "mine": store.displayedBoard["mine"].string,
            "reviews": store.displayedBoard["reviews"].string,
            "tickets": store.displayedBoard["total"].string,
          ],
          countsLoading: isCountLoading,
          selection: Binding(
            get: { store.workMode },
            set: { mode in
              guard mode != store.workMode else { return }
              store.workMode = mode
              Task { await store.loadBoard() }
            })
        )
        .accessibilityElement(children: .contain).accessibilityLabel("업무 보기")
        ForEach(Array(store.displayedWork["accounts"].array.enumerated()), id: \.offset) {
          _, account in
          if !account["error"].string.isEmpty {
            NoticeView(
              text: "\(account["name"].string) 업무: \(account["error"].string)", isError: true)
          }
          if account["commentsUnavailable"].bool {
            NoticeView(text: "일부 Jira 댓글을 읽을 권한이 없어 MR 연결을 모두 확인하지 못했어요.")
          }
        }
        if isCountLoading && !hasWorkCache {
          LoadingSkeletonView(kind: .work)
        } else if store.cards.isEmpty {
          VStack(spacing: 5) {
            Text(emptyTitle).font(.system(size: 11, weight: .semibold)).foregroundColor(
              AppTheme.text)
            Text(emptyDescription).font(.system(size: 10)).foregroundColor(AppTheme.muted)
          }.multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(.vertical, 32)
        } else if store.workMode == "mine" {
          ForEach(workStatusGroups) { group in
            let count = store.cards.filter { workPresentationGroup($0) == group.id }.count
            let groupNodes = nodes.filter { workPresentationGroup($0.card) == group.id }
            if !groupNodes.isEmpty {
              WorkGroupView(
                store: store, scrollPosition: scrollPosition, group: group, nodes: groupNodes,
                count: count,
                isFirst: group.id
                  == workStatusGroups.first { candidate in
                    store.cards.contains { workPresentationGroup($0) == candidate.id }
                  }?.id)
            }
          }
        } else {
          ForEach(store.cards) { card in
            WorkCardView(store: store, scrollPosition: scrollPosition, card: card).padding(.top, 9)
          }
        }
      }.padding(12)
    }.background(AppTheme.canvas)
  }
  private var hasWorkCache: Bool {
    store.displayedWork["accounts"].array.contains {
      let syncedAt = $0["lastSyncAt"].string
      return !syncedAt.isEmpty && syncedAt != "0"
    }
  }
  private var isCountLoading: Bool {
    guard !store.isDemo, store.error.isEmpty, store.online,
      store.displayedWork["online"] != .bool(false)
    else { return false }
    let accounts = store.displayedWork["accounts"].array
    let initialLoad = !store.displayedWork["loaded"].bool && accounts.isEmpty
    let refreshing = store.busy.contains("work") || accounts.contains { $0["loading"].bool }
    let awaitingFirstSync =
      accounts.isEmpty
      || accounts.contains {
        ($0["lastSyncAt"].string.isEmpty || $0["lastSyncAt"].string == "0")
          && $0["error"].string.isEmpty
      }
    return initialLoad || refreshing && awaitingFirstSync
  }
  private var emptyTitle: String {
    if !store.query.isEmpty { return "일치하는 업무가 없어요" }
    return ["mine": "표시할 내 업무가 없어요", "reviews": "대기 중인 리뷰 요청이 없어요"][store.workMode]
      ?? "표시할 티켓이 없어요"
  }
  private var emptyDescription: String {
    let descriptions = ["mine": "내 담당 업무와 미읽은 멘션이 여기에 모여요.", "reviews": "나에게 검토가 요청된 MR이 여기에 모여요."]
    return descriptions[store.workMode] ?? "Jira 업무와 알림의 티켓을 모아 보여드려요."
  }
}

private struct WorkGroupView: View {
  @ObservedObject var store: AppStore
  let scrollPosition: NativeScrollPosition
  let group: WorkStatusGroup
  let nodes: [WorkPresentationNode]
  let count: Int
  let isFirst: Bool
  private var isExpanded: Bool { !store.collapsedWorkGroupIDs.contains(group.id) }
  var body: some View {
    VStack(spacing: 0) {
      Button {
        store.toggleWorkGroup(group.id)
      } label: {
        HStack(spacing: 7) {
          AppIcon(name: "chevron", size: 12)
            .rotationEffect(.degrees(isExpanded ? 90 : 0)).accessibilityHidden(true)
          Text(group.title).font(.system(size: 12, weight: .semibold))
          Spacer()
          Text("\(count)").font(.system(size: 10, weight: .semibold))
            .frame(minWidth: 22).frame(height: 20).background(group.color.opacity(0.07))
            .cornerRadius(4)
        }.foregroundColor(group.color).padding(.horizontal, 11).padding(.vertical, 9)
          .background(group.color.opacity(0.08)).cornerRadius(6)
          .overlay(RoundedRectangle(cornerRadius: 6).stroke(group.color.opacity(0.22), lineWidth: 1))
          .contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityLabel(group.title)
        .accessibilityValue("\(count)개, \(isExpanded ? "펼쳐짐" : "접힘")")
        .accessibilityHint(isExpanded ? "이 분류의 티켓 접기" : "이 분류의 티켓 펼치기")
        .accessibilityIdentifier("work-group-" + group.id)
      if isExpanded {
        ForEach(nodes) { node in
          WorkCardView(
            store: store, scrollPosition: scrollPosition, card: node.card,
            nestedChildren: node.children
          ).padding(.top, 9)
        }
      }
    }.padding(.top, isFirst ? 14 : 16)
      .overlay(alignment: .top) {
        if !isFirst { Rectangle().fill(AppTheme.lineStrong).frame(height: 1) }
      }
      .padding(.top, isFirst ? 0 : 26)
      .accessibilityElement(children: .contain).accessibilityLabel(group.title)
  }
}

struct WorkCardView: View {
  @ObservedObject var store: AppStore
  let scrollPosition: NativeScrollPosition
  let card: WorkCard
  var nestedChildren: [WorkPresentationNode] = []
  @State private var expanded = false
  @State private var referencesExpanded = false
  @State private var childrenExpanded = false
  private var context: JSONValue { store.isDemo ? .null : store.contexts[card.id] ?? .null }
  private var contextError: String? { store.isDemo ? nil : store.contextErrors[card.id] }
  private var isContextLoading: Bool { !store.isDemo && store.busy.contains("context-" + card.id) }
  private var roleKinds: [String] {
    let roles = card.raw["relationships"].array.map(\.string)
    let direct = roles.filter { $0 != "watcher" }
    return direct.isEmpty ? roles : direct
  }
  private var activeRequests: [JSONValue] { card.mergeRequests.filter(isActiveWorkRequest) }
  private var referenceRequests: [JSONValue] {
    card.mergeRequests.filter { !isActiveWorkRequest($0) }
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      ticketIdentity
      if !card.raw["issue"].isNull {
        HStack(alignment: .top, spacing: 8) {
          HStack(spacing: 4) {
            ForEach(roleKinds, id: \.self) { role in WorkRoleBadge(kind: role) }
          }.frame(maxWidth: .infinity, alignment: .leading)
          HStack(spacing: 4) {
            if !card.status.isEmpty {
              WorkStatusBadge(
                text: card.status, category: card.statusCategory,
                awaiting: workPresentationGroup(card) == "awaiting-next-step")
            }
            if !card.raw["issue"]["deploymentStatus"].string.isEmpty {
              Text(card.raw["issue"]["deploymentStatus"].string)
                .font(.system(size: 10, weight: .semibold)).foregroundColor(AppTheme.brand)
                .padding(.horizontal, 7).padding(.vertical, 4)
                .background(AppTheme.brandSoft).cornerRadius(4)
                .overlay(
                  RoundedRectangle(cornerRadius: 4).stroke(
                    AppTheme.brand.opacity(0.25), lineWidth: 1))
            }
          }.frame(maxWidth: .infinity, alignment: .trailing)
        }.padding(.top, 6)
      }
      Button {
        openWorkURL(card.url, store: store)
      } label: {
        Text(card.title).font(.system(size: 12, weight: .semibold)).lineSpacing(3)
          .multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
      }.buttonStyle(.plain).foregroundColor(AppTheme.text).disabled(card.url.isEmpty)
        .padding(.top, 7).padding(.bottom, 3)
      if !card.raw["issue"].isNull {
        if roleKinds.isEmpty {
          Text(card.raw["issue"]["referenceKnown"] == .bool(false) ? "내 역할 일부 미확인" : "알림으로 연결됨")
            .font(.system(size: 9)).foregroundColor(AppTheme.muted).padding(.vertical, 3)
        }
        Text(
          "담당자 \(card.raw["issue"]["assignee"].string)\(card.raw["issue"]["priority"].string.isEmpty ? "" : ", 우선순위 " + card.raw["issue"]["priority"].string)"
        )
        .font(.system(size: 9)).foregroundColor(AppTheme.muted).padding(.vertical, 3)
      }
      childTickets
      let actions = card.raw["actions"].array.filter {
        $0["kind"].string != "assigned" || !roleKinds.contains("assignee")
      }
      if !actions.isEmpty {
        HStack(spacing: 4) {
          ForEach(Array(actions.enumerated()), id: \.offset) { _, action in
            Text(action["label"].string).font(.system(size: 9)).foregroundColor(AppTheme.brand)
              .padding(.horizontal, 5).padding(.vertical, 4).background(AppTheme.brandSoft)
              .cornerRadius(3)
          }
        }.padding(.vertical, 8)
      }
      if !activeRequests.isEmpty {
        VStack(spacing: 0) {
          ForEach(Array(activeRequests.enumerated()), id: \.offset) { index, mr in
            MergeRequestRow(store: store, mr: mr, hasTopBorder: index > 0, isPrimary: true)
          }
        }.padding(.horizontal, 10).background(AppTheme.brandTint).cornerRadius(5)
          .overlay(RoundedRectangle(cornerRadius: 5).stroke(AppTheme.line, lineWidth: 1)).padding(
            .top, 10)
      }
      if !card.raw["followUp"].isNull { followUp }
      if !referenceRequests.isEmpty {
        VStack(spacing: 0) {
          workDivider
          Button {
            referencesExpanded.toggle()
          } label: {
            HStack {
              Text(
                referenceRequests.contains {
                  $0["state"].string == "closed"
                    && ["work", "unlinked"].contains($0["relationship"].string)
                } ? "참고 및 닫힌 MR" : "참고 MR")
              Text("\(referenceRequests.count)")
              Spacer()
              AppIcon(name: "chevron", size: 13).rotationEffect(
                .degrees(referencesExpanded ? 90 : 0))
            }.font(.system(size: 10)).foregroundColor(AppTheme.muted).padding(.vertical, 9)
              .contentShape(Rectangle())
          }.buttonStyle(.plain).accessibilityValue(referencesExpanded ? "펼쳐짐" : "접힘")
          if referencesExpanded {
            ForEach(Array(referenceRequests.enumerated()), id: \.offset) { _, mr in
              MergeRequestRow(store: store, mr: mr)
            }
          }
        }.nativeDisclosureReveal(position: scrollPosition, expanded: referencesExpanded).padding(
          .top, 8)
      }
      if !card.raw["issue"]["links"].array.isEmpty {
        HStack(spacing: 5) {
          ForEach(Array(card.raw["issue"]["links"].array.enumerated()), id: \.offset) { _, link in
            Button(link["kind"].string == "design" ? "디자인" : "문서") {
              openWorkURL(link["url"].string, store: store)
            }.buttonStyle(.plain).font(.system(size: 9)).foregroundColor(AppTheme.brand)
              .padding(.horizontal, 7).padding(.vertical, 5).background(AppTheme.surface)
              .cornerRadius(4)
          }
        }.padding(.top, 8)
      }
      if !card.key.isEmpty { activity }
      if !nestedChildren.isEmpty {
        VStack(alignment: .leading, spacing: 0) {
          HStack(spacing: 6) {
            Text("내 하위 업무").font(.system(size: 11, weight: .semibold))
            Text("\(nestedChildren.count)개").font(.system(size: 11)).foregroundColor(AppTheme.muted)
          }.padding(.bottom, 10)
          ForEach(nestedChildren) { child in
            AnyView(
              WorkCardView(
                store: store, scrollPosition: scrollPosition, card: child.card,
                nestedChildren: child.children)
            )
            .padding(.top, 10)
          }
        }.padding(12).background(AppTheme.brandTint).cornerRadius(6).padding(.top, 14)
      }
    }.padding(11).frame(maxWidth: .infinity, alignment: .leading).background(AppTheme.canvas)
      .cornerRadius(7).overlay(
        RoundedRectangle(cornerRadius: 7).stroke(AppTheme.line, lineWidth: 1))
  }
  private var ticketIdentity: some View {
    HStack(spacing: 4) {
      if !card.raw["issue"]["parent"]["url"].string.isEmpty {
        let parent = card.raw["issue"]["parent"]
        Button(
          parent["key"].string
            + (parent["title"].string == parent["key"].string ? "" : ", " + parent["title"].string)
        ) {
          openWorkURL(parent["url"].string, store: store)
        }.buttonStyle(.plain).font(.system(size: 10)).lineLimit(1).foregroundColor(AppTheme.muted)
        AppIcon(name: "chevron", size: 11).foregroundColor(AppTheme.muted)
      }
      Button(card.key.isEmpty ? "연결 티켓 없는 MR" : card.key) {
        openWorkURL(card.url, store: store)
      }.buttonStyle(.plain).font(.system(size: 10, weight: .semibold)).foregroundColor(
        AppTheme.muted
      )
      .disabled(card.url.isEmpty)
      Spacer(minLength: 0)
    }.frame(minHeight: 23)
  }
  @ViewBuilder private var childTickets: some View {
    let children = card.raw["issue"]["children"]
    let nestedURLs = Set(nestedChildren.map { $0.card.url })
    let items = children["items"].array.filter { !nestedURLs.contains($0["url"].string) }
    if !items.isEmpty || children["unavailable"].bool
      || children["truncated"].bool
    {
      VStack(alignment: .leading, spacing: 0) {
        Button {
          childrenExpanded.toggle()
        } label: {
          HStack(spacing: 7) {
            AppIcon(name: "work", size: 14).foregroundColor(AppTheme.muted)
            Text(
              children["unavailable"].bool
                ? "하위 작업, 확인 필요"
                : "\(nestedChildren.isEmpty ? "하위 작업" : "다른 하위 작업") \(items.count)\(children["truncated"].bool ? "+" : "")개, \(items.filter { $0["statusCategory"].string == "done" }.count)개 완료"
            )
            .font(.system(size: 11, weight: .medium))
            Spacer()
            AppIcon(name: "chevron", size: 14).rotationEffect(.degrees(childrenExpanded ? 90 : 0))
          }.foregroundColor(AppTheme.text).contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityValue(childrenExpanded ? "펼쳐짐" : "접힘")
        if !children["unavailable"].bool && !children["truncated"].bool
          && !items.isEmpty
        {
          GeometryReader { geometry in
            Capsule().fill(AppTheme.line).overlay(alignment: .leading) {
              Capsule().fill(AppTheme.brand).frame(
                width: geometry.size.width
                  * CGFloat(
                    items.filter { $0["statusCategory"].string == "done" }.count)
                  / CGFloat(items.count))
            }
          }.frame(height: 4).padding(.top, 9)
            .accessibilityLabel("하위 작업 완료 진행도")
        }
        if childrenExpanded {
          if children["unavailable"].bool {
            Text("하위 티켓을 확인하지 못했어요. 새로고침하거나 부모 티켓에서 확인해 주세요.").font(.system(size: 9))
              .foregroundColor(AppTheme.muted).padding(.top, 8)
          }
          if children["truncated"].bool {
            Text("조회된 하위 티켓 기준이에요. 전체 목록은 부모 티켓에서 확인해 주세요.").font(.system(size: 9)).foregroundColor(
              AppTheme.muted
            ).padding(.top, 8)
          }
          ForEach(Array(items.enumerated()), id: \.offset) { index, child in
            VStack(alignment: .leading, spacing: 4) {
              if index > 0 { workDivider }
              HStack(alignment: .firstTextBaseline, spacing: 8) {
                Button(child["key"].string + ", " + child["title"].string) {
                  openWorkURL(child["url"].string, store: store)
                }
                .buttonStyle(.plain).font(.system(size: 11)).multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                WorkStatusBadge(
                  text: child["status"].string, category: child["statusCategory"].string)
              }
              Text("담당자 " + child["assignee"].string).font(.system(size: 9)).foregroundColor(
                AppTheme.muted)
            }.padding(.vertical, 9)
          }
        }
      }.nativeDisclosureReveal(position: scrollPosition, expanded: childrenExpanded)
        .padding(.vertical, 10).padding(.horizontal, 12).background(AppTheme.brandTint)
        .cornerRadius(
          6
        ).padding(.vertical, 12)
    }
  }
  private var followUp: some View {
    HStack(alignment: .top, spacing: 8) {
      AppIcon(name: "info", size: 16)
      VStack(alignment: .leading, spacing: 4) {
        Text("메인 작업 MR이 병합됐어요.").font(.system(size: 10, weight: .semibold))
        Text("배포 및 검증 진행 상황을 확인해 주세요.").font(.system(size: 10)).foregroundColor(AppTheme.muted)
        Button {
          openWorkURL(card.raw["followUp"]["url"].string, store: store)
        } label: {
          Text("Jira 열기 ↗").underline()
        }.buttonStyle(.plain).font(.system(size: 10, weight: .semibold))
      }
      Spacer(minLength: 0)
    }.foregroundColor(AppTheme.warningLabel).padding(.vertical, 11).padding(.horizontal, 12)
      .background(AppTheme.warningSoft).cornerRadius(5).padding(.vertical, 10)
  }
  private var activity: some View {
    VStack(alignment: .leading, spacing: 0) {
      workDivider
      HStack(spacing: 10) {
        Text("활동").font(.system(size: 10, weight: .semibold))
        Spacer()
        if expanded {
          Text("최신순").font(.system(size: 9))
          Button {
            Task { await store.loadContext(card, refresh: true) }
          } label: {
            AppIcon(name: "refresh", size: 14).frame(width: 24, height: 24)
              .overlay(RoundedRectangle(cornerRadius: 4).stroke(AppTheme.line, lineWidth: 1))
          }.buttonStyle(.plain).disabled(isContextLoading)
            .accessibilityLabel("활동 새로고침")
        }
        disclosureButton
      }.foregroundColor(AppTheme.muted).frame(minHeight: 30)
      if expanded {
        VStack(alignment: .leading, spacing: 0) {
          if context["partial"].bool {
            NoticeView(text: "일부 서비스의 활동을 확인하지 못했거나 최근 활동 일부를 표시하고 있어요.")
          }
          if context["stale"].bool { NoticeView(text: "이전에 가져온 내용을 표시합니다.") }
          if let failure = contextError { NoticeView(text: failure, isError: true) }
          if !context["error"].string.isEmpty {
            NoticeView(text: context["error"].string, isError: true)
          }
          if isContextLoading {
            ProgressView("활동을 가져오고 있어요").controlSize(.small).font(.system(size: 10)).padding(
              .vertical, 8)
          }
          let events = context["timeline"]["items"].array
          ForEach(Array(events.enumerated()), id: \.offset) { index, event in
            if index == 0
              || timelineDay(event["timestamp"].string)
                != timelineDay(events[index - 1]["timestamp"].string)
            {
              Text(timelineDay(event["timestamp"].string)).font(.system(size: 9, weight: .semibold))
                .foregroundColor(AppTheme.muted).padding(.top, index == 0 ? 2 : 12).padding(
                  .bottom, 10)
            }
            ActivityRow(store: store, event: event)
          }
          if (store.isDemo || !context.isNull) && events.isEmpty {
            Text("확인할 활동이 없어요.").font(.system(size: 9)).foregroundColor(AppTheme.muted).padding(
              .vertical, 4)
          }
          HStack {
            Spacer()
            disclosureButton
          }.padding(.top, 8)
        }.padding(.top, 8)
      }
    }.nativeDisclosureReveal(
      position: scrollPosition, expanded: expanded,
      loading: isContextLoading
    )
    .padding(.top, 9).onChange(of: expanded) { open in
      if open {
        store.expandedContextIDs.insert(card.id)
        Task { await store.loadContext(card) }
      } else {
        store.expandedContextIDs.remove(card.id)
      }
    }.onDisappear { store.expandedContextIDs.remove(card.id) }
  }
  private var disclosureButton: some View {
    Button {
      expanded.toggle()
    } label: {
      HStack(spacing: 5) {
        Text(expanded ? "접기" : "펼치기").font(.system(size: 10, weight: .medium))
        AppIcon(name: "chevron", size: 13).rotationEffect(.degrees(expanded ? 270 : 90))
      }.foregroundColor(AppTheme.muted).frame(minHeight: 30).contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityLabel(expanded ? "활동 접기" : "활동 펼치기")
      .accessibilityValue(expanded ? "펼쳐짐" : "접힘")
  }
}

@MainActor private func openWorkURL(_ url: String, store: AppStore) {
  guard !store.isDemo else {
    store.message = "샘플 링크예요. 실제 서비스에 연결되어 있지 않습니다."
    return
  }
  store.openURL(url, NSEvent.modifierFlags.contains(.command))
}

private var workDivider: some View { Rectangle().fill(AppTheme.line).frame(height: 1) }
private func isActiveWorkRequest(_ mr: JSONValue) -> Bool {
  ["work", "unlinked"].contains(mr["relationship"].string) && mr["state"].string != "closed"
}
private struct WorkRoleBadge: View {
  let kind: String
  var body: some View {
    Text(
      ["assignee": "담당자", "reporter": "보고자", "reference": "참조자", "watcher": "지켜보는 중"][kind] ?? kind
    )
    .font(.system(size: kind == "watcher" ? 10 : 11, weight: kind == "watcher" ? .regular : .bold))
    .foregroundColor(kind == "assignee" ? AppTheme.canvas : AppTheme.brand)
    .padding(.horizontal, 7).frame(minHeight: kind == "watcher" ? 21 : 23)
    .background(
      kind == "assignee"
        ? AppTheme.brand : kind == "reference" ? AppTheme.brandSoft : AppTheme.canvas
    )
    .cornerRadius(5).overlay(
      RoundedRectangle(cornerRadius: 5).stroke(
        kind == "assignee" || kind == "reporter" ? AppTheme.brand : AppTheme.line, lineWidth: 1))
  }
}
private struct WorkStatusBadge: View {
  let text: String
  let category: String
  var awaiting = false
  var body: some View {
    Text(text).font(.system(size: 9)).foregroundColor(
      awaiting ? Color(red: 0.439, green: 0.325, blue: 0.647) : AppTheme.brand
    )
    .padding(.horizontal, 5).padding(.vertical, 4)
    .background(
      awaiting
        ? Color(red: 0.439, green: 0.325, blue: 0.647).opacity(0.12)
        : category == "done" ? Color(red: 0.925, green: 0.98, blue: 0.925) : AppTheme.surface
    ).cornerRadius(4)
  }
}

struct MergeRequestRow: View {
  @ObservedObject var store: AppStore
  let mr: JSONValue
  var hasTopBorder = true
  var isPrimary = false
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if hasTopBorder { workDivider }
      HStack(spacing: 6) {
        requestLink(
          "\(mr["project"].string.isEmpty ? "GitLab" : mr["project"].string) !\(mr["iid"].string)",
          title: false
        )
        .padding(.horizontal, 7).padding(.vertical, 5).background(AppTheme.surface).cornerRadius(4)
        WorkStatusBadge(text: status, category: "")
        Spacer(minLength: 0)
        if !relationship.isEmpty {
          Text(relationship).font(.system(size: 9, weight: isPrimary ? .semibold : .regular))
            .foregroundColor(isPrimary ? AppTheme.canvas : AppTheme.muted)
            .padding(.horizontal, isPrimary ? 6 : 0).padding(.vertical, isPrimary ? 3 : 0)
            .background(isPrimary ? AppTheme.brand : .clear).cornerRadius(3)
        }
      }.padding(.top, 7)
      requestLink(mr["title"].string, title: true).padding(.vertical, 3)
      if mr["metadataKnown"] != .bool(false) {
        HStack(spacing: 6) {
          Text(
            [
              "success": "빌드 성공", "failed": "빌드 실패", "running": "빌드 중", "pending": "빌드 대기",
              "canceled": "빌드 취소", "skipped": "빌드 생략", "manual": "수동 작업 대기",
            ][mr["pipelineStatus"].string] ?? "빌드 상태 미확인"
          )
          .font(.system(size: 9)).foregroundColor(AppTheme.muted)
          if !mr["pipelineUrl"].string.isEmpty {
            Button("파이프라인") {
              openWorkURL(mr["pipelineUrl"].string, store: store)
            }
            .buttonStyle(.plain).font(.system(size: 9)).padding(.horizontal, 7).padding(
              .vertical, 5
            )
            .background(AppTheme.surface).cornerRadius(4)
          }
        }
      }
    }.padding(.bottom, 7)
  }
  private func requestLink(_ label: String, title: Bool) -> some View {
    Button {
      openWorkURL(mr["url"].string, store: store)
    } label: {
      Text(label).font(
        .system(size: title ? 10 : 9, weight: title && isPrimary ? .semibold : .regular)
      )
      .multilineTextAlignment(.leading).frame(
        maxWidth: title ? .infinity : nil, alignment: .leading)
    }.buttonStyle(.plain).foregroundColor(AppTheme.brand)
      .disabled(mr["metadataKnown"] == .bool(false) || mr["url"].string.isEmpty)
  }
  private var status: String {
    if mr["state"].string == "merged" { return "병합됨" }
    if mr["state"].string == "closed" { return "닫힘" }
    if mr["state"].string == "opened" { return mr["draft"].bool ? "초안" : "열림" }
    return "상태 미확인"
  }
  private var relationship: String {
    if mr["relationship"].string == "work" {
      return mr["state"].string == "closed" ? "작업 MR" : "메인 작업 MR"
    }
    if mr["relationship"].string == "unlinked" { return "" }
    return mr["relationship"].string.isEmpty ? "" : "참고 MR"
  }
}

struct ActivityRow: View {
  @ObservedObject var store: AppStore
  let event: JSONValue
  var body: some View {
    HStack(alignment: .top, spacing: 11) {
      Circle().stroke(AppTheme.muted, lineWidth: 1).background(
        event["kind"].string == "mr-merged" ? AppTheme.brand : AppTheme.canvas
      )
      .clipShape(Circle()).frame(width: 7, height: 7).padding(.top, 4)
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 5) {
          Text(event["product"].string == "gitlab" ? "GitLab" : "Jira").font(.system(size: 8))
            .padding(.horizontal, 4).background(AppTheme.brandSoft).cornerRadius(3)
          Text(event["label"].string).font(.system(size: 9, weight: .semibold)).foregroundColor(
            AppTheme.text)
          Spacer(minLength: 0)
          Text(timelineTime(event["timestamp"].string)).font(.system(size: 9)).monospacedDigit()
        }.foregroundColor(AppTheme.muted)
        if !event["url"].string.isEmpty {
          Button(event["title"].string) {
            openWorkURL(event["url"].string, store: store)
          }
          .buttonStyle(.plain).font(.system(size: 10)).multilineTextAlignment(.leading)
        } else {
          Text(event["title"].string).font(.system(size: 10)).textSelection(.enabled)
        }
        if !event["actorName"].string.isEmpty {
          Text(event["actorName"].string).font(.system(size: 9)).foregroundColor(AppTheme.muted)
        }
      }
    }.padding(.bottom, 15)
  }
}
private func timelineDay(_ timestamp: String) -> String {
  let iso = ISO8601DateFormatter()
  iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  let date = iso.date(from: timestamp) ?? ISO8601DateFormatter().date(from: timestamp)
  guard let date = date else { return "" }
  let formatter = DateFormatter()
  formatter.locale = Locale(identifier: "ko_KR")
  formatter.dateFormat = "yyyy년 M월 d일"
  return formatter.string(from: date)
}
private func timelineTime(_ timestamp: String) -> String {
  let iso = ISO8601DateFormatter()
  iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  let date = iso.date(from: timestamp) ?? ISO8601DateFormatter().date(from: timestamp)
  guard let date = date else { return "" }
  let formatter = DateFormatter()
  formatter.dateFormat = "HH:mm"
  return formatter.string(from: date)
}
