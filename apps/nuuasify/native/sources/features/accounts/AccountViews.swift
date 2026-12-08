import AppKit
import SwiftUI

struct AccountView: View {
  @ObservedObject var store: AppStore
  @ObservedObject var scrollPosition: NativeScrollPosition
  let connect: () -> Void
  @State<ConnectedAccount?> private var removing = nil

  var body: some View {
    NativeScrollView(position: scrollPosition) {
      VStack(alignment: .leading, spacing: 0) {
        Text("연결한 계정").font(.system(size: 11, weight: .semibold)).padding(.bottom, 9)
        Text("계정마다 토큰 보관 방식을 선택할 수 있습니다.")
          .font(.system(size: 10)).foregroundColor(AppTheme.muted)
          .lineSpacing(4).frame(minHeight: 16, alignment: .leading).padding(.bottom, 14)
        if store.session.connectedAccounts.isEmpty {
          Text("아직 연결한 계정이 없어요.").font(.system(size: 10))
            .foregroundColor(AppTheme.muted).padding(.bottom, 14)
        }
        ForEach(store.session.connectedAccounts) { account in
          VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 7) {
              Text(String(account.name.prefix(1)).uppercased()).font(.system(size: 9, weight: .semibold))
                .foregroundColor(AppTheme.brand).frame(width: 19, height: 19)
                .background(AppTheme.brandSoft).clipShape(Circle()).accessibilityHidden(true)
              Text(account.name).font(.system(size: 11, weight: .semibold))
              Spacer(minLength: 4)
              Button("연결 해제") { removing = account }
                .buttonStyle(.plain).font(.system(size: 9)).foregroundColor(AppTheme.brand)
                .padding(3).disabled(store.isRemoving(account))
                .accessibilityLabel("\(account.name) 연결 해제")
            }
            Text("\(account.provider == "atlassian" ? "Atlassian, Jira / Confluence" : account.serviceName), \(account.host)")
              .font(.system(size: 9)).foregroundColor(AppTheme.muted)
              .frame(minHeight: 14.4, alignment: .leading).padding(.top, 5)
            Text(account.raw["storage"].string == "session" ? "종료 시 연결 해제" : "이 Mac에 안전하게 저장됨")
              .font(.system(size: 9)).foregroundColor(AppTheme.muted)
              .frame(minHeight: 14.4, alignment: .leading).padding(.top, 5)
            if !account.error.isEmpty {
              AccountErrorView(store: store, account: account).padding(.vertical, 7)
            } else {
              Text(syncLabel(account.raw["lastSyncAt"]))
                .font(.system(size: 9)).foregroundColor(AppTheme.muted)
                .frame(minHeight: 14.4, alignment: .leading).padding(.top, 5)
            }
          }.padding(.vertical, 10).padding(.bottom, 5)
          Rectangle().fill(AppTheme.line).frame(height: 1)
        }
        Button("+ 계정 추가", action: connect).buttonStyle(AppButtonStyle(.primary))
          .padding(.top, 14)
      }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 17).padding(.vertical, 15)
    }.alert(item: $removing) { account in
      Alert(
        title: Text("계정 연결을 해제할까요?"), message: Text("\(account.name)의 저장된 토큰도 삭제됩니다."),
        primaryButton: .destructive(Text("연결 해제")) {
          Task { await store.removeAccount(account) }
        }, secondaryButton: .cancel(Text("취소")))
    }
  }

  private func syncLabel(_ value: JSONValue) -> String {
    guard let date = syncDate(value) else { return "첫 동기화 대기 중" }
    return relativeTime(date) + " 동기화"
  }
}

struct AddAccountView: View {
  @Binding var isPresented: Bool
  @Binding var draft: AccountConnectionDraft
  private var provider: String { draft.provider }
  @StateObject private var connection: AccountConnectionStore
  @StateObject private var scrollPosition = NativeScrollPosition()
  @FocusState private var focusedField: Field?
  private enum Field { case close, username, server, figmaFiles, token }

  init(store: AppStore, isPresented: Binding<Bool>, draft: Binding<AccountConnectionDraft>) {
    _isPresented = isPresented
    _draft = draft
    _connection = StateObject(wrappedValue: AccountConnectionStore(
      openURL: store.operations.openURL, connect: store.connectAccount))
  }

