import AppKit
import SwiftUI

private func workGroupColor(_ id: String) -> Color {
  switch id {
  case "follow-up": return AppTheme.warningLabel
  case "in-progress": return Color(red: 0.141, green: 0.373, blue: 0.729)
  case "dev-deployed": return Color(red: 0.133, green: 0.427, blue: 0.384)
  case "awaiting-next-step": return Color(red: 0.439, green: 0.325, blue: 0.647)
  default: return AppTheme.muted
  }
}

struct WorkView: View {
  @ObservedObject var store: AppStore
  let scrollPosition: NativeScrollPosition
  var body: some View {
    let groups = workPresentationGroups(store.work.cards, nodes: store.work.nodes)
    NativeScrollView(position: scrollPosition) {
      LazyVStack(alignment: .leading, spacing: 0) {
        AppSegmentedControl(
          options: [("mine", "내 업무"), ("reviews", "리뷰 요청"), ("tickets", "전체 티켓")],
          counts: [
            "mine": store.work.presentation.hidesUncachedCounts ? "—" : store.work.boardCounts["mine"].string,
            "reviews": store.work.presentation.hidesUncachedCounts ? "—" : store.work.boardCounts["reviews"].string,
            "tickets": store.work.presentation.hidesUncachedCounts ? "—" : store.work.boardCounts["total"].string,
          ],
          countsLoading: store.work.presentation.isCountLoading,
          selection: Binding(
            get: { store.work.mode },
            set: { mode in
              store.work.selectMode(mode)
            })
        )
        .accessibilityElement(children: .contain).accessibilityLabel("업무 보기")
        ForEach(store.work.presentation.errors, id: \.self) { message in
          NoticeView(text: message, isError: true)
        }
        ForEach(store.work.presentation.warnings, id: \.self) { message in
          NoticeView(text: message)
        }
        if store.work.isBoardLoading || store.work.presentation.isCountLoading && !store.work.presentation.hasWorkCache {
          LoadingSkeletonView(kind: .work)
        } else if store.work.cards.isEmpty {
          VStack(spacing: 5) {
            Text(store.work.presentation.emptyTitle).font(.system(size: 11, weight: .semibold)).foregroundColor(
              AppTheme.text)
            Text(store.work.presentation.emptyDescription).font(.system(size: 10)).foregroundColor(AppTheme.muted)
          }.multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(.vertical, 32)
        } else if store.work.mode == "mine" {
          ForEach(Array(groups.enumerated()), id: \.element.id) { index, group in
            WorkGroupView(store: store, scrollPosition: scrollPosition, group: group, isFirst: index == 0)
          }
        } else {
          ForEach(store.work.cards) { card in
            WorkCardView(store: store, scrollPosition: scrollPosition, card: card).padding(.top, 9)
          }
        }
      }.padding(12)
    }.background(AppTheme.canvas)
  }
}

