import AppKit
import SwiftUI

public struct RootView: View {
  @ObservedObject var store: AppStore
  @State private var showingAccountDialog = false
  @State private var accountConnectionDraft = AccountConnectionDraft()
  @State private var searchOpen = false
  @StateObject private var inboxScroll = NativeScrollPosition()
  @StateObject private var workScroll = NativeScrollPosition()
  @StateObject private var accountScroll = NativeScrollPosition()
  @StateObject private var settingsScroll = NativeScrollPosition()
  @FocusState private var searchFocused: Bool
  @FocusState private var navigationFocused: AppPage?
  public init(store: AppStore) { self.store = store }
  public var body: some View {
    ZStack {
      HStack(spacing: 0) {
        sidebar
        VStack(spacing: 0) {
          header
          if store.page == .inbox && !store.session.accounts.isEmpty { InboxToolbar(store: store) }
          if searchOpen && [.inbox, .work].contains(store.page) { search }
          if !store.session.online { NoticeView(text: "오프라인이에요. 마지막으로 가져온 내용을 표시합니다.") }
          if !store.operations.error.isEmpty {
            HStack(spacing: 0) {
              NoticeView(text: store.operations.error, isError: true)
              Button { store.operations.error = "" } label: { AppIcon(name: "close", size: 12) }
                .buttonStyle(AppButtonStyle(.icon)).accessibilityLabel("오류 안내 닫기")
            }
          }
          Group {
            switch store.page {
            case .inbox: InboxView(store: store, scrollPosition: inboxScroll, connect: { showingAccountDialog = true })
            case .work: WorkView(store: store, scrollPosition: workScroll)
            case .filters: FiltersView(store: store)
            case .accounts: AccountView(store: store, scrollPosition: accountScroll, connect: { showingAccountDialog = true })
            case .settings: SettingsView(store: store, scrollPosition: settingsScroll)
            }
          }.frame(maxWidth: .infinity, maxHeight: .infinity)
          footer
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
          Text("\(store.inbox.unreadCount)").font(.system(size: 10, weight: .semibold))
            .padding(.horizontal, 5).padding(.vertical, 2).background(AppTheme.brandSoft).cornerRadius(4)
            .accessibilityLabel("읽지 않은 알림 \(store.inbox.unreadCount)개")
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
      Button { store.query = ""; searchFocused = true } label: { AppIcon(name: "close", size: 12) }
        .buttonStyle(AppButtonStyle(.icon)).opacity(store.query.isEmpty ? 0 : 1)
        .disabled(store.query.isEmpty).accessibilityLabel("검색어 지우기")
    }.background(AppTheme.surface).cornerRadius(5)
      .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(AppTheme.lineStrong, lineWidth: 1))
      .padding(.horizontal, 12).padding(.vertical, 8)
      .overlay(AppTheme.line.frame(height: 1), alignment: .bottom)
  }
  private var footer: some View {
    HStack(spacing: 5) {
      Circle().fill(store.inbox.connectionDotStatus == .connected ? AppTheme.completed
        : store.inbox.connectionDotStatus == .error ? AppTheme.warning : AppTheme.controlOff)
        .frame(width: 5, height: 5).accessibilityHidden(true)
      Text(connectionSyncLabel(accounts: store.session.accounts, online: store.session.online, isDemo: store.session.isDemo)).lineLimit(1)
      Spacer(minLength: 0)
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

extension Notification.Name {
  static let nativeCancelDialog = Notification.Name("nuuasify.cancelDialog")
}
struct NoticeView: View {
  let text: String
  var isError = false
  var body: some View {
    Text(text).font(.system(size: 10)).foregroundColor(isError ? AppTheme.error : AppTheme.muted)
      .frame(maxWidth: .infinity, alignment: .leading).padding(8)
      .background(isError ? AppTheme.errorSoft : AppTheme.warningSoft).textSelection(.enabled).accessibilityLabel(text)
  }
}
struct EmptyStateView: View {
  let title: String
  let description: String
  var body: some View {
    VStack(spacing: 8) {
      AppIcon(name: "check", size: 26).foregroundColor(AppTheme.muted).padding(.bottom, 4)
      Text(title).font(.system(size: 12, weight: .semibold))
      Text(description).font(.system(size: 10)).foregroundColor(AppTheme.muted).multilineTextAlignment(.center)
    }.padding(30).frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}
struct FiltersView: View {
  @ObservedObject var store: AppStore
  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("제품 필터").font(.system(size: 11, weight: .semibold))
      Text("선택하지 않으면 모든 제품을 표시합니다.").font(.system(size: 10)).foregroundColor(AppTheme.muted)
      ForEach(store.inbox.availableProducts, id: \.self) { product in
        Toggle(isOn: Binding(get: { store.inbox.selectedProducts.contains(product) }, set: { selected in
          store.inbox.setProduct(product, selected: selected)
        })) { HStack(spacing: 7) { ProductIcon(product: product); Text(productName(product)) } }
          .toggleStyle(.checkbox).font(.system(size: 11))
      }
      HStack(spacing: 0) {
        Button("목록 보기") { store.selectPage(.inbox) }.buttonStyle(AppButtonStyle(.secondary))
        Button("초기화") { store.inbox.resetProducts() }.buttonStyle(AppButtonStyle(.text))
      }
      Spacer()
    }.padding(.horizontal, 17).padding(.vertical, 15).frame(maxWidth: .infinity, alignment: .leading)
  }
}
struct InboxToolbar: View {
  @ObservedObject var store: AppStore
  var body: some View {
        HStack {
          AppSegmentedControl(options: [("all", "전체"), ("unread", "미읽음")], selection: Binding(
            get: { store.inbox.unreadOnly ? "unread" : "all" }, set: { store.inbox.setInboxMode($0 == "unread") }))
            .frame(width: 120).accessibilityLabel("알림 보기")
          Spacer()
          Button { Task { await store.inbox.markAllRead() } } label: {
            HStack(spacing: 5) { AppIcon(name: "mark-read", size: 14); Text("전체 읽음") }
              .font(.system(size: 11)).foregroundColor(AppTheme.muted).padding(6)
          }.buttonStyle(.plain).disabled(store.inbox.isInitialInboxLoading || store.inbox.unreadCount == 0 || store.inbox.isMarkingAllRead)
            .accessibilityLabel("불러온 알림 전체 읽음")
        }.padding(.horizontal, 14).padding(.top, 9).padding(.bottom, 10)
  }
}
struct InboxView: View {
  @ObservedObject var store: AppStore
  @ObservedObject var scrollPosition: NativeScrollPosition
  let connect: () -> Void
  @StateObject private var exits = InboxExitPresentation()
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  var body: some View {
    let rows = store.inbox.rows
    let exitInput = InboxExitInput(rows: rows, notifications: store.inbox.notifications,
      context: JSONValue.array([
        .number(Double(store.session.accountGeneration)), .bool(store.session.isDemo),
        .bool(store.inbox.unreadOnly), .string(store.inbox.product), .string(store.inbox.accountFilter),
        .string(store.query), .array(store.inbox.selectedProducts.sorted().map(JSONValue.string)),
        .array(store.inbox.collapsedProducts.sorted().map(JSONValue.string)),
        .array(store.inbox.expandedBundleIDs.sorted().map(JSONValue.string)),
      ]).pretty)
    VStack(spacing: 0) {
      if store.inbox.inboxPresentationStatus == .welcome {
        VStack(spacing: 0) {
          AppIcon(name: "logo", size: 26).frame(width: 44, height: 44).background(AppTheme.brandSoft).cornerRadius(13).padding(.bottom, 12)
          Text("업무 알림, 한곳에서.").font(.system(size: 18, weight: .semibold)).padding(.bottom, 7)
          Text("Jira와 Confluence, GitLab의 새 소식을\n작은 메뉴바 인박스에 모아보세요.").font(.system(size: 11)).lineSpacing(5)
            .foregroundColor(AppTheme.muted).multilineTextAlignment(.center).padding(.bottom, 18)
          Button("계정 연결하기", action: connect).buttonStyle(AppButtonStyle(.primary))
          Button { store.startDemo() } label: {
            HStack(spacing: 3) { Text("샘플 알림으로 둘러보기"); AppIcon(name: "arrow", size: 12) }
          }.buttonStyle(AppButtonStyle(.text))
          Text("Jira   Confluence   GitLab").font(.system(size: 9)).foregroundColor(AppTheme.muted).padding(.top, 14)
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        ScrollViewReader { reader in
          NativeScrollView(position: scrollPosition) {
            InboxExitRows(input: exitInput, position: scrollPosition, presentation: exits, header: { hasNoRows in
              if store.session.isDemo {
                Text("샘플 알림이에요. 실제 서비스에 연결되어 있지 않습니다.")
                  .font(.system(size: 9)).foregroundColor(AppTheme.warningLabel)
                  .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.vertical, 6)
                  .background(AppTheme.warningSoft)
              }
              ForEach(store.session.accounts.filter { !$0.error.isEmpty }) { account in AccountErrorView(store: store, account: account) }
              if store.inbox.inboxPresentationStatus == .loading {
                LoadingSkeletonView(kind: .inbox)
              } else if store.inbox.inboxPresentationStatus == .empty && hasNoRows {
                EmptyStateView(title: store.inbox.hasInboxFilters ? "일치하는 알림이 없어요" : "모두 확인했어요",
                  description: store.inbox.hasInboxFilters ? "검색어나 제품 필터를 바꿔보세요." : "새 알림이 오면 여기에 모아둘게요.").frame(minHeight: 210)
              }
            }, content: { index, row, bundlePosition in
                switch row {
                case .productHeader(let product, let count): InboxProductHeader(store: store, product: product, count: count, isFirst: index == 0)
                case .accountHeader(_, let account):
                  HStack(spacing: 7) { Text(account.name).fontWeight(.semibold); Text(account.host).foregroundColor(AppTheme.muted).lineLimit(1); Spacer() }
                    .font(.system(size: 10)).padding(.horizontal, 12).frame(height: 34).background(AppTheme.surfaceLight)
                case .bundleHeader(let bundle): InboxBundleHeader(store: store, bundle: bundle)
                case .notification(let item): NotificationRow(store: store, item: item, bundlePosition: bundlePosition)
                }
            }, footer: {
              ForEach(store.inbox.olderAccounts) { account in
                let isLoading = store.inbox.isLoadingOlder(account)
                let error = account.raw["olderError"].string
                VStack(spacing: 5) {
                  Button(isLoading ? "불러오는 중…" : error.isEmpty ? "이전 알림 더 보기" : "이전 알림 다시 불러오기") {
                    Task { await store.inbox.loadOlder(account) }
                  }.buttonStyle(AppButtonStyle(.secondary)).disabled(isLoading)
                  Text("\(account.serviceName), \(account.name)").font(.system(size: 9)).foregroundColor(AppTheme.muted)
                  if !error.isEmpty { NoticeView(text: error, isError: true) }
                }.frame(maxWidth: .infinity).padding(12)
              }
            })
          }.onChange(of: store.inbox.focusedNotificationID) { id in if let id = id { reader.scrollTo(id) } }
            .onChange(of: store.inbox.inboxNavigationRevision) { _ in
              DispatchQueue.main.async { if let id = store.inbox.focusedNotificationID { reader.scrollTo(id) } }
            }
        }
      }
    }.onAppear { exits.reconcile(exitInput, viewportHeight: scrollPosition.viewportHeight, reduceMotion: reduceMotion) }
      .onChange(of: exitInput) { input in
        exits.reconcile(input, viewportHeight: scrollPosition.viewportHeight, reduceMotion: reduceMotion)
      }
      .onChange(of: reduceMotion) { reduced in
        exits.reconcile(exitInput, viewportHeight: scrollPosition.viewportHeight, reduceMotion: reduced)
      }
      .onDisappear { exits.cancel() }
  }
}
struct AccountErrorView: View {
  @ObservedObject var store: AppStore
  let account: ConnectedAccount
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text("\(account.serviceName), \(account.name)").font(.system(size: 10, weight: .semibold))
      Text(account.error).font(.system(size: 10)).textSelection(.enabled)
      Button(store.isRetrying(account) ? "연결 중…" : "다시 연결") {
        Task { await store.retryAccount(account) }
      }.buttonStyle(AppButtonStyle(.secondary)).disabled(!store.canRetry(account))
    }.padding(12).frame(maxWidth: .infinity, alignment: .leading).background(AppTheme.warningSoft)
  }
}
struct InboxProductHeader: View {
  @ObservedObject var store: AppStore
  let product: String
  let count: Int
  var isFirst = true
  var body: some View {
    let expanded = !store.inbox.collapsedProducts.contains(product)
    Button {
      store.inbox.toggleProduct(product)
    } label: {
      HStack(spacing: 6) {
        ProductIcon(product: product)
        Text(productName(product)).font(.system(size: 11, weight: .semibold))
        Text("\(count)").font(.system(size: 9, weight: .medium)).foregroundColor(AppTheme.muted)
          .padding(.horizontal, 4).padding(.vertical, 1).background(AppTheme.line).cornerRadius(3)
        Spacer(); AppIcon(name: "chevron", size: 12).rotationEffect(.degrees(expanded ? 90 : 0))
      }.padding(.horizontal, 12).padding(.vertical, 9).background(AppTheme.surfaceLight)
        .overlay(AppTheme.line.frame(height: 1), alignment: .bottom).contentShape(Rectangle())
    }.buttonStyle(.plain).padding(.top, isFirst ? 0 : 6)
      .accessibilityLabel("\(productName(product)) 알림 \(count)개").accessibilityValue(expanded ? "펼쳐짐" : "접힘")
  }
}
private struct BundleChildClip: Shape {
  let position: BundleChildPosition
  func path(in rect: CGRect) -> Path {
    let top: CGFloat = position.first ? 6 : 0
    let bottom: CGFloat = position.last ? 6 : 0
    var path = Path()
    path.move(to: CGPoint(x: top, y: 0))
    path.addLine(to: CGPoint(x: rect.maxX - top, y: 0))
    path.addQuadCurve(to: CGPoint(x: rect.maxX, y: top), control: CGPoint(x: rect.maxX, y: 0))
    path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - bottom))
    path.addQuadCurve(to: CGPoint(x: rect.maxX - bottom, y: rect.maxY), control: CGPoint(x: rect.maxX, y: rect.maxY))
    path.addLine(to: CGPoint(x: bottom, y: rect.maxY))
    path.addQuadCurve(to: CGPoint(x: 0, y: rect.maxY - bottom), control: CGPoint(x: 0, y: rect.maxY))
    path.addLine(to: CGPoint(x: 0, y: top))
    path.addQuadCurve(to: CGPoint(x: top, y: 0), control: .zero)
    path.closeSubpath()
    return path
  }
}
private struct NotificationRow: View {
  @ObservedObject var store: AppStore
  let item: InboxNotification
  var bundlePosition: BundleChildPosition? = nil
  @State private var hovered = false
  var body: some View {
    HStack(alignment: .top, spacing: 9) {
      ProductIcon(product: item.product, size: 17).padding(.top, 2)
      Button {
        let background = NSEvent.modifierFlags.contains(.command)
        Task { await store.inbox.open(item, background: background) }
      } label: {
        VStack(alignment: .leading, spacing: 3) {
          NotificationTitle(item: item).font(.system(size: 11, weight: .medium)).foregroundColor(item.isRead ? AppTheme.muted : AppTheme.text)
            .lineSpacing(3).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
          Text(item.description).font(.system(size: 9)).foregroundColor(AppTheme.muted).lineLimit(1)
          if item.destination != item.url { Text("최근 수정 보기").font(.system(size: 9)).foregroundColor(AppTheme.muted) }
        }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
      }.buttonStyle(.plain).help("알림 열기, Command 클릭으로 창 유지")
      VStack(spacing: 4) {
        Text(parsedNotificationDate(item.timestamp).map { relativeTime($0) } ?? "").font(.system(size: 8)).foregroundColor(AppTheme.muted).lineLimit(1)
        if item.destination != item.url {
          Button("원문 보기") { Task { await store.inbox.open(item, original: true) } }.buttonStyle(.plain).font(.system(size: 9)).foregroundColor(AppTheme.muted)
        }
        Button { Task { await store.inbox.markRead([item], read: !item.isRead) } } label: {
          AppIcon(name: item.isRead ? (!store.session.isDemo && item.product == "gitlab" ? "check" : "undo") : "mark-read", size: 15).foregroundColor(AppTheme.muted).frame(width: 24, height: 24)
            .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(AppTheme.line, lineWidth: 1))
        }.buttonStyle(.plain).accessibilityLabel(!store.inbox.canToggleRead(item) ? "GitLab 완료 항목"
          : item.isRead ? "읽지 않음으로 표시" : "읽음으로 표시")
          .disabled(!store.inbox.canToggleRead(item))
      }.frame(minWidth: 23)
    }.padding(.leading, bundlePosition == nil ? 12 : 10).padding(.trailing, 12).padding(.vertical, 10)
      .background(hovered || store.inbox.focusedNotificationID == item.id ? AppTheme.brandSoft
        : item.isRead ? (bundlePosition == nil ? AppTheme.canvas : AppTheme.surfaceLight) : AppTheme.brandTint)
      .overlay(alignment: .bottom) { if bundlePosition?.last != true { AppTheme.line.frame(height: 1) } }
      .overlay(alignment: .leading) { if !item.isRead && bundlePosition == nil { AppTheme.brand.frame(width: 2) } }
      .clipShape(BundleChildClip(position: bundlePosition ?? BundleChildPosition(first: false, last: false)))
      .padding(.leading, bundlePosition == nil ? 0 : 28).padding(.trailing, bundlePosition == nil ? 0 : 12)
      .padding(.bottom, bundlePosition?.last == true ? 12 : 0)
      .onHover { hovered = $0 }
      .id(item.id).contextMenu {
        Button("열기") { Task { await store.inbox.open(item) } }
        Button("창을 유지하고 열기") { Task { await store.inbox.open(item, background: true) } }
        if item.destination != item.url { Button("원문 열기") { Task { await store.inbox.open(item, original: true) } } }
        Button(item.isRead ? "읽지 않음으로 표시" : "읽음으로 표시") { Task { await store.inbox.markRead([item], read: !item.isRead) } }
          .disabled(!store.inbox.canToggleRead(item))
      }
  }

}
struct InboxBundleHeader: View {
  @ObservedObject var store: AppStore
  let bundle: InboxBundle
  @State private var hovered = false
  var body: some View {
    let expanded = store.inbox.expandedBundleIDs.contains(bundle.id)
    HStack(alignment: .top, spacing: 9) {
      ProductIcon(product: bundle.items.first?.product ?? "jira", size: 17).padding(.top, 2)
      Button {
        store.inbox.toggleBundle(bundle.id)
      } label: {
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 6) { Text(bundle.title).font(.system(size: 11, weight: .semibold)); AppIcon(name: "chevron", size: 11).rotationEffect(.degrees(expanded ? 90 : 0)) }
          Text(bundle.description).font(.system(size: 9)).foregroundColor(AppTheme.muted).lineLimit(1)
          Text(bundle.isRead ? "모두 읽음" : "읽지 않음 \(bundle.items.filter { !$0.isRead }.count)개").font(.system(size: 9)).foregroundColor(AppTheme.muted)
        }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityLabel(bundle.title).accessibilityValue(expanded ? "펼쳐짐" : "접힘")
      VStack(spacing: 4) {
        Text(parsedNotificationDate(bundle.timestamp).map { relativeTime($0) } ?? "")
          .font(.system(size: 8)).foregroundColor(AppTheme.muted).lineLimit(1)
        Button { Task { await store.inbox.markRead(bundle.items, read: !bundle.isRead) } } label: {
          AppIcon(name: bundle.isRead ? "undo" : "mark-read", size: 15).frame(width: 24, height: 24)
            .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(AppTheme.line, lineWidth: 1))
        }.buttonStyle(.plain)
          .accessibilityLabel(bundle.isRead ? "묶음 전체 읽지 않음으로 표시" : "묶음 전체 읽음으로 표시")
      }
    }.padding(.horizontal, 12).padding(.vertical, 10)
      .background(hovered || store.inbox.focusedNotificationID == bundle.id ? AppTheme.brandSoft
        : bundle.isRead ? AppTheme.canvas : AppTheme.brandTint)
      .overlay(AppTheme.line.frame(height: 1), alignment: .bottom)
      .overlay(alignment: .leading) { if !bundle.isRead { AppTheme.brand.frame(width: 2) } }
      .onHover { hovered = $0 }.id(bundle.id)
  }
}
// The monitor belongs to this view/window and never consumes keys from text editing.
struct InboxKeyboardHandler: NSViewRepresentable {
  let store: AppStore
  var enabled = true
  final class Coordinator {
    var monitor: Any?
    var enabled = true
    deinit { if let monitor = monitor { NSEvent.removeMonitor(monitor) } }
  }
  func makeCoordinator() -> Coordinator { Coordinator() }
  func makeNSView(context: Context) -> NSView {
    let view = NSView()
    let coordinator = context.coordinator
    coordinator.enabled = enabled
    context.coordinator.monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) {
      [weak view, weak store, weak coordinator] event in
      guard coordinator?.enabled == true, let window = view?.window, window === event.window,
        !(window.firstResponder is NSTextView),
        let store = store
      else { return event }
      let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
      guard !modifiers.contains(.control), !modifiers.contains(.option) else { return event }
      let key: String
      switch event.keyCode {
      case 125: key = "down"
      case 126: key = "up"
      case 36, 76: key = "enter"
      default: key = event.charactersIgnoringModifiers?.lowercased() ?? ""
      }
      if key == "enter", window.firstResponder is NSButton { return event }
      if modifiers.contains(.command) && key != "enter" { return event }
      return store.inbox.handleInboxKey(key, background: modifiers.contains(.command)) ? nil : event
    }
    return view
  }
  func updateNSView(_ view: NSView, context: Context) { context.coordinator.enabled = enabled }
  static func dismantleNSView(_ view: NSView, coordinator: Coordinator) {
    if let monitor = coordinator.monitor {
      NSEvent.removeMonitor(monitor)
      coordinator.monitor = nil
    }
  }
}