  var body: some View {
    NativeScrollView(position: scrollPosition, showsTopButton: false) {
      VStack(alignment: .leading, spacing: 0) {
        HStack {
          Text("계정 연결").font(.system(size: 15, weight: .semibold))
          Spacer()
          Button { dismiss() } label: { AppIcon(name: "close", size: 14) }
            .buttonStyle(AppButtonStyle(.icon)).focusable(true).focused($focusedField, equals: .close)
            .overlay(RoundedRectangle(cornerRadius: 6)
              .stroke(focusedField == .close ? AppTheme.brand : .clear, lineWidth: 2).padding(-2))
            .accessibilityLabel("계정 연결 닫기")
        }
        Text("업무 알림을 이 메뉴바에서 확인하세요.").font(.system(size: 10))
          .foregroundColor(AppTheme.muted).frame(minHeight: 16, alignment: .leading)
          .padding(.top, 5).padding(.bottom, 11)
        formLabel("서비스", topSpacing: 0)
        FormSelection(
          label: "서비스", selection: $draft.provider,
          options: [("atlassian", "Atlassian, Jira / Confluence"), ("gitlab", "GitLab"), ("figma", "Figma")])
        providerFields
        formLabel("API 토큰")
        SecureField("", text: $connection.token).focused($focusedField, equals: .token)
          .textFieldStyle(AppFieldStyle(fontSize: 11, verticalPadding: 8, horizontalPadding: 8))
          .accessibilityLabel("API 토큰")
        Text(tokenGuidance).font(.system(size: 9)).foregroundColor(AppTheme.muted)
          .lineSpacing(3).padding(.vertical, 7)
        Button(provider == "figma" ? "토큰 발급 방법 보기 ↗" : "토큰 발급 페이지 열기 ↗") {
          connection.openTokenPage(draft)
        }.buttonStyle(AppButtonStyle(.text))
        formLabel("토큰 보관")
        FormSelection(
          label: "토큰 보관", selection: $connection.storage,
          options: [("keychain", "이 Mac에 안전하게 저장"), ("session", "종료할 때까지 사용")])
        Text(
          connection.storage == "session"
            ? "토큰을 파일이나 키체인에 저장하지 않습니다. 앱을 완전히 종료하면 다시 입력해야 합니다." : "이 앱의 암호화 키를 macOS 키체인에 보관합니다."
        ).font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(3).padding(.vertical, 7)
        if !connection.error.isEmpty { NoticeView(text: connection.error, isError: true) }
        HStack(spacing: 7) {
          Spacer()
          Button("취소") { dismiss() }.buttonStyle(AppButtonStyle(.secondary))
            .keyboardShortcut(.cancelAction)
          Button(connection.isSubmitting ? "계정 확인 중…" : "연결하기") { connect() }
            .buttonStyle(AppButtonStyle(.primary)).keyboardShortcut(.defaultAction)
            .disabled(!draft.canSubmit(token: connection.token))
        }.padding(.top, 13)
      }.padding(.horizontal, 21).padding(.vertical, 18)
    }.frame(width: 370).frame(maxHeight: 376)
      .background(AppTheme.canvas).clipShape(RoundedRectangle(cornerRadius: 9))
      .overlay(RoundedRectangle(cornerRadius: 9).stroke(AppTheme.lineStrong, lineWidth: 1))
      .shadow(color: .black.opacity(0.15), radius: 20, y: 12)
      .disabled(connection.isSubmitting).interactiveDismissDisabled(connection.isSubmitting)
      .task {
        await Task.yield()
        guard !Task.isCancelled else { return }
        focusedField = .close
      }
      .onDisappear { connection.clearCredentials() }
      .onChange(of: provider) { _ in
        connection.changeProvider()
        focusedField = firstProviderField
      }
      .onReceive(NotificationCenter.default.publisher(for: .nativeCancelDialog)) { _ in dismiss() }
  }

  @ViewBuilder private var providerFields: some View {
    switch provider {
    case "atlassian":
      formLabel("계정 이메일")
      TextField("", text: $draft.username,
        prompt: Text(verbatim: "you@company.com").foregroundColor(AppTheme.muted.opacity(0.6)))
        .focused($focusedField, equals: .username)
        .textFieldStyle(AppFieldStyle(fontSize: 11, verticalPadding: 8, horizontalPadding: 8))
        .accessibilityLabel("계정 이메일")
    case "figma":
      formLabel("Figma 파일 링크")
      Group {
        if #available(macOS 13, *) {
          TextEditor(text: $draft.figmaFiles).scrollContentBackground(.hidden)
        } else {
          TextEditor(text: $draft.figmaFiles)
        }
      }
      .font(.system(size: 11)).padding(5).frame(height: 56)
      .background(AppTheme.surface).cornerRadius(5)
      .overlay(RoundedRectangle(cornerRadius: 5)
        .stroke(focusedField == .figmaFiles ? AppTheme.brand : AppTheme.lineStrong, lineWidth: 1))
      .focused($focusedField, equals: .figmaFiles)
      .accessibilityLabel("Figma 파일 링크")
      Text("쉼표나 줄바꿈으로 최대 5개까지 입력할 수 있어요. 연결 이후 내가 참여한 스레드의 새 답글을 가져와요.")
        .font(.system(size: 9)).foregroundColor(AppTheme.muted).lineSpacing(3).padding(.top, 5)
    default:
      formLabel("서버 주소")
      TextField("", text: $draft.baseURL,
        prompt: Text(verbatim: "https://gitlab.nuua.net").foregroundColor(AppTheme.muted.opacity(0.6)))
        .focused($focusedField, equals: .server)
        .textFieldStyle(AppFieldStyle(fontSize: 11, verticalPadding: 8, horizontalPadding: 8))
        .accessibilityLabel("서버 주소")
    }
  }

  private var firstProviderField: Field {
    switch provider {
    case "atlassian": return .username
    case "figma": return .figmaFiles
    default: return .server
    }
  }

  private var tokenGuidance: String {
    switch provider {
    case "atlassian": return "Atlassian 계정의 API 토큰을 입력해 주세요."
    case "figma": return "file_comments:read, current_user:read 권한이 있는 Figma 개인 액세스 토큰을 입력해 주세요."
    default: return "GitLab API 접근 권한이 있는 개인 액세스 토큰을 입력해 주세요."
    }
  }

  private func formLabel(_ text: String, topSpacing: CGFloat = 10) -> some View {
    Text(text).font(.system(size: 10, weight: .semibold)).padding(.top, topSpacing).padding(.bottom, 4)
  }

  private func dismiss() {
    guard !connection.isSubmitting else { return }
    connection.clearCredentials()
    isPresented = false
  }

  private func connect() {
    Task { @MainActor in
      if await connection.submit(draft) { isPresented = false }
      else { focusedField = .token }
    }
  }

}