private struct WorkGroupView: View {
  @ObservedObject var store: AppStore
  let scrollPosition: NativeScrollPosition
  let group: WorkGroupPresentation
  private var color: Color { workGroupColor(group.id) }
  let isFirst: Bool
  private var isExpanded: Bool { store.work.expandedGroupIDs.contains(group.id) }
  var body: some View {
    VStack(spacing: 0) {
      Button {
        store.work.toggleGroup(group.id)
      } label: {
        HStack(spacing: 7) {
          AppIcon(name: "chevron", size: 12)
            .rotationEffect(.degrees(isExpanded ? 90 : 0)).accessibilityHidden(true)
          Text(group.title).font(.system(size: 12, weight: .semibold))
          Spacer()
          Text("\(group.count)").font(.system(size: 10, weight: .semibold))
            .frame(minWidth: 22).frame(height: 20).background(color.opacity(0.07))
            .cornerRadius(4)
        }.foregroundColor(color).padding(.horizontal, 11).padding(.vertical, 9)
          .background(color.opacity(0.08)).cornerRadius(6)
          .overlay(RoundedRectangle(cornerRadius: 6).stroke(color.opacity(0.22), lineWidth: 1))
          .contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityLabel(group.title)
        .accessibilityValue("\(group.count)개, \(isExpanded ? "펼쳐짐" : "접힘")")
        .accessibilityHint(isExpanded ? "이 분류의 티켓 접기" : "이 분류의 티켓 펼치기")
        .accessibilityIdentifier("work-group-" + group.id)
      if isExpanded {
        ForEach(group.nodes) { node in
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
  @FocusState private var focusedActivityControl: String?
  private var expanded: Bool { store.work.isActivityExpanded(card.id) }
  private var referencesExpanded: Bool { store.work.isReferencesExpanded(card.id) }
  private var childrenExpanded: Bool { store.work.isChildrenExpanded(card.id) }
  private var context: JSONValue { store.work.context(for: card) }
  private var contextError: String? { store.work.contextError(for: card) }
  private var isContextLoading: Bool { store.work.isLoadingContext(card) }
  private var presentation: WorkCardPresentation { WorkCardPresentation(card: card) }
  private var activityPresentation: WorkActivityPresentation {
    WorkActivityPresentation(card: card, context: context, error: contextError, isLoading: isContextLoading)
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      ticketIdentity
      if !card.raw["issue"].isNull {
        HStack(alignment: .top, spacing: 8) {
          HStack(spacing: 4) {
            ForEach(presentation.roleKinds, id: \.self) { role in WorkRoleBadge(kind: role) }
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
        store.work.openLink(card.url, background: NSEvent.modifierFlags.contains(.command))
      } label: {
        Text(card.title).font(.system(size: 12, weight: .semibold)).lineSpacing(3)
          .multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
      }.buttonStyle(.plain).foregroundColor(AppTheme.text).disabled(card.url.isEmpty)
        .padding(.top, 7).padding(.bottom, 3)
      if !card.raw["issue"].isNull {
        if presentation.roleKinds.isEmpty {
          Text(card.raw["issue"]["referenceKnown"] == .bool(false) ? "내 역할 일부 미확인" : "알림으로 연결됨")
            .font(.system(size: 9)).foregroundColor(AppTheme.muted).padding(.vertical, 3)
        }
        Text(
          "담당자 \(card.raw["issue"]["assignee"].string)\(card.raw["issue"]["priority"].string.isEmpty ? "" : ", 우선순위 " + card.raw["issue"]["priority"].string)"
        )
        .font(.system(size: 9)).foregroundColor(AppTheme.muted).padding(.vertical, 3)
      }
      childTickets
      let actions = presentation.actions
      if !actions.isEmpty {
        HStack(spacing: 4) {
          ForEach(Array(actions.enumerated()), id: \.offset) { _, action in
            Text(action["label"].string).font(.system(size: 9)).foregroundColor(AppTheme.brand)
              .padding(.horizontal, 5).padding(.vertical, 4).background(AppTheme.brandSoft)
              .cornerRadius(3)
          }
        }.padding(.vertical, 8)
      }
      if !presentation.activeRequests.isEmpty {
        VStack(spacing: 0) {
          ForEach(Array(presentation.activeRequests.enumerated()), id: \.offset) { index, mr in
            MergeRequestRow(store: store, mr: mr, hasTopBorder: index > 0, isPrimary: true)
          }
        }.padding(.horizontal, 10).background(AppTheme.brandTint).cornerRadius(5)
          .overlay(RoundedRectangle(cornerRadius: 5).stroke(AppTheme.line, lineWidth: 1)).padding(
            .top, 10)
      }
      if !card.raw["followUp"].isNull { followUp }
      if !presentation.referenceRequests.isEmpty {
        VStack(spacing: 0) {
          workDivider
          Button {
            store.work.toggleReferences(card.id)
          } label: {
            HStack {
              Text(
                presentation.referenceTitle)
              Text("\(presentation.referenceRequests.count)")
              Spacer()
              AppIcon(name: "chevron", size: 13).rotationEffect(
                .degrees(referencesExpanded ? 90 : 0))
            }.font(.system(size: 10)).foregroundColor(AppTheme.muted).padding(.vertical, 9)
              .contentShape(Rectangle())
          }.buttonStyle(.plain).accessibilityValue(referencesExpanded ? "펼쳐짐" : "접힘")
          if referencesExpanded {
            ForEach(Array(presentation.referenceRequests.enumerated()), id: \.offset) { _, mr in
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
              store.work.openLink(link["url"].string, background: NSEvent.modifierFlags.contains(.command))
            }.buttonStyle(.plain).font(.system(size: 9)).foregroundColor(AppTheme.brand)
              .padding(.horizontal, 7).padding(.vertical, 5).background(AppTheme.surface)
              .cornerRadius(4)
          }
        }.padding(.top, 8)
      }
      activity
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
          presentation.parentLabel
        ) {
          store.work.openLink(parent["url"].string, background: NSEvent.modifierFlags.contains(.command))
        }.buttonStyle(.plain).font(.system(size: 10)).lineLimit(1).foregroundColor(AppTheme.muted)
        AppIcon(name: "chevron", size: 11).foregroundColor(AppTheme.muted)
      }
      Button(card.key.isEmpty ? "연결 티켓 없는 MR" : card.key) {
        store.work.openLink(card.url, background: NSEvent.modifierFlags.contains(.command))
      }.buttonStyle(.plain).font(.system(size: 10, weight: .semibold)).foregroundColor(
        AppTheme.muted
      )
      .disabled(card.url.isEmpty)
      Spacer(minLength: 0)
    }.frame(minHeight: 23)
  }
  @ViewBuilder private var childTickets: some View {
    let children = card.raw["issue"]["children"]
    let presentation = WorkChildrenPresentation(children: children, nestedChildren: nestedChildren)
    let items = presentation.items
    if presentation.isVisible {
      VStack(alignment: .leading, spacing: 0) {
        Button {
          store.work.toggleChildren(card.id)
        } label: {
          HStack(spacing: 7) {
            AppIcon(name: "work", size: 14).foregroundColor(AppTheme.muted)
            Text(
              presentation.title
            )
            .font(.system(size: 11, weight: .medium))
            Spacer()
            AppIcon(name: "chevron", size: 14).rotationEffect(.degrees(childrenExpanded ? 90 : 0))
          }.foregroundColor(AppTheme.text).contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityValue(childrenExpanded ? "펼쳐짐" : "접힘")
        if presentation.showsProgress {
          GeometryReader { geometry in
            Capsule().fill(AppTheme.line).overlay(alignment: .leading) {
              Capsule().fill(AppTheme.brand).frame(
                width: geometry.size.width
                  * CGFloat(presentation.completionFraction))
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
                  store.work.openLink(child["url"].string, background: NSEvent.modifierFlags.contains(.command))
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
          store.work.openLink(card.raw["followUp"]["url"].string, background: NSEvent.modifierFlags.contains(.command))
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
          if !card.key.isEmpty {
            Button {
              Task { await store.work.loadContext(card, refresh: true) }
            } label: {
              RefreshIcon(isRefreshing: isContextLoading, size: 14).frame(width: 24, height: 24)
                .overlay(RoundedRectangle(cornerRadius: 4).stroke(AppTheme.line, lineWidth: 1))
            }.buttonStyle(.plain).disabled(isContextLoading)
              .accessibilityLabel(activityPresentation.refreshLabel)
              .accessibilityValue(isContextLoading ? "새로고침 중" : "")
          }
        }
        disclosureButton("heading")
      }.foregroundColor(AppTheme.muted).frame(minHeight: 30)
      if expanded {
        VStack(alignment: .leading, spacing: 0) {
          ForEach(activityPresentation.warnings, id: \.self) { warning in
            NoticeView(text: warning)
          }
          if context["stale"].bool { NoticeView(text: "이전에 가져온 내용을 표시합니다.") }
          if !activityPresentation.errorText.isEmpty {
            NoticeView(text: activityPresentation.errorText, isError: true)
          }
          if activityPresentation.isInitialLoading {
            ProgressView("활동을 가져오고 있어요").controlSize(.small).font(.system(size: 10)).padding(
              .vertical, 8)
          }
          let events = activityPresentation.events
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
          if !activityPresentation.isInitialLoading && events.isEmpty {
            Text("확인할 활동이 없어요.").font(.system(size: 9)).foregroundColor(AppTheme.muted).padding(
              .vertical, 4)
          }
          HStack {
            Spacer()
            disclosureButton("footer")
          }.padding(.top, 8)
        }.padding(.top, 8)
      }
    }.nativeDisclosureReveal(
      position: scrollPosition, expanded: expanded,
      loading: isContextLoading
    )
    .padding(.top, 9).onAppear {
      if expanded { store.work.setContextExpanded(card, expanded: true) }
    }.onDisappear { store.work.stopObservingContext(card.id) }
  }
  private func disclosureButton(_ position: String) -> some View {
    Button {
      store.work.toggleActivity(card)
    } label: {
      HStack(spacing: 5) {
        Text(expanded ? "접기" : "펼치기").font(.system(size: 10, weight: .medium))
        AppIcon(name: "chevron", size: 13).rotationEffect(.degrees(expanded ? 270 : 90))
      }.foregroundColor(AppTheme.muted).frame(minHeight: 30).contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityLabel(expanded ? "활동 접기" : "활동 펼치기")
      .accessibilityValue(expanded ? "펼쳐짐" : "접힘")
      .focused($focusedActivityControl, equals: position)
      .onHover { hovering in if hovering { store.work.prefetchContext(card) } }
      .onChange(of: focusedActivityControl) { focused in
        if focused == position { store.work.prefetchContext(card) }
      }
  }
}

private var workDivider: some View { Rectangle().fill(AppTheme.line).frame(height: 1) }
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
  private var presentation: MergeRequestPresentation { MergeRequestPresentation(raw: mr) }
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if hasTopBorder { workDivider }
      HStack(spacing: 6) {
        requestLink(
          "\(mr["project"].string.isEmpty ? "GitLab" : mr["project"].string) !\(mr["iid"].string)",
          title: false
        )
        .padding(.horizontal, 7).padding(.vertical, 5).background(AppTheme.surface).cornerRadius(4)
        WorkStatusBadge(text: presentation.status, category: "")
        Spacer(minLength: 0)
        if !presentation.relationship.isEmpty {
          Text(presentation.relationship).font(.system(size: 9, weight: isPrimary ? .semibold : .regular))
            .foregroundColor(isPrimary ? AppTheme.canvas : AppTheme.muted)
            .padding(.horizontal, isPrimary ? 6 : 0).padding(.vertical, isPrimary ? 3 : 0)
            .background(isPrimary ? AppTheme.brand : .clear).cornerRadius(3)
        }
      }.padding(.top, 7)
      requestLink(mr["title"].string, title: true).padding(.vertical, 3)
      if mr["metadataKnown"] != .bool(false) {
        HStack(spacing: 6) {
          Text(
            presentation.pipelineLabel
          )
          .font(.system(size: 9)).foregroundColor(AppTheme.muted)
          if !mr["pipelineUrl"].string.isEmpty {
            Button("파이프라인") {
              store.work.openLink(mr["pipelineUrl"].string, background: NSEvent.modifierFlags.contains(.command))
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
      store.work.openLink(mr["url"].string, background: NSEvent.modifierFlags.contains(.command))
    } label: {
      Text(label).font(
        .system(size: title ? 10 : 9, weight: title && isPrimary ? .semibold : .regular)
      )
      .multilineTextAlignment(.leading).frame(
        maxWidth: title ? .infinity : nil, alignment: .leading)
    }.buttonStyle(.plain).foregroundColor(AppTheme.brand)
      .disabled(!presentation.canOpen)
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
            store.work.openLink(event["url"].string, background: NSEvent.modifierFlags.contains(.command))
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
