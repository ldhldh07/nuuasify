import AppKit
import SwiftUI

struct WorkView: View {
  @ObservedObject var store: AppStore
  var body: some View {
    VStack(spacing: 0) {
      Picker("업무 범위", selection: $store.workMode) {
        Text("내 업무 \(store.board["mine"].string)").tag("mine")
        Text("리뷰 요청 \(store.board["reviews"].string)").tag("reviews")
        Text("전체 티켓 \(store.board["total"].string)").tag("tickets")
      }.pickerStyle(.segmented).padding(12).onChange(of: store.workMode) { _ in
        Task { await store.loadBoard() }
      }
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 12) {
          ForEach(Array(store.work["accounts"].array.enumerated()), id: \.offset) { _, account in
            if !account["error"].string.isEmpty {
              NoticeView(
                text: "\(account["name"].string) 업무: \(account["error"].string)", isError: true)
            }
            if account["commentsUnavailable"].bool {
              NoticeView(text: "일부 Jira 댓글을 읽을 권한이 없어 MR 연결을 모두 확인하지 못했어요.")
            }
          }
          if store.busy.contains("work") && store.board.isNull {
            ProgressView("업무를 불러오는 중…").frame(maxWidth: .infinity).padding(30)
          } else if store.cards.isEmpty {
            EmptyStateView(
              title: store.query.isEmpty ? "표시할 업무가 없어요" : "일치하는 업무가 없어요",
              description: store.workMode == "reviews"
                ? "나에게 검토가 요청된 MR이 여기에 모여요." : "내 담당 업무와 읽지 않은 멘션을 모아 보여드려요.")
          }
          ForEach(store.cards) { card in WorkCardView(store: store, card: card) }
        }.padding(12)
      }
    }
  }
}
struct WorkCardView: View {
  @ObservedObject var store: AppStore
  let card: WorkCard
  @State<Bool> private var expanded = false
  @State<Bool> private var referencesExpanded = false
  @State<Bool> private var childrenExpanded = false
  private var context: JSONValue { store.contexts[card.id] ?? .null }
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .top) {
        VStack(alignment: .leading, spacing: 6) {
          if !card.key.isEmpty {
            Button(card.key) { store.openURL(card.url, NSEvent.modifierFlags.contains(.command)) }
              .buttonStyle(.link).font(.caption.bold())
          }
          Text(card.title).font(.headline).fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
          HStack {
            if !card.status.isEmpty {
              Label(
                card.status,
                systemImage: card.statusCategory == "done"
                  ? "checkmark.circle.fill"
                  : card.statusCategory == "indeterminate" ? "clock.fill" : "circle"
              ).font(.caption).foregroundColor(card.statusCategory == "done" ? .green : .secondary)
            }
            Text(card.roles.joined(separator: ", ")).font(.caption).foregroundColor(.secondary)
          }.fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
      }
      if !card.raw["issue"]["assignee"].string.isEmpty {
        Text("담당자: \(card.raw["issue"]["assignee"].string)").font(.caption).foregroundColor(
          .secondary)
      }
      if !card.raw["issue"]["priority"].string.isEmpty {
        Text("우선순위: \(card.raw["issue"]["priority"].string)").font(.caption).foregroundColor(
          .secondary)
      }
      if !card.raw["issue"]["deploymentStatus"].string.isEmpty {
        Text("배포: \(card.raw["issue"]["deploymentStatus"].string)").font(.caption)
      }
      ForEach(Array(card.raw["actions"].array.enumerated()), id: \.offset) { _, action in
        Label(action["label"].string, systemImage: "flag").font(.caption).foregroundColor(.orange)
      }
      if !card.raw["followUp"].isNull {
        Button(card.raw["followUp"]["label"].string) {
          store.openURL(
            card.raw["followUp"]["url"].string, NSEvent.modifierFlags.contains(.command))
        }.buttonStyle(.link)
      }
      if !card.raw["issue"]["parent"].isNull {
        let parent = card.raw["issue"]["parent"]
        Button("상위 작업: \(parent["key"].string) \(parent["title"].string)") {
          store.openURL(parent["url"].string, NSEvent.modifierFlags.contains(.command))
        }.buttonStyle(.link)
      }
      ForEach(Array(card.mergeRequests.enumerated()), id: \.offset) { _, mr in
        MergeRequestRow(store: store, mr: mr)
      }
      if !card.raw["issue"]["links"].array.isEmpty {
        DisclosureGroup("참고 링크", isExpanded: $referencesExpanded) {
          ForEach(Array(card.raw["issue"]["links"].array.enumerated()), id: \.offset) { _, link in
            Button(link["kind"].string.isEmpty ? link["url"].string : link["kind"].string) {
              store.openURL(link["url"].string, NSEvent.modifierFlags.contains(.command))
            }.buttonStyle(.link)
          }
        }
      }
      if !card.raw["issue"]["children"].isNull {
        DisclosureGroup("하위 작업", isExpanded: $childrenExpanded) {
          ForEach(Array(card.raw["issue"]["children"]["items"].array.enumerated()), id: \.offset) {
            _, child in
            Button {
              store.openURL(child["url"].string, NSEvent.modifierFlags.contains(.command))
            } label: {
              VStack(alignment: .leading) {
                Text("\(child["key"].string) \(child["title"].string)")
                Text("\(child["status"].string)  \(child["assignee"].string)").font(.caption)
                  .foregroundColor(.secondary)
              }
            }.buttonStyle(.link)
          }
          if card.raw["issue"]["children"]["truncated"].bool {
            Text("일부 하위 작업을 표시합니다.").font(.caption).foregroundColor(.secondary)
          }
          if card.raw["issue"]["children"]["unavailable"].bool {
            Text("하위 작업을 확인하지 못했어요.").font(.caption).foregroundColor(.secondary)
          }
        }
      }
      if !card.key.isEmpty {
        DisclosureGroup("상세와 최근 활동", isExpanded: $expanded) {
          VStack(alignment: .leading, spacing: 10) {
            if !context["description"]["text"].string.isEmpty {
              Text(context["description"]["text"].string).font(.callout).textSelection(.enabled)
            }
            if context["partial"].bool {
              NoticeView(text: "일부 서비스의 활동을 확인하지 못했거나 최근 활동 일부를 표시하고 있어요.")
            }
            if context["stale"].bool { NoticeView(text: "이전에 가져온 내용을 표시합니다.") }
            if let failure = store.contextErrors[card.id] {
              NoticeView(text: failure, isError: true)
            }
            if !context["error"].string.isEmpty {
              NoticeView(text: context["error"].string, isError: true)
            }
            if store.busy.contains("context-" + card.id) {
              ProgressView("활동 확인 중…").controlSize(.small)
            }
            ForEach(Array(context["timeline"]["items"].array.enumerated()), id: \.offset) {
              _, event in ActivityRow(store: store, event: event)
            }
            if !context.isNull && context["timeline"]["items"].array.isEmpty {
              Text("표시할 최근 활동이 없어요.").foregroundColor(.secondary).font(.callout)
            }
            DisclosureGroup("댓글 원문") {
              ForEach(Array(context["comments"]["items"].array.enumerated()), id: \.offset) {
                _, comment in
                VStack(alignment: .leading, spacing: 4) {
                  Text(comment["authorName"].string).font(.caption.bold())
                  Text(formattedDate(comment["createdAt"].string)).font(.caption2).foregroundColor(
                    .secondary)
                  Text(comment["text"].string).font(.callout).textSelection(.enabled)
                  if !comment["url"].string.isEmpty {
                    Button("댓글 열기") {
                      store.openURL(comment["url"].string, NSEvent.modifierFlags.contains(.command))
                    }.buttonStyle(.link)
                  }
                }.padding(.vertical, 6)
              }
              if context["comments"]["unavailable"].bool {
                Text("댓글을 가져오지 못했어요.").foregroundColor(.secondary)
              }
              if context["comments"]["truncated"].bool {
                Text("일부 댓글만 표시합니다.").foregroundColor(.secondary)
              }
            }
            Button("활동 새로고침") { Task { await store.loadContext(card, refresh: true) } }.disabled(
              store.busy.contains("context-" + card.id))
          }.padding(.top, 8)
        }.onChange(of: expanded) { open in
          if open {
            store.expandedContextIDs.insert(card.id)
            Task { await store.loadContext(card) }
          } else {
            store.expandedContextIDs.remove(card.id)
          }
        }.onDisappear { store.expandedContextIDs.remove(card.id) }
      }
    }.padding(14).frame(maxWidth: .infinity, alignment: .leading).background(
      Color(NSColor.controlBackgroundColor)
    ).cornerRadius(10)
  }
}
struct MergeRequestRow: View {
  @ObservedObject var store: AppStore
  let mr: JSONValue
  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Button {
        store.openURL(mr["url"].string, NSEvent.modifierFlags.contains(.command))
      } label: {
        Text("\(mr["draft"].bool ? "Draft: " : "")\(mr["title"].string)").multilineTextAlignment(
          .leading)
      }.buttonStyle(.link)
      Text(
        [mr["project"].string, mr["state"].string, relationship].filter { !$0.isEmpty }.joined(
          separator: " / ")
      ).font(.caption).foregroundColor(.secondary)
      if !mr["pipelineStatus"].string.isEmpty {
        Button("파이프라인: \(mr["pipelineStatus"].string)") {
          store.openURL(mr["pipelineUrl"].string, NSEvent.modifierFlags.contains(.command))
        }.buttonStyle(.link).font(.caption).disabled(mr["pipelineUrl"].string.isEmpty)
      }
      if mr["metadataKnown"] == .bool(false) {
        Text("MR 상태를 아직 확인하지 못했어요.").font(.caption).foregroundColor(.secondary)
      }
    }.padding(9).frame(maxWidth: .infinity, alignment: .leading).background(
      Color.accentColor.opacity(0.06)
    ).cornerRadius(6)
  }
  private var relationship: String {
    [
      "work": "이 업무의 MR", "comment-mention": "댓글에서 언급", "description-link": "설명에 연결",
      "body-mention": "본문에서 언급", "reference": "참고 MR",
    ][mr["relationship"].string] ?? ""
  }
}
struct ActivityRow: View {
  @ObservedObject var store: AppStore
  let event: JSONValue
  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack {
        Text(event["label"].string).font(.caption.bold())
        Spacer()
        Text(formattedDate(event["timestamp"].string)).font(.caption2).foregroundColor(.secondary)
      }
      if !event["actorName"].string.isEmpty {
        Text(event["actorName"].string).font(.caption).foregroundColor(.secondary)
      }
      if !event["url"].string.isEmpty {
        Button(event["title"].string) {
          store.openURL(event["url"].string, NSEvent.modifierFlags.contains(.command))
        }.buttonStyle(.link)
      } else {
        Text(event["title"].string).font(.callout).textSelection(.enabled)
      }
    }.padding(.vertical, 6)
  }
}
