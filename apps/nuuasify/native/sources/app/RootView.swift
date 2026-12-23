import AppKit
import SwiftUI

public struct RootView: View {
  @ObservedObject var store: AppStore
  private let updates: AppUpdateStore?
  @State private var showingAccountDialog = false
  @State private var accountConnectionDraft = AccountConnectionDraft()
  @State private var searchOpen = false
  @State private var showingReadSyncDetails = false
  @StateObject private var inboxScroll = NativeScrollPosition()
  @StateObject private var workScroll = NativeScrollPosition()
  @StateObject private var accountScroll = NativeScrollPosition()
  @StateObject private var settingsScroll = NativeScrollPosition()
  @FocusState private var searchFocused: Bool
  @FocusState private var navigationFocused: AppPage?
  public init(store: AppStore) { self.init(store: store, updates: nil) }

  init(store: AppStore, updates: AppUpdateStore?) {
    self.store = store
    self.updates = updates
  }
  public var body: some View {
    let readSyncAccounts = store.page == .inbox ? store.session.accounts.filter(\.needsReadSyncAttention) : []
    let hasReadSyncIssues = !readSyncAccounts.isEmpty
    ZStack {
      HStack(spacing: 0) {
        sidebar
        VStack(spacing: 0) {
          header
          if store.page == .inbox && !store.session.accounts.isEmpty { InboxToolbar(store: store) }
          if searchOpen && [.inbox, .work].contains(store.page) { search }
          if !store.session.online {
            ConnectionNoticeView(title: "인터넷 연결이 끊겼어요",
              message: "마지막으로 가져온 내용을 보여드리고 있어요.\nWi-Fi나 인터넷 연결을 확인해 주세요. 연결되면 자동으로 동기화해요.",
              icon: "wifi.slash") { EmptyView() }
              .padding(.horizontal, 12).padding(.vertical, 8)
          }
          ReadFailureNotice(store: store)
          if !store.operations.error.isEmpty && store.operations.error != store.inbox.failedReadRecovery?.message {
            VStack(alignment: .leading, spacing: 5) {
              HStack(spacing: 0) {
                NoticeView(text: store.operations.error, isError: true)
                Button { store.operations.error = "" } label: { AppIcon(name: "close", size: 12) }
                  .buttonStyle(AppButtonStyle(.icon)).accessibilityLabel("오류 안내 닫기")
              }
              if store.page == .inbox && !store.session.isDemo && !store.session.connectedAccounts.isEmpty {
                Button { Task { await store.reloadNotificationsAfterError() } } label: {
                  HStack(spacing: 5) {
                    RefreshIcon(isRefreshing: store.isReloadingNotificationsAfterError)
                    Text(store.isReloadingNotificationsAfterError ? "불러오는 중…" : "알림 다시 불러오기")
                  }
                }.buttonStyle(AppButtonStyle(.secondary))
                  .disabled(!store.canReloadNotificationsAfterError)
                  .accessibilityIdentifier("inbox-error-reload")
                  .accessibilityLabel(store.isReloadingNotificationsAfterError ? "불러오는 중" : "알림 다시 불러오기")
                  .accessibilityValue(store.isReloadingNotificationsAfterError ? "진행 중" : "")
                  .padding(.horizontal, 8).padding(.bottom, 5)
              }
              if store.operations.error.contains("Atlassian") && store.session.online {
                AccountRecoveryLinks(tokenPage: AccountRecovery.needsCredentialReview(error: store.operations.error)
                  ? AccountRecovery.tokenPage(provider: "atlassian", baseURL: "") : nil,
                  openURL: store.operations.openURL).padding(.horizontal, 8).padding(.bottom, 5)
              }
            }
          }
          Group {
            switch store.page {
            case .inbox: InboxView(store: store, scrollPosition: inboxScroll, connect: { showingAccountDialog = true })
            case .work: WorkView(store: store, scrollPosition: workScroll)
            case .filters: FiltersView(store: store)
            case .accounts: AccountView(store: store, scrollPosition: accountScroll, connect: { showingAccountDialog = true })
            case .settings: SettingsView(store: store, scrollPosition: settingsScroll, updates: updates)
            }
          }.frame(maxWidth: .infinity, maxHeight: .infinity)
            .overlay(alignment: .bottomTrailing) {
              if showingReadSyncDetails && hasReadSyncIssues {
                InboxReadSyncDetails(accounts: readSyncAccounts, online: store.session.online,
                  isRetrying: store.isRetrying,
                  close: { showingReadSyncDetails = false },
                  retry: { account in Task { await store.retryAccount(account) } })
                  .padding(8)
              }
            }
          footer(hasReadSyncIssues: hasReadSyncIssues)
        }.background(AppTheme.canvas)
      }.disabled(showingAccountDialog).accessibilityHidden(showingAccountDialog)
      if !store.operations.message.isEmpty {
        VStack { Spacer(); Text(store.operations.message).font(.system(size: 10)).foregroundColor(.white)
          .padding(9).background(AppTheme.text.opacity(0.8)).cornerRadius(6).padding(.bottom, 38) }
          .allowsHitTesting(false)
      }
      if showingAccountDialog {
        Color.black.opacity(0.5).ignoresSafeArea()
        AddAccountView(store: store, isPresented: $showingAccountDialog, draft: $accountConnectionDraft)
      }
    }.font(.system(size: 12)).foregroundColor(AppTheme.text)
      .frame(maxWidth: .infinity, maxHeight: .infinity).background(AppTheme.canvas)
      .preferredColorScheme(.light)
      .accentColor(AppTheme.brand)
      .onChange(of: showingAccountDialog) { store.operations.dialogChanged($0) }
      .onChange(of: hasReadSyncIssues) { hasIssues in
        if !hasIssues { showingReadSyncDetails = false }
      }
      .onChange(of: navigationFocused) { page in
        if page == .work { store.work.prefetchWork() }
      }
      .onReceive(NotificationCenter.default.publisher(for: .nativePresentation)) { event in
        switch event.object as? String {
        case "account-dialog": showingAccountDialog = true
        case "search": searchOpen.toggle(); searchFocused = searchOpen
        case "demo": store.startDemo()
        case "end-demo": store.endDemo()
        default: break
        }
      }
      .background(InboxKeyboardHandler(store: store, enabled: !showingAccountDialog))
      .background(Button("") {
        guard [.inbox, .work].contains(store.page), !showingAccountDialog else { return }
        searchOpen = true; searchFocused = true
      }.keyboardShortcut("f", modifiers: .command).hidden().accessibilityHidden(true))
  }
  private var sidebar: some View {
    VStack(spacing: 5) {
      Button { store.selectPage(.inbox) } label: {
        AppIcon(name: "logo", size: 26).frame(width: 34, height: 34)
      }.buttonStyle(.plain).foregroundColor(.white).accessibilityLabel("nuuasify 홈").padding(.bottom, 7)
      navigation(.inbox, icon: "bell")
      navigation(.work, icon: "work")
      navigation(.filters, icon: "filter")
      Spacer(minLength: 0)
      Button { Task { await store.refresh() } } label: {
        RefreshIcon(isRefreshing: store.isRefreshing).frame(width: 32, height: 32)
      }.buttonStyle(.plain).accessibilityLabel("새로고침").help("새로고침")
        .keyboardShortcut("r", modifiers: .command)
        .disabled(store.isRefreshing)
        .accessibilityValue(store.isRefreshing ? "새로고침 중" : "")
      navigation(.accounts, icon: "accounts")
      navigation(.settings, icon: "settings")
    }.padding(.vertical, 9).frame(width: 46).foregroundColor(.white.opacity(0.8)).background(AppTheme.brand)
  }
  private func navigation(_ page: AppPage, icon: String) -> some View {
    Button { store.selectPage(page) } label: {
      AppIcon(name: icon).frame(width: 32, height: 32)
        .foregroundColor(store.page == page ? AppTheme.brand : .white.opacity(0.8))
        .background(store.page == page ? AppTheme.surface : .clear).cornerRadius(5)
    }.buttonStyle(.plain).accessibilityLabel(page.title).help(page.title)
      .accessibilityAddTraits(store.page == page ? .isSelected : [])
      .focused($navigationFocused, equals: page)
      .onHover { hovering in if hovering && page == .work { store.work.prefetchWork() } }
  }
  private var header: some View {
    HStack(spacing: 7) {
      Text(store.page.title).font(.system(size: 13, weight: .semibold))
      if store.page == .inbox && !store.session.accounts.isEmpty {
        if store.inbox.isInitialInboxLoading {
          SkeletonBlock().frame(width: 22, height: 14).accessibilityLabel("알림을 가져오고 있어요")
        } else {
          Text(store.inbox.unreadCountLabel).font(.system(size: 10, weight: .semibold))
            .padding(.horizontal, 5).padding(.vertical, 2).background(AppTheme.brandSoft).cornerRadius(4)
            .accessibilityLabel(store.inbox.unreadCountAccessibilityLabel)
        }
      }
      if store.session.isDemo {
        Text("DEMO").font(.system(size: 8)).tracking(0.7).foregroundColor(AppTheme.warningLabel)
          .padding(.horizontal, 5).padding(.vertical, 3).background(AppTheme.warningSoft).cornerRadius(3)
      }
      Spacer()
      if [.inbox, .work].contains(store.page) {
        Button { searchOpen.toggle(); searchFocused = searchOpen } label: { AppIcon(name: "search", size: 15) }
          .buttonStyle(AppButtonStyle(.icon)).accessibilityLabel("검색").accessibilityValue(searchOpen ? "펼쳐짐" : "접힘")
      }
      Button { Task { await store.operations.hideWindow() } } label: { AppIcon(name: "close", size: 15) }
        .buttonStyle(AppButtonStyle(.icon)).accessibilityLabel("창 숨기기")
    }.padding(.horizontal, 14).frame(height: 46)
      .overlay(AppTheme.line.frame(height: 1), alignment: .bottom)
  }
  private var search: some View {
    HStack(spacing: 0) {
      TextField(store.page == .work ? "티켓, 담당자, MR 검색" : "알림, 문서, 프로젝트 검색", text: $store.query)
        .textFieldStyle(.plain).focused($searchFocused).padding(.leading, 9).padding(.vertical, 8).accessibilityLabel("검색어")
      Button {
        // The field editor owns marked text before SwiftUI receives the query.
        if searchFocused, let editor = NSApp.keyWindow?.firstResponder as? NSTextView, editor.isFieldEditor {
          editor.insertText("", replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
        }
        store.query = ""
        searchFocused = true
      } label: { AppIcon(name: "close", size: 12) }
        .buttonStyle(AppButtonStyle(.icon)).accessibilityLabel("검색어 지우기")
    }.background(AppTheme.surface).cornerRadius(5)
      .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(AppTheme.lineStrong, lineWidth: 1))
      .padding(.horizontal, 12).padding(.vertical, 8)
      .overlay(AppTheme.line.frame(height: 1), alignment: .bottom)
  }
  private func footer(hasReadSyncIssues: Bool) -> some View {
    HStack(spacing: 5) {
      Circle().fill(store.inbox.connectionDotStatus == .connected ? AppTheme.completed
        : store.inbox.connectionDotStatus == .error ? AppTheme.warning : AppTheme.controlOff)
        .frame(width: 5, height: 5).accessibilityHidden(true)
      Text(connectionSyncLabel(accounts: store.session.accounts, online: store.session.online, isDemo: store.session.isDemo)).lineLimit(1)
      Spacer(minLength: 0)
      if hasReadSyncIssues {
        Button { showingReadSyncDetails.toggle() } label: {
          Label("읽음 동기화", systemImage: "arrow.clockwise")
            .labelStyle(.titleAndIcon).lineLimit(1)
            .foregroundColor(AppTheme.brand)
            .padding(.horizontal, 6)
            .frame(height: 24)
            .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: 4))
            .overlay {
              if showingReadSyncDetails {
                RoundedRectangle(cornerRadius: 4)
                  .strokeBorder(AppTheme.lineStrong)
                  .allowsHitTesting(false)
              }
            }
            .contentShape(Rectangle())
        }.buttonStyle(.plain)
          .accessibilityValue(showingReadSyncDetails ? "펼쳐짐" : "접힘")
          .accessibilityHint("서버에 반영하지 못한 읽음 변경을 확인해요")
      }
      if store.page == .inbox, !store.session.isDemo, let updates {
        InboxUpdateAction(store: updates)
      }
      if store.session.isDemo {
        Button("데모 끝내기") { store.endDemo() }.buttonStyle(.plain).foregroundColor(AppTheme.brand)
      } else {
        Text("Esc").font(.system(size: 8)).padding(.horizontal, 3).padding(.vertical, 1)
          .overlay(RoundedRectangle(cornerRadius: 3).strokeBorder(AppTheme.lineStrong, lineWidth: 1))
        Text("숨기기")
      }
    }.font(.system(size: 9)).foregroundColor(AppTheme.muted).padding(.horizontal, 11)
      .frame(height: 28).overlay(AppTheme.line.frame(height: 1), alignment: .top)
  }
}

private struct InboxUpdateAction: View {
  @ObservedObject var store: AppUpdateStore

  var body: some View {
    switch store.state {
    case .available(let version):
      Button(action: store.install) {
        Label("업데이트", systemImage: "arrow.down.circle")
          .lineLimit(1)
          .foregroundColor(AppTheme.brand)
          .padding(.horizontal, 6)
          .frame(height: 24)
          .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: 4))
          .contentShape(Rectangle())
      }.buttonStyle(.plain)
        .accessibilityLabel("업데이트 버전 \(version) 설치")
        .help("업데이트 버전 \(version) 설치")
    case .installing:
      ProgressView().controlSize(.small).accessibilityLabel("업데이트 진행 중")
    default:
      EmptyView()
    }
  }
}
