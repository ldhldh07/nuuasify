import SwiftUI

struct SettingsView: View {
  @ObservedObject private var store: SettingsStore
  @ObservedObject private var rules: CommentRulesStore
  @ObservedObject private var orca: OrcaIntegrationStore
  @ObservedObject var scrollPosition: NativeScrollPosition
  private let updates: AppUpdateStore?
  @State private var areBannerKindsExpanded = false
  @State private var areFigmaNamesExpanded = false
  @State private var figmaAliasesDraft: String?

  init(store: AppStore, scrollPosition: NativeScrollPosition, updates: AppUpdateStore? = nil) {
    self.updates = updates
    self.store = store.preferences
    self.rules = store.rules
    self.orca = store.orca
    self.scrollPosition = scrollPosition
  }
  var body: some View {
    ScrollViewReader { reader in
      NativeScrollView(position: scrollPosition) {
      VStack(alignment: .leading, spacing: 0) {
        if let updates {
          AppUpdateSection(store: updates).padding(.bottom, 16)
        }
        Text("창과 알림").font(.system(size: 11, weight: .semibold)).padding(.bottom, 9)
        setting("keepWindowOnBlur", "다른 창을 눌러도 유지", "끄면 다른 곳을 클릭할 때 인박스를 숨깁니다.")
        setting("markAsReadOnOpen", "열 때 읽음으로 표시", "알림 링크를 열면 원래 서비스에도 반영합니다.")
        setting(
          "hideOwnActivity", "내 활동 숨기기", "내가 작성하거나 수정한 알림을 목록과 새 알림에서 숨깁니다. 끄면 다시 볼 수 있어요.", defaultValue: true)
        setting("desktopNotifications", "새 알림을 macOS에 표시", "선택한 종류의 새 알림을 배너로 표시합니다.")
        RuleDisclosure(title: "배너 알림 종류", expanded: $areBannerKindsExpanded) {
          Text("배너를 끈 종류도 알림 목록과 메뉴바 빨간 점에 반영돼요.")
            .font(.system(size: 9)).foregroundColor(AppTheme.muted).padding(.bottom, 4)
          ForEach(DesktopBannerKind.allCases) { kind in
            Toggle(isOn: Binding(
              get: { store.isBannerEnabled(kind) },
              set: { enabled in Task { await store.setBanner(kind, enabled: enabled) } })) {
              Text(kind.title).font(.system(size: 11)).foregroundColor(AppTheme.text)
                .frame(maxWidth: .infinity, alignment: .leading)
            }.toggleStyle(AppToggleStyle()).accessibilityLabel(kind.title)
              .disabled(store.isUpdatingBanner(kind))
              .padding(.vertical, 6)
          }
        }.padding(.top, 4).padding(.bottom, 4)
        HStack(spacing: 14) {
          Button("테스트 알림 보내기") { Task { await store.testNotification() } }
            .buttonStyle(AppButtonStyle(.text))
          Button("macOS 알림 설정") { Task { await store.openNotificationSettings() } }
            .buttonStyle(AppButtonStyle(.text))
        }.padding(.top, 4).padding(.bottom, 12)
        Toggle(isOn: Binding(
          get: { store.openAtLogin },
          set: { value in Task { await store.setOpenAtLogin(value) } })) {
          settingLabel("로그인 시 자동 실행", "로그인하면 메뉴바에서 조용히 시작합니다.")
        }.toggleStyle(AppToggleStyle()).disabled(store.isUpdatingLogin)
          .padding(.top, 11).padding(.bottom, 10)
        Rectangle().fill(AppTheme.line).frame(height: 1)
        setting(
          "figmaAllComments", "Figma 모든 댓글 받기", "켜면 등록한 파일의 모든 새 댓글과 답글을 확인해요.")
        RuleDisclosure(title: "Figma 댓글 이름 감지", expanded: $areFigmaNamesExpanded) {
          Text("연결한 계정의 이름이 들어간 댓글을 자동으로 받아요. 별명이나 영문 이름도 찾으려면 쉼표로 구분해 넣어 주세요.")
            .font(.system(size: 9)).foregroundColor(AppTheme.muted)
          HStack {
            TextField("추가 이름", text: Binding(
              get: { figmaAliasesDraft ?? store.figmaCommentAliases },
              set: { figmaAliasesDraft = $0 }
            )).textFieldStyle(AppFieldStyle()).accessibilityLabel("Figma 추가 이름")
            Button("이름 저장") {
              guard let aliases = figmaAliasesDraft else { return }
              Task {
                if await store.saveFigmaCommentAliases(aliases) { figmaAliasesDraft = nil }
              }
            }.buttonStyle(AppButtonStyle(.secondary))
              .disabled(figmaAliasesDraft == nil || figmaAliasesDraft == store.figmaCommentAliases)
          }.disabled(store.isUpdatingFigmaCommentAliases)
        }.padding(.vertical, 5)
        Text("알림은 30초마다, 계정 정보는 1시간마다 갱신합니다.\n창을 열면 알림과 업무를 다시 확인합니다.\n서버 요청 제한이나 오류가 있으면 잠시 기다린 뒤 재시도합니다.")
          .font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(5)
          .padding(.top, 16)
        CommentRulesEditor(store: rules).padding(.vertical, 22).id("comment-rules")
        OrcaIntegrationView(store: orca).padding(.bottom, 22).id("orca")
        Text("터미널 명령").font(.system(size: 11, weight: .semibold)).padding(.bottom, 9)
        Text("CLI로 업무를 조회하거나 스크립트에서 사용할 수 있습니다. 에이전트와 별도 Node 설치는 필요하지 않습니다.")
          .font(.system(size: 10)).foregroundColor(AppTheme.muted).lineSpacing(4).padding(.bottom, 14)
        Button(store.isInstallingCLI ? "설치 중…" : store.cliPath.isEmpty ? "CLI 설치" : "CLI 설치됨") {
          Task { await store.installCLI() }
        }.buttonStyle(AppButtonStyle(.secondary)).disabled(store.isInstallingCLI)
        if !store.cliPath.isEmpty {
          Text("설치됨: \(store.cliPath), 새 터미널에서 nuuasify doctor로 확인하세요.")
            .font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(3)
            .padding(.vertical, 7).textSelection(.enabled)
        }
      }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 17).padding(.vertical, 15)
    }
    .onReceive(NotificationCenter.default.publisher(for: .nativePresentation)) { event in
      let action = event.object as? String
      if action == "orca" { reader.scrollTo("orca", anchor: .top) }
      if action == "rules" || action == "rule-first" || action == "rules-preview" {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
          if action == "rule-first", let first = rules.drafts.first {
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
        get: { store.value(for: key, default: defaultValue) },
        set: { value in Task { await store.updateSetting(key, value) } })) {
        settingLabel(title, note)
      }.toggleStyle(AppToggleStyle()).disabled(store.isUpdating(key))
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
  @ObservedObject var store: CommentRulesStore
  @State<Confirmation?> private var confirmation = nil
  @FocusState private var focusedRule: CommentRuleFocus?
  enum Confirmation: String, Identifiable {
    case reset, discard
    var id: String { rawValue }
  }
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
      Text("저장된 규칙 \(store.savedRules.count)개 중 \(store.enabledSavedRuleCount)개 사용 중. 일반 댓글은 원래대로 표시합니다.")
        .font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(3).padding(.vertical, 7)
      Button(store.isEditing ? "편집기 접기" : "규칙 편집", action: store.toggleEditor)
        .buttonStyle(AppButtonStyle(.secondary)).accessibilityValue(store.isEditing ? "펼침" : "접힘")
      if store.isEditing {
        VStack(alignment: .leading, spacing: 3) {
          Text("1. 규칙을 열고 숨기거나 표시할 이름을 입력하세요.")
          Text("2. 예시 댓글로 실제 표시 결과를 확인하세요.")
          Text("3. 규칙 저장을 눌러야 알림에 적용됩니다.")
        }.font(.system(size: 11)).lineSpacing(5).padding(.vertical, 16)
        Text("위에서부터 처음 맞는 규칙 하나만 적용합니다. 순서를 바꾸려면 규칙 안의 ‘위로/아래로’를 누르세요.")
          .font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(3).padding(.vertical, 7)
        ForEach($store.drafts) { $draft in
          CommentRuleForm(
            draft: $draft, expanded: sectionBinding(.card(draft.id)),
            displayExpanded: sectionBinding(.display(draft.id)),
            advancedExpanded: sectionBinding(.advanced(draft.id)), focusedRule: $focusedRule,
            position: (store.drafts.firstIndex { $0.id == draft.id } ?? 0) + 1,
            moveUp: { store.moveRule(draft.id, by: -1) }, moveDown: { store.moveRule(draft.id, by: 1) },
            remove: { store.removeRule(draft.id) },
            canMoveUp: store.drafts.first?.id != draft.id,
            canMoveDown: store.drafts.last?.id != draft.id)
            .padding(.vertical, 6).id(draft.id)
        }
        if store.drafts.isEmpty {
          Text("규칙이 없어서 모든 댓글을 원문으로 표시해요. 기본 규칙을 불러오거나 새 규칙을 추가하세요.")
            .font(.system(size: 10)).foregroundColor(AppTheme.muted).lineSpacing(4).padding(.bottom, 14)
        }
        HStack(spacing: 8) {
          Button("규칙 추가", action: store.addRule).buttonStyle(AppButtonStyle(.secondary))
            .focusable(true).focused($focusedRule, equals: .add).disabled(!store.canAddRule)
          Button("규칙 저장") {
            Task { await store.saveRules() }
          }.buttonStyle(AppButtonStyle(.primary)).keyboardShortcut("s", modifiers: .command)
        }.padding(.top, 6)
        Text("결과를 확인할 예시 댓글").font(.system(size: 12, weight: .semibold))
          .padding(.top, 16).padding(.bottom, 6)
        Text("Jira 댓글 본문을 붙여 넣으세요. 저장하지 않은 편집 내용으로 확인하며 실제 알림이나 읽음 상태는 바꾸지 않습니다.")
          .font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(3).padding(.vertical, 7)
        RuleTextArea(text: $store.sample, label: "미리보기 예시 댓글", height: 100)
          .padding(.bottom, 12)
        Button("미리보기") { Task { await store.previewDrafts() } }.buttonStyle(AppButtonStyle(.secondary))
        if !store.status.isEmpty {
          Text(store.status).font(.system(size: 9)).foregroundColor(AppTheme.muted)
            .padding(.vertical, 7).accessibilityAddTraits(.updatesFrequently)
        }
        if store.hasPreview {
          VStack(alignment: .leading, spacing: 8) {
            Text("마지막 미리보기 결과").font(.system(size: 11, weight: .semibold)).foregroundColor(AppTheme.muted)
            if let result = store.previewPresentation {
              Text(result.isHidden ? "알림에서 숨깁니다" : "알림에 표시합니다").fontWeight(.semibold)
              if result.isHidden {
                Text("본문의 이름: \(result.actorName)")
                Text(result.hiddenReason)
              }
              Text(result.title).fontWeight(.semibold)
              Text(result.description)
            } else {
              Text("맞는 규칙이 없어서 원래 알림을 표시해요. 예시가 댓글 본문 전체인지 확인해 주세요.")
            }
          }.font(.system(size: 11)).lineSpacing(4).padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(AppTheme.line, lineWidth: 1))
            .textSelection(.enabled)
        }
        RuleDisclosure(title: "이름을 넣었는데 알림이 남아 있나요?", expanded: sectionBinding(.help)) {
          VStack(alignment: .leading, spacing: 8) {
            Text("예를 들어 ‘연동 사용자’가 올린 댓글의 본문이 ‘작성자 mentioned this issue …’라면 이름 목록에는 ‘작성자’를 넣어야 해요. 이름은 전체가 같아야 하며 대소문자도 구분합니다.")
            Text("‘내 활동 숨기기’는 서비스의 계정 ID로 판단하고, 이 이름 목록은 댓글 본문의 주체로 판단합니다. ‘내 활동 숨기기’가 먼저 적용되므로 ‘이 이름만 표시’가 그 설정을 해제하지는 않아요.")
            Text("아직 본문을 읽지 못한 예전 알림은 동기화하면서 순차 적용됩니다. 규칙에 맞지 않는 일반 댓글은 이름 목록에 있어도 그대로 표시합니다.")
          }.foregroundColor(AppTheme.muted)
        }.padding(.vertical, 14)
        RuleDisclosure(title: "기본 규칙으로 돌아가기", expanded: sectionBinding(.defaults)) {
          VStack(alignment: .leading, spacing: 8) {
            Text("이름 목록과 추가한 규칙을 포함해 편집 초안 전체를 초기화합니다. 저장하기 전까지 실제 설정은 유지됩니다.")
              .foregroundColor(AppTheme.muted)
            Button("기본 규칙 불러오기") { confirmation = .reset }.buttonStyle(AppButtonStyle(.secondary))
            Button("변경 취소") { confirmation = .discard }.buttonStyle(AppButtonStyle(.text))
          }
        }.padding(.vertical, 14)
      }
    }.disabled(store.isBusy)
      .onChange(of: store.focusRequest) { request in
        guard let request else { return }
        // Wait for the newly inserted/reordered field tree without replacing its identity.
        DispatchQueue.main.async {
          guard store.focusRequest?.id == request.id else { return }
          focusedRule = request.target
          store.consumeFocusRequest(request.id)
        }
      }
      .onReceive(NotificationCenter.default.publisher(for: .nativePresentation)) { event in
        let action = event.object as? String
        if action == "rules" || action == "rule-first" || action == "rules-preview" { store.openEditor() }
        if action == "rules-preview" { Task { await store.previewDrafts() } }
      }
      .alert(item: $confirmation) { action in
        Alert(
          title: Text(action == .reset ? "편집 초안을 기본 규칙으로 바꿀까요?" : "편집한 내용을 취소할까요?"),
          message: Text("저장 전까지 실제 설정은 유지됩니다."),
          primaryButton: .destructive(Text(action == .reset ? "기본 규칙 불러오기" : "변경 취소")) {
            if action == .reset {
              Task { await store.resetDrafts() }
            } else {
              store.discardDrafts()
            }
          }, secondaryButton: .cancel(Text("돌아가기")))
      }
  }
  private func sectionBinding(_ section: CommentRuleSection) -> Binding<Bool> {
    Binding(get: { store.isExpanded(section) }, set: { store.setExpanded($0, for: section) })
  }
}