/// Native popup behavior is retained while its closed field uses the product style.
struct FormSelection: NSViewRepresentable {
  let label: String
  @Binding var selection: String
  let options: [(String, String)]
  @Environment(\.isEnabled) private var isEnabled

  func makeCoordinator() -> Coordinator { Coordinator(selection: $selection) }
  func makeNSView(context: Context) -> ProductPopupButton {
    let button = ProductPopupButton(frame: .zero, pullsDown: false)
    button.target = context.coordinator
    button.action = #selector(Coordinator.select(_:))
    button.setContentHuggingPriority(.defaultLow, for: .horizontal)
    button.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    return button
  }
  func updateNSView(_ button: ProductPopupButton, context: Context) {
    context.coordinator.selection = $selection
    let currentOptions = button.itemArray.map { ($0.representedObject as? String ?? "", $0.title) }
    if currentOptions.map({ $0.0 }) != options.map({ $0.0 })
      || currentOptions.map({ $0.1 }) != options.map({ $0.1 })
    {
      button.removeAllItems()
      for (value, title) in options {
        button.addItem(withTitle: title)
        button.lastItem?.representedObject = value
      }
    }
    if let index = options.firstIndex(where: { $0.0 == selection }) { button.selectItem(at: index) }
    button.isEnabled = isEnabled
    button.setAccessibilityLabel(label)
    button.setAccessibilityValue(button.titleOfSelectedItem ?? "")
    button.needsDisplay = true
  }
  final class Coordinator: NSObject {
    var selection: Binding<String>
    init(selection: Binding<String>) { self.selection = selection }
    @objc func select(_ sender: NSPopUpButton) {
      if let value = sender.selectedItem?.representedObject as? String { selection.wrappedValue = value }
    }
  }
}

final class ProductPopupButton: NSPopUpButton {
  override var isFlipped: Bool { true }
  override var intrinsicContentSize: NSSize { NSSize(width: NSView.noIntrinsicMetric, height: 18) }
  override func draw(_ dirtyRect: NSRect) {
    let shape = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 5, yRadius: 5)
    NSColor(AppTheme.surface).setFill()
    shape.fill()
    NSColor(AppTheme.lineStrong).setStroke()
    shape.lineWidth = 1
    shape.stroke()
    let paragraph = NSMutableParagraphStyle()
    paragraph.lineBreakMode = .byTruncatingTail
    ((titleOfSelectedItem ?? "") as NSString).draw(
      in: NSRect(x: 8, y: (bounds.height - 14) / 2, width: max(0, bounds.width - 30), height: 14),
      withAttributes: [
        .font: NSFont.systemFont(ofSize: 11),
        .foregroundColor: NSColor(AppTheme.text).withAlphaComponent(isEnabled ? 1 : 0.55),
        .paragraphStyle: paragraph,
      ])
    let arrow = NSBezierPath()
    arrow.move(to: NSPoint(x: bounds.maxX - 15, y: bounds.midY - 2))
    arrow.line(to: NSPoint(x: bounds.maxX - 12, y: bounds.midY + 1))
    arrow.line(to: NSPoint(x: bounds.maxX - 9, y: bounds.midY - 2))
    arrow.lineWidth = 1
    NSColor(AppTheme.muted).setStroke()
    arrow.stroke()
  }
  override var focusRingMaskBounds: NSRect { bounds }
  override func drawFocusRingMask() {
    NSBezierPath(roundedRect: bounds, xRadius: 5, yRadius: 5).fill()
  }
}
