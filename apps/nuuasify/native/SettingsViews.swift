import SwiftUI

struct SettingsView: View {
  @ObservedObject var store: AppStore
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        Text("창과 알림").font(.headline)
        setting("keepWindowOnBlur", "다른 창을 눌러도 유지", "끄면 다른 곳을 클릭할 때 인박스를 숨깁니다.")
        setting("markAsReadOnOpen", "열 때 읽음으로 표시", "알림 링크를 열면 원래 서비스에도 반영합니다.")
        setting("showUnreadCount", "메뉴바에 읽지 않은 개수 표시", "끄면 숫자 대신 빨간 점으로 새 알림을 표시합니다.")
        setting(
          "hideOwnActivity", "내 활동 숨기기", "내가 작성하거나 수정한 알림을 목록과 새 알림에서 숨깁니다.", defaultValue: true)
        setting("desktopNotifications", "새 알림을 macOS에 표시", "첫 조회 이후 새로 들어온 알림을 알려줍니다.")
        HStack {
          Button("테스트 알림 보내기") {
            Task {
              if await store.perform("test-notification") != nil {
                store.message = "테스트 알림을 요청했어요. macOS 알림 설정과 배너를 확인하세요."
              }
            }
          }
          Button("macOS 알림 설정") { Task { _ = await store.perform("notification-settings") } }
        }
        Toggle(
          "로그인 시 자동 실행",
          isOn: Binding(
            get: { store.openAtLogin },
            set: { value in
              Task {
                if await store.perform("login", .bool(value)) != nil { store.openAtLogin = value }
              }
            })
        ).disabled(store.busy.contains("login"))
        Text(
          "알림은 30초마다, 계정 정보는 1시간마다 갱신합니다. 창을 열면 알림과 업무를 다시 확인합니다. 서버 요청 제한이나 오류가 있으면 잠시 기다린 뒤 재시도합니다."
        ).font(.caption).foregroundColor(.secondary)
        Divider()
        CommentRulesEditor(store: store)
        Divider()
        Text("터미널 명령").font(.headline)
        Text("CLI로 업무를 조회하거나 스크립트에서 사용할 수 있습니다. 에이전트와 별도 Node 설치는 필요하지 않습니다.").font(.callout)
          .foregroundColor(.secondary)
        Button(store.busy.contains("install-cli") ? "설치 중…" : "CLI 설치") {
          Task {
            if let result = await store.perform("install-cli") {
              store.cliPath = result["path"].string.isEmpty ? result.string : result["path"].string
              store.message = "CLI를 설치했어요. 새 터미널에서 nuuasify doctor로 확인하세요."
            }
          }
        }.disabled(store.busy.contains("install-cli"))
        if !store.cliPath.isEmpty {
          Text("설치됨: \(store.cliPath)").font(.caption).textSelection(.enabled)
        }
      }.padding(18)
    }
  }
  private func setting(_ key: String, _ title: String, _ note: String, defaultValue: Bool = false)
    -> some View
  {
    VStack(alignment: .leading, spacing: 4) {
      Toggle(
        title,
        isOn: Binding(
          get: { store.settings[key].isNull ? defaultValue : store.settings[key].bool },
          set: { value in
            Task {
              if key == "desktopNotifications" && value {
                guard await store.perform("notification-enable") != nil else { return }
              }
              await store.updateSetting(key, value)
            }
          })
      ).disabled(store.busy.contains("setting-" + key))
      Text(note).font(.caption).foregroundColor(.secondary)
    }
  }
}
struct CommentRulesEditor: View {
  @ObservedObject var store: AppStore
  @State<Confirmation?> private var confirmation = nil
  enum Confirmation: String, Identifiable {
    case reset, discard
    var id: String { rawValue }
  }
  private var savedRules: [JSONValue] { store.settings["notificationRules"].array }
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("자동 댓글 표시").font(.headline)
      Text("GitLab이 Jira에 남긴 긴 자동 댓글을 읽기 쉽게 줄이고, 특정 사람이 만든 MR/커밋 알림을 숨길 수 있어요.").font(.callout)
        .foregroundColor(.secondary)
      Text(
        "저장된 규칙 \(savedRules.count)개 중 \(savedRules.filter { $0["enabled"] != .bool(false) }.count)개 사용 중"
      ).font(.caption).foregroundColor(.secondary)
      Button(store.rulesEditing ? "편집기 접기" : "규칙 편집") {
        if !store.rulesEditing {
          if !store.rulesInitialized {
            store.ruleDrafts = savedRules.map(CommentRuleDraft.init)
            store.rulesInitialized = true
          }
          store.rulesEditing = true
        } else {
          store.rulesEditing = false
        }
      }
      if store.rulesEditing {
        Text("위에서부터 처음 맞는 규칙 하나만 적용합니다. 편집 후 미리보기를 확인하고 ‘규칙 저장’을 눌러야 알림에 적용됩니다.").font(.caption)
          .foregroundColor(.secondary)
        ForEach($store.ruleDrafts) { $draft in
          CommentRuleForm(
            draft: $draft, moveUp: { move(draft.id, -1) }, moveDown: { move(draft.id, 1) },
            remove: { store.ruleDrafts.removeAll { $0.id == draft.id } },
            canMoveUp: store.ruleDrafts.first?.id != draft.id,
            canMoveDown: store.ruleDrafts.last?.id != draft.id)
        }
        if store.ruleDrafts.isEmpty {
          Text("규칙이 없어서 모든 댓글을 원문으로 표시해요.").foregroundColor(.secondary)
        }
        HStack {
          Button("규칙 추가") {
            store.ruleDrafts.append(
              CommentRuleDraft(
                .object([
                  "id": .string("rule-" + UUID().uuidString.lowercased()), "name": .string("새 규칙"),
                  "enabled": .bool(true), "pattern": .string(""),
                  "titleTemplate": .string("${actor}님이 이 티켓을 언급했습니다"),
                ])))
          }.disabled(store.ruleDrafts.count >= 20)
          Button("규칙 저장") {
            Task { if await store.saveRules(store.ruleDrafts) { store.rulesStatus = "규칙을 저장했어요." } }
          }.keyboardShortcut("s", modifiers: .command)
          Button("변경 취소") { confirmation = .discard }
        }
        Text("결과를 확인할 예시 댓글").font(.headline)
        Text("저장하지 않은 편집 내용으로 확인하며 실제 알림이나 읽음 상태는 바꾸지 않습니다.").font(.caption).foregroundColor(
          .secondary)
        TextEditor(text: $store.ruleSample).font(.system(.body, design: .monospaced)).frame(
          minHeight: 100
        ).border(Color.secondary.opacity(0.25)).accessibilityLabel("미리보기 예시 댓글")
        Button("미리보기") {
          Task {
            if let result = await store.previewRules(store.ruleDrafts, text: store.ruleSample) {
              store.rulePreview = result["result"]
              store.rulesPreviewed = true
              store.rulesStatus = "미리보기를 확인했어요."
            }
          }
        }
        if store.rulesPreviewed {
          VStack(alignment: .leading, spacing: 6) {
            Text("마지막 미리보기 결과").font(.headline)
            if let result = store.rulePreview, !result.isNull {
              Text(result["hidden"].bool ? "알림에서 숨깁니다" : "알림에 표시합니다").font(.headline)
              if result["hidden"].bool {
                Text("본문의 이름: \(result["matchedActor"].string)")
                Text(
                  result["hiddenReason"].string == "blocklist"
                    ? "숨길 이름 목록에 있어요." : "표시할 이름 목록에 없어요.")
              }
              Text(result["title"].string).font(.headline)
              Text(result["description"].string)
            } else {
              Text("맞는 규칙이 없어서 원래 알림을 표시해요. 예시가 댓글 본문 전체인지 확인해 주세요.")
            }
          }.padding(12).frame(maxWidth: .infinity, alignment: .leading).background(
            Color.accentColor.opacity(0.07)
          ).cornerRadius(8).textSelection(.enabled)
        }
        if !store.rulesStatus.isEmpty {
          Text(store.rulesStatus).font(.caption).foregroundColor(.secondary)
        }
        DisclosureGroup("이름을 넣었는데 알림이 남아 있나요?") {
          Text(
            "댓글을 올린 연동 계정 이름 대신 본문의 ‘작성자 mentioned this issue…’에 적힌 작성자를 입력하세요. 이름 전체와 대소문자가 같아야 합니다. ‘내 활동 숨기기’는 계정 ID로 먼저 적용됩니다. 아직 본문을 읽지 못한 예전 알림은 동기화하면서 순차 적용됩니다. 규칙에 맞지 않는 일반 댓글은 그대로 표시합니다."
          ).font(.caption).foregroundColor(.secondary)
        }
        Button("기본 규칙 불러오기") { confirmation = .reset }
      }
    }.disabled(store.busy.contains("rules"))
      .alert(item: $confirmation) { action in
        Alert(
          title: Text(action == .reset ? "편집 초안을 기본 규칙으로 바꿀까요?" : "편집한 내용을 취소할까요?"),
          message: Text("저장 전까지 실제 설정은 유지됩니다."),
          primaryButton: .destructive(Text(action == .reset ? "기본 규칙 불러오기" : "변경 취소")) {
            if action == .reset {
              Task {
                if let defaults = await store.defaultRules() {
                  store.ruleDrafts = defaults
                  store.rulesPreviewed = false
                  store.rulesStatus = "기본 규칙을 불러왔어요. 적용하려면 저장하세요."
                }
              }
            } else {
              store.ruleDrafts = savedRules.map(CommentRuleDraft.init)
              store.rulesPreviewed = false
              store.rulesStatus = "편집 내용을 취소했어요."
            }
          }, secondaryButton: .cancel(Text("돌아가기")))
      }
  }
  private func move(_ id: UUID, _ direction: Int) {
    guard let index = store.ruleDrafts.firstIndex(where: { $0.id == id }),
      store.ruleDrafts.indices.contains(index + direction)
    else { return }
    store.ruleDrafts.swapAt(index, index + direction)
  }
}
struct CommentRuleForm: View {
  @Binding var draft: CommentRuleDraft
  let moveUp: () -> Void
  let moveDown: () -> Void
  let remove: () -> Void
  let canMoveUp: Bool
  let canMoveDown: Bool
  @State<Bool> private var expanded = false
  var body: some View {
    DisclosureGroup(isExpanded: $expanded) {
      VStack(alignment: .leading, spacing: 10) {
        Toggle("이 규칙 사용", isOn: $draft.enabled)
        TextField("규칙 이름", text: $draft.name).accessibilityLabel("규칙 이름")
        Picker("어떤 이름의 알림을 볼까요?", selection: $draft.actorMode) {
          Text("모두 표시").tag("all")
          Text("이 이름은 숨기기").tag("blocklist")
          Text("이 이름만 표시").tag("allowlist")
        }
        Text("커밋/MR을 만든 사람의 이름").font(.caption.bold())
        TextEditor(text: $draft.actorNames).frame(minHeight: 58).border(
          Color.secondary.opacity(0.25)
        ).accessibilityLabel("커밋 또는 MR 작성자 이름, 한 줄에 하나")
        Text(
          "댓글 본문에 적힌 이름을 한 줄에 하나씩 정확히 입력하세요. 연동 계정 이름과 다를 수 있어요. 최대 50개, 이름마다 80자입니다. ‘이 이름만 표시’의 빈 목록은 일치하는 알림을 모두 숨깁니다."
        ).font(.caption).foregroundColor(.secondary)
        DisclosureGroup("알림에 표시할 문구 수정") {
          VStack(alignment: .leading, spacing: 8) {
            Text("알림 제목").font(.caption.bold())
            TextEditor(text: $draft.titleTemplate).frame(minHeight: 50).border(
              Color.secondary.opacity(0.25)
            ).accessibilityLabel("알림 제목 템플릿")
            Text("알림 설명").font(.caption.bold())
            TextEditor(text: $draft.descriptionTemplate).frame(minHeight: 70).border(
              Color.secondary.opacity(0.25)
            ).accessibilityLabel("알림 설명 템플릿")
            Text(
              "${actor}: 본문의 이름 / ${title}: MR 또는 커밋 제목 / ${project}: 프로젝트 / ${branch}: 브랜치. 브랜치가 없으면 빈 값입니다."
            ).font(.caption).foregroundColor(.secondary)
          }.padding(.top, 8)
        }
        DisclosureGroup("고급: 댓글 인식 패턴 수정") {
          VStack(alignment: .leading, spacing: 8) {
            Text(
              "(?<actor>...)로 추출한 이름을 ${actor}로 표시합니다. 이름 필터에는 actor 그룹이 필요해요. JavaScript 코드는 실행하지 않습니다."
            ).font(.caption).foregroundColor(.secondary)
            Text("댓글을 찾는 정규식").font(.caption.bold())
            TextEditor(text: $draft.pattern).font(.system(.body, design: .monospaced)).frame(
              minHeight: 90
            ).border(Color.secondary.opacity(0.25)).accessibilityLabel("댓글 인식 정규식")
            TextField("정규식 옵션 (i, m, s)", text: $draft.flags).accessibilityLabel("정규식 옵션")
            Text("i: 대소문자 무시 / m: 줄마다 시작과 끝 / s: 여러 줄 본문").font(.caption).foregroundColor(
              .secondary)
            TextField("규칙 식별자", text: $draft.ruleID).accessibilityLabel("규칙 식별자")
          }.padding(.top, 8)
        }
        HStack {
          Button("위로", action: moveUp).disabled(!canMoveUp).accessibilityLabel(
            "\(draft.name) 규칙 위로")
          Button("아래로", action: moveDown).disabled(!canMoveDown).accessibilityLabel(
            "\(draft.name) 규칙 아래로")
          Spacer()
          Button("규칙 삭제", action: remove).accessibilityLabel("\(draft.name) 규칙 삭제")
        }
      }.padding(.top, 10).textFieldStyle(.roundedBorder)
    } label: {
      VStack(alignment: .leading) {
        Text(draft.name.isEmpty ? "이름 없는 규칙" : draft.name).font(.headline)
        Text("\(draft.enabled ? "사용 중" : "사용 안 함") / \(filterLabel)").font(.caption)
          .foregroundColor(.secondary)
      }
    }.padding(12).background(Color(NSColor.controlBackgroundColor)).cornerRadius(8)
  }
  private var filterLabel: String {
    draft.actorMode == "all"
      ? "이름 필터 없음" : draft.actorMode == "blocklist" ? "지정한 이름 숨김" : "지정한 이름만 표시"
  }
}
