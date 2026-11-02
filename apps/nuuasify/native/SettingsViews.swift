import SwiftUI

struct SettingsView: View {
  @ObservedObject var store: AppStore
  @ObservedObject var scrollPosition: NativeScrollPosition
  var body: some View {
    ScrollViewReader { reader in
      NativeScrollView(position: scrollPosition) {
      VStack(alignment: .leading, spacing: 0) {
        Text("창과 알림").font(.system(size: 11, weight: .semibold)).padding(.bottom, 9)
        setting("keepWindowOnBlur", "다른 창을 눌러도 유지", "끄면 다른 곳을 클릭할 때 인박스를 숨깁니다.")
        setting("markAsReadOnOpen", "열 때 읽음으로 표시", "알림 링크를 열면 원래 서비스에도 반영합니다.")
        setting("showUnreadCount", "메뉴바에 읽지 않은 개수 표시", "끄면 숫자 대신 빨간 점으로 새 알림을 표시합니다.")
        setting(
          "hideOwnActivity", "내 활동 숨기기", "내가 작성하거나 수정한 알림을 목록과 새 알림에서 숨깁니다. 끄면 다시 볼 수 있어요.", defaultValue: true)
        setting("desktopNotifications", "새 알림을 macOS에 표시", "첫 조회 이후 새로 들어온 알림을 알려줍니다.")
        HStack(spacing: 14) {
          Button("테스트 알림 보내기") {
            Task {
              if await store.perform("test-notification") != nil {
                store.message = "테스트 알림을 요청했어요. macOS 알림 설정과 배너를 확인하세요."
              }
            }
          }.buttonStyle(AppButtonStyle(.text))
          Button("macOS 알림 설정") { Task { _ = await store.perform("notification-settings") } }
            .buttonStyle(AppButtonStyle(.text))
        }.padding(.top, 4).padding(.bottom, 12)
        Toggle(isOn: Binding(
          get: { store.openAtLogin },
          set: { value in
            Task {
              if await store.perform("login", .bool(value)) != nil { store.openAtLogin = value }
            }
          })) {
          settingLabel("로그인 시 자동 실행", "로그인하면 메뉴바에서 조용히 시작합니다.")
        }.toggleStyle(AppToggleStyle()).disabled(store.busy.contains("login"))
          .padding(.top, 11).padding(.bottom, 10)
        Rectangle().fill(AppTheme.line).frame(height: 1)
        Text("알림은 30초마다, 계정 정보는 1시간마다 갱신합니다.\n창을 열면 알림과 업무를 다시 확인합니다.\n서버 요청 제한이나 오류가 있으면 잠시 기다린 뒤 재시도합니다.")
          .font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(5)
          .padding(.top, 16)
        CommentRulesEditor(store: store).padding(.vertical, 22).id("comment-rules")
        Text("터미널 명령").font(.system(size: 11, weight: .semibold)).padding(.bottom, 9)
        Text("CLI로 업무를 조회하거나 스크립트에서 사용할 수 있습니다. 에이전트와 별도 Node 설치는 필요하지 않습니다.")
          .font(.system(size: 10)).foregroundColor(AppTheme.muted).lineSpacing(4).padding(.bottom, 14)
        Button(store.busy.contains("install-cli") ? "설치 중…" : store.cliPath.isEmpty ? "CLI 설치" : "CLI 설치됨") {
          Task {
            if let result = await store.perform("install-cli") {
              store.cliPath = result["path"].string.isEmpty ? result.string : result["path"].string
              store.message = "CLI를 설치했어요. 새 터미널에서 nuuasify doctor로 확인하세요."
            }
          }
        }.buttonStyle(AppButtonStyle(.secondary)).disabled(store.busy.contains("install-cli"))
        if !store.cliPath.isEmpty {
          Text("설치됨: \(store.cliPath), 새 터미널에서 nuuasify doctor로 확인하세요.")
            .font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(3)
            .padding(.vertical, 7).textSelection(.enabled)
        }
      }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 17).padding(.vertical, 15)
    }
    .onReceive(NotificationCenter.default.publisher(for: .nativePresentation)) { event in
      let action = event.object as? String
      if action == "rules" || action == "rule-first" || action == "rules-preview" {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
          if action == "rule-first", let first = store.ruleDrafts.first {
            reader.scrollTo(first.id, anchor: .top)
          } else {
            reader.scrollTo("comment-rules", anchor: .top)
          }
        }
      }
    }
    }
  }
  private func setting(_ key: String, _ title: String, _ note: String, defaultValue: Bool = false)
    -> some View
  {
    VStack(spacing: 0) {
      Toggle(isOn: Binding(
        get: { store.settings[key].isNull ? defaultValue : store.settings[key].bool },
        set: { value in
          Task {
            if key == "desktopNotifications" && value {
              guard await store.perform("notification-enable") != nil else { return }
            }
            await store.updateSetting(key, value)
          }
        })) {
        settingLabel(title, note)
      }.toggleStyle(AppToggleStyle()).disabled(store.busy.contains("setting-" + key))
        .padding(.top, 11).padding(.bottom, 10)
      Rectangle().fill(AppTheme.line).frame(height: 1)
    }
  }
  private func settingLabel(_ title: String, _ note: String) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(title).font(.system(size: 11, weight: .medium)).foregroundColor(AppTheme.text)
        .frame(minHeight: 13.2, alignment: .leading)
      Text(note).font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(3)
        .frame(minHeight: 13.5, alignment: .leading)
    }.frame(maxWidth: .infinity, alignment: .leading)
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
    VStack(alignment: .leading, spacing: 0) {
      Text("자동 댓글 표시").font(.system(size: 11, weight: .semibold)).padding(.bottom, 9)
      Text("GitLab이 Jira에 남긴 긴 자동 댓글을 읽기 쉽게 줄이고, 특정 사람이 만든 MR/커밋 알림을 숨길 수 있어요.")
        .font(.system(size: 10)).foregroundColor(AppTheme.muted).lineSpacing(4).padding(.bottom, 14)
      VStack(alignment: .leading, spacing: 4) {
        Text("원래 댓글").foregroundColor(AppTheme.muted)
        Text("작성자 mentioned this issue in a commit of Team / App: …").padding(.bottom, 6)
        Text("알림에 표시").foregroundColor(AppTheme.muted)
        Text("작성자님이 커밋에서 이 티켓을 언급했습니다")
      }.font(.system(size: 11)).padding(.horizontal, 12).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading).background(AppTheme.surface).cornerRadius(8)
        .padding(.vertical, 12)
      Text("저장된 규칙 \(savedRules.count)개 중 \(savedRules.filter { $0["enabled"] != .bool(false) }.count)개 사용 중. 일반 댓글은 원래대로 표시합니다.")
        .font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(3).padding(.vertical, 7)
      Button(store.rulesEditing ? "편집기 접기" : "규칙 편집") {
        if !store.rulesEditing {
          openEditor()
        } else {
          store.rulesEditing = false
        }
      }.buttonStyle(AppButtonStyle(.secondary)).accessibilityValue(store.rulesEditing ? "펼침" : "접힘")
      if store.rulesEditing {
        VStack(alignment: .leading, spacing: 3) {
          Text("1. 규칙을 열고 숨기거나 표시할 이름을 입력하세요.")
          Text("2. 예시 댓글로 실제 표시 결과를 확인하세요.")
          Text("3. 규칙 저장을 눌러야 알림에 적용됩니다.")
        }.font(.system(size: 11)).lineSpacing(5).padding(.vertical, 16)
        Text("위에서부터 처음 맞는 규칙 하나만 적용합니다. 순서를 바꾸려면 규칙 안의 ‘위로/아래로’를 누르세요.")
          .font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(3).padding(.vertical, 7)
        ForEach($store.ruleDrafts) { $draft in
          CommentRuleForm(
            draft: $draft, position: (store.ruleDrafts.firstIndex { $0.id == draft.id } ?? 0) + 1,
            moveUp: { move(draft.id, -1) }, moveDown: { move(draft.id, 1) },
            remove: { store.ruleDrafts.removeAll { $0.id == draft.id } },
            canMoveUp: store.ruleDrafts.first?.id != draft.id,
            canMoveDown: store.ruleDrafts.last?.id != draft.id)
            .padding(.vertical, 6)
        }
        if store.ruleDrafts.isEmpty {
          Text("규칙이 없어서 모든 댓글을 원문으로 표시해요. 기본 규칙을 불러오거나 새 규칙을 추가하세요.")
            .font(.system(size: 10)).foregroundColor(AppTheme.muted).lineSpacing(4).padding(.bottom, 14)
        }
        HStack(spacing: 8) {
          Button("규칙 추가") {
            store.ruleDrafts.append(
              CommentRuleDraft(
                .object([
                  "id": .string("rule-" + UUID().uuidString.lowercased()), "name": .string("새 규칙"),
                  "enabled": .bool(true), "pattern": .string(""),
                  "titleTemplate": .string("${actor}님이 이 티켓을 언급했습니다"),
                ])))
          }.buttonStyle(AppButtonStyle(.secondary)).disabled(store.ruleDrafts.count >= 20)
          Button("규칙 저장") {
            Task { if await store.saveRules(store.ruleDrafts) { store.rulesStatus = "규칙을 저장했어요." } }
          }.buttonStyle(AppButtonStyle(.primary)).keyboardShortcut("s", modifiers: .command)
        }.padding(.top, 6)
        Text("결과를 확인할 예시 댓글").font(.system(size: 12, weight: .semibold))
          .padding(.top, 16).padding(.bottom, 6)
        Text("Jira 댓글 본문을 붙여 넣으세요. 저장하지 않은 편집 내용으로 확인하며 실제 알림이나 읽음 상태는 바꾸지 않습니다.")
          .font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(3).padding(.vertical, 7)
        RuleTextArea(text: $store.ruleSample, label: "미리보기 예시 댓글", height: 100)
          .padding(.bottom, 12)
        Button("미리보기") { preview() }.buttonStyle(AppButtonStyle(.secondary))
        if !store.rulesStatus.isEmpty {
          Text(store.rulesStatus).font(.system(size: 9)).foregroundColor(AppTheme.muted)
            .padding(.vertical, 7).accessibilityAddTraits(.updatesFrequently)
        }
        if store.rulesPreviewed {
          VStack(alignment: .leading, spacing: 8) {
            Text("마지막 미리보기 결과").font(.system(size: 11, weight: .semibold)).foregroundColor(AppTheme.muted)
            if let result = store.rulePreview, !result.isNull {
              Text(result["hidden"].bool ? "알림에서 숨깁니다" : "알림에 표시합니다").fontWeight(.semibold)
              if result["hidden"].bool {
                Text("본문의 이름: \(result["matchedActor"].string)")
                Text(result["hiddenReason"].string == "blocklist" ? "숨길 이름 목록에 있어요." : "표시할 이름 목록에 없어요.")
              }
              Text(result["title"].string).fontWeight(.semibold)
              Text(result["description"].string)
            } else {
              Text("맞는 규칙이 없어서 원래 알림을 표시해요. 예시가 댓글 본문 전체인지 확인해 주세요.")
            }
          }.font(.system(size: 11)).lineSpacing(4).padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(AppTheme.line, lineWidth: 1))
            .textSelection(.enabled)
        }
        RuleDisclosure(title: "이름을 넣었는데 알림이 남아 있나요?") {
          VStack(alignment: .leading, spacing: 8) {
            Text("예를 들어 ‘연동 사용자’가 올린 댓글의 본문이 ‘작성자 mentioned this issue …’라면 이름 목록에는 ‘작성자’를 넣어야 해요. 이름은 전체가 같아야 하며 대소문자도 구분합니다.")
            Text("‘내 활동 숨기기’는 서비스의 계정 ID로 판단하고, 이 이름 목록은 댓글 본문의 주체로 판단합니다. ‘내 활동 숨기기’가 먼저 적용되므로 ‘이 이름만 표시’가 그 설정을 해제하지는 않아요.")
            Text("아직 본문을 읽지 못한 예전 알림은 동기화하면서 순차 적용됩니다. 규칙에 맞지 않는 일반 댓글은 이름 목록에 있어도 그대로 표시합니다.")
          }.foregroundColor(AppTheme.muted)
        }.padding(.vertical, 14)
        RuleDisclosure(title: "기본 규칙으로 돌아가기") {
          VStack(alignment: .leading, spacing: 8) {
            Text("이름 목록과 추가한 규칙을 포함해 편집 초안 전체를 초기화합니다. 저장하기 전까지 실제 설정은 유지됩니다.")
              .foregroundColor(AppTheme.muted)
            Button("기본 규칙 불러오기") { confirmation = .reset }.buttonStyle(AppButtonStyle(.secondary))
            Button("변경 취소") { confirmation = .discard }.buttonStyle(AppButtonStyle(.text))
          }
        }.padding(.vertical, 14)
      }
    }.disabled(store.busy.contains("rules"))
      .onReceive(NotificationCenter.default.publisher(for: .nativePresentation)) { event in
        let action = event.object as? String
        if action == "rules" || action == "rule-first" || action == "rules-preview" { openEditor() }
        if action == "rules-preview" { preview() }
      }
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
  private func openEditor() {
    if !store.rulesInitialized {
      store.ruleDrafts = savedRules.map(CommentRuleDraft.init)
      store.rulesInitialized = true
    }
    store.rulesEditing = true
  }
  private func preview() {
    Task {
      if let result = await store.previewRules(store.ruleDrafts, text: store.ruleSample) {
        store.rulePreview = result["result"]
        store.rulesPreviewed = true
        store.rulesStatus = "미리보기를 확인했어요."
      }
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
  let position: Int
  let moveUp: () -> Void
  let moveDown: () -> Void
  let remove: () -> Void
  let canMoveUp: Bool
  let canMoveDown: Bool
  @State<Bool> private var expanded = false
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Button { expanded.toggle() } label: {
        VStack(alignment: .leading, spacing: 6) {
          HStack(spacing: 5) {
            Text(expanded ? "▾" : "▸").accessibilityHidden(true)
            Text("\(position). \(draft.name.isEmpty ? "이름 없는 규칙" : draft.name)")
          }
          Text("\(draft.enabled ? "사용 중" : "사용 안 함") / \(filterLabel)")
            .font(.system(size: 11)).foregroundColor(AppTheme.muted).padding(.leading, 16)
        }.font(.system(size: 12)).frame(maxWidth: .infinity, alignment: .leading)
          .contentShape(Rectangle()).padding(12)
      }.buttonStyle(.plain).accessibilityValue(expanded ? "펼침" : "접힘")
      if expanded {
        VStack(alignment: .leading, spacing: 0) {
          Toggle("이 규칙 사용", isOn: $draft.enabled).toggleStyle(.checkbox)
            .font(.system(size: 12)).padding(.vertical, 8)
          fieldLabel("규칙 이름")
          TextField("", text: $draft.name).textFieldStyle(AppFieldStyle()).accessibilityLabel("규칙 이름")
          fieldLabel("어떤 이름의 알림을 볼까요?")
          FormSelection(label: "어떤 이름의 알림을 볼까요?", selection: $draft.actorMode,
            options: [("all", "모두 표시"), ("blocklist", "이 이름은 숨기기"), ("allowlist", "이 이름만 표시")])
          fieldLabel("커밋/MR을 만든 사람의 이름")
          RuleTextArea(text: $draft.actorNames, label: "커밋 또는 MR 작성자 이름, 한 줄에 하나", height: 58)
          fieldHint("댓글 본문에 적힌 이름을 정확히 입력하세요. 댓글을 올린 연동 계정의 이름과 다를 수 있어요. 최대 50개, 이름마다 80자이며 앞뒤 공백은 제외합니다. ‘이 이름만 표시’에서 목록을 비우면 이 규칙에 맞는 알림을 모두 숨겨요.")
          RuleDisclosure(title: "알림에 표시할 문구 수정") {
            VStack(alignment: .leading, spacing: 0) {
              fieldLabel("알림 제목")
              RuleTextArea(text: $draft.titleTemplate, label: "알림 제목 템플릿", height: 58)
              fieldLabel("알림 설명")
              RuleTextArea(text: $draft.descriptionTemplate, label: "알림 설명 템플릿", height: 76)
              fieldHint("${actor}는 본문의 사람 이름, ${title}은 MR/커밋 제목, ${project}는 프로젝트, ${branch}는 브랜치입니다. 브랜치가 없으면 해당 값은 비어 있어요.")
            }
          }.padding(.vertical, 14)
          RuleDisclosure(title: "고급: 댓글 인식 패턴 수정") {
            VStack(alignment: .leading, spacing: 0) {
              fieldHint("기본 GitLab 규칙은 그대로 써도 됩니다. 다른 댓글 형식을 추가할 때 정규식으로 이름과 제목을 추출하세요. 예: (?<actor>...)를 ${actor}로 표시합니다. 이름 필터에는 actor 그룹이 필요해요.")
              fieldLabel("댓글을 찾는 정규식")
              RuleTextArea(text: $draft.pattern, label: "댓글 인식 정규식", height: 90, monospaced: true)
              fieldLabel("정규식 옵션")
              TextField("", text: $draft.flags).textFieldStyle(AppFieldStyle()).accessibilityLabel("정규식 옵션")
              fieldHint("i: 대소문자 무시 / m: 줄마다 시작과 끝 비교 / s: 여러 줄을 하나의 본문으로 비교. 필요한 글자만 입력하세요.")
              fieldLabel("규칙 식별자")
              TextField("", text: $draft.ruleID).textFieldStyle(AppFieldStyle()).accessibilityLabel("규칙 식별자")
              fieldHint("다른 규칙과 겹치지 않는 식별자를 사용하세요. ${issue}는 실제 알림의 티켓 제목이며, 예시 미리보기에서는 비어 있을 수 있습니다. JavaScript 코드는 실행하지 않습니다.")
            }
          }.padding(.vertical, 14)
          HStack(spacing: 8) {
            Button("위로", action: moveUp).buttonStyle(AppButtonStyle(.secondary))
              .disabled(!canMoveUp).accessibilityLabel("\(draft.name) 규칙 위로")
            Button("아래로", action: moveDown).buttonStyle(AppButtonStyle(.secondary))
              .disabled(!canMoveDown).accessibilityLabel("\(draft.name) 규칙 아래로")
            Button("규칙 삭제", action: remove).buttonStyle(AppButtonStyle(.text))
              .accessibilityLabel("\(draft.name) 규칙 삭제")
          }.padding(.top, 12)
        }.padding(.horizontal, 12).padding(.top, 4).padding(.bottom, 12)
      }
    }.overlay(RoundedRectangle(cornerRadius: 8).stroke(AppTheme.line, lineWidth: 1))
      .onReceive(NotificationCenter.default.publisher(for: .nativePresentation)) { event in
        if event.object as? String == "rule-first", position == 1 { expanded = true }
      }
  }
  private var filterLabel: String {
    let count = draft.actorNames.split(whereSeparator: \.isNewline).filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }.count
    return draft.actorMode == "all" ? "이름 필터 없음" : "\(count)개 이름 \(draft.actorMode == "blocklist" ? "숨김" : "만 표시")"
  }
  private func fieldLabel(_ text: String) -> some View {
    Text(text).font(.system(size: 12, weight: .semibold)).padding(.top, 16).padding(.bottom, 6)
  }
  private func fieldHint(_ text: String) -> some View {
    Text(text).font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(3).padding(.vertical, 7)
  }
}

struct RuleDisclosure<Content: View>: View {
  let title: String
  @ViewBuilder let content: () -> Content
  @State private var expanded = false
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Button { expanded.toggle() } label: {
        HStack(spacing: 4) {
          Text(expanded ? "▾" : "▸").accessibilityHidden(true)
          Text(title)
        }.font(.system(size: 11, weight: .semibold)).padding(.vertical, 8)
          .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityValue(expanded ? "펼침" : "접힘")
      if expanded { content().font(.system(size: 11)).lineSpacing(5) }
    }
  }
}

struct RuleTextArea: View {
  @Binding var text: String
  let label: String
  let height: CGFloat
  var monospaced = false
  var body: some View {
    Group {
      if #available(macOS 13, *) {
        TextEditor(text: $text).scrollContentBackground(.hidden)
      } else {
        TextEditor(text: $text)
      }
    }.font(.system(size: monospaced ? 11 : 12, design: monospaced ? .monospaced : .default))
      .padding(8).frame(height: height).background(AppTheme.surface).cornerRadius(8)
      .overlay(RoundedRectangle(cornerRadius: 8).stroke(AppTheme.line, lineWidth: 1))
      .accessibilityLabel(label)
  }
}