struct CommentRuleForm: View {
  @Binding var draft: CommentRuleDraft
  @Binding var expanded: Bool
  @Binding var displayExpanded: Bool
  @Binding var advancedExpanded: Bool
  var focusedRule: FocusState<CommentRuleFocus?>.Binding
  let position: Int
  let moveUp: () -> Void
  let moveDown: () -> Void
  let remove: () -> Void
  let canMoveUp: Bool
  let canMoveDown: Bool
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Button { expanded.toggle() } label: {
        VStack(alignment: .leading, spacing: 6) {
          HStack(spacing: 5) {
            Text(expanded ? "▾" : "▸").accessibilityHidden(true)
            Text("\(position). \(draft.name.isEmpty ? "이름 없는 규칙" : draft.name)")
          }
          Text("\(draft.enabled ? "사용 중" : "사용 안 함") / \(draft.actorFilterSummary)")
            .font(.system(size: 11)).foregroundColor(AppTheme.muted).padding(.leading, 16)
        }.font(.system(size: 12)).frame(maxWidth: .infinity, alignment: .leading)
          .contentShape(Rectangle()).padding(12)
      }.buttonStyle(.plain).accessibilityValue(expanded ? "펼침" : "접힘")
        .focusable(true).focused(focusedRule, equals: .summary(draft.id))
      if expanded {
        VStack(alignment: .leading, spacing: 0) {
          Toggle("이 규칙 사용", isOn: $draft.enabled).toggleStyle(.checkbox)
            .font(.system(size: 12)).padding(.vertical, 8)
          fieldLabel("규칙 이름")
          TextField("", text: $draft.name).textFieldStyle(AppFieldStyle()).accessibilityLabel("규칙 이름")
            .focused(focusedRule, equals: .name(draft.id))
          fieldLabel("어떤 이름의 알림을 볼까요?")
          FormSelection(label: "어떤 이름의 알림을 볼까요?", selection: $draft.actorMode,
            options: [("all", "모두 표시"), ("blocklist", "이 이름은 숨기기"), ("allowlist", "이 이름만 표시")])
          fieldLabel("커밋/MR을 만든 사람의 이름")
          RuleTextArea(text: $draft.actorNames, label: "커밋 또는 MR 작성자 이름, 한 줄에 하나", height: 58)
          fieldHint("댓글 본문에 적힌 이름을 정확히 입력하세요. 댓글을 올린 연동 계정의 이름과 다를 수 있어요. 최대 50개, 이름마다 80자이며 앞뒤 공백은 제외합니다. ‘이 이름만 표시’에서 목록을 비우면 이 규칙에 맞는 알림을 모두 숨겨요.")
          RuleDisclosure(title: "알림에 표시할 문구 수정", expanded: $displayExpanded) {
            VStack(alignment: .leading, spacing: 0) {
              fieldLabel("알림 제목")
              RuleTextArea(text: $draft.titleTemplate, label: "알림 제목 템플릿", height: 58)
              fieldLabel("알림 설명")
              RuleTextArea(text: $draft.descriptionTemplate, label: "알림 설명 템플릿", height: 76)
              fieldHint("${actor}는 본문의 사람 이름, ${title}은 MR/커밋 제목, ${project}는 프로젝트, ${branch}는 브랜치입니다. 브랜치가 없으면 해당 값은 비어 있어요.")
            }
          }.padding(.vertical, 14)
          RuleDisclosure(title: "고급: 댓글 인식 패턴 수정", expanded: $advancedExpanded) {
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
  private func fieldLabel(_ text: String) -> some View {
    Text(text).font(.system(size: 12, weight: .semibold)).padding(.top, 16).padding(.bottom, 6)
  }
  private func fieldHint(_ text: String) -> some View {
    Text(text).font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(3).padding(.vertical, 7)
  }
}

struct RuleDisclosure<Content: View>: View {
  let title: String
  @Binding var expanded: Bool
  @ViewBuilder let content: () -> Content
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


private struct AppUpdateSection: View {
  @ObservedObject var store: AppUpdateStore

  var body: some View {
    HStack(spacing: 12) {
      VStack(alignment: .leading, spacing: 5) {
        Text("앱 업데이트").font(.system(size: 11, weight: .semibold))
        Text(message).font(.system(size: 10)).foregroundColor(AppTheme.muted)
      }
      Spacer(minLength: 4)
      switch store.state {
      case .checking, .installing:
        ProgressView().controlSize(.small).accessibilityLabel(message)
      case .available:
        Button("업데이트") { store.install() }.buttonStyle(AppButtonStyle(.primary))
      case .idle, .current, .unavailable:
        Button("업데이트 확인") { store.check() }.buttonStyle(AppButtonStyle(.secondary))
      }
    }.onAppear { store.checkIfNeeded() }
  }

  private var message: String {
    switch store.state {
    case .idle: "앱의 새 버전을 확인해요."
    case .checking: "새 버전 확인 중…"
    case .current: "설치할 수 있는 새 버전이 없어요."
    case .unavailable: "새 버전을 확인하지 못했어요."
    case .available(let version): "새 버전 \(version)을 설치할 수 있어요."
    case .installing(let version): "버전 \(version) 업데이트 진행 중…"
    }
  }
}
