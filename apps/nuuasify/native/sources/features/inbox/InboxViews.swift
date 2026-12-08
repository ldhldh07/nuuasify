import AppKit
import SwiftUI

struct InboxToolbar: View {
  @ObservedObject var store: AppStore
  var body: some View {
        HStack {
          AppSegmentedControl(options: [("all", "전체"), ("unread", "미읽음")], selection: Binding(
            get: { store.inbox.unreadOnly ? "unread" : "all" }, set: { store.inbox.setInboxMode($0 == "unread") }))
            .frame(width: 120).accessibilityElement(children: .contain).accessibilityLabel("알림 보기")
            .disabled(store.inbox.isInitialInboxLoading)
          Spacer()
          Button { Task { await store.inbox.markAllRead() } } label: {
            HStack(spacing: 5) { AppIcon(name: "mark-read", size: 14); Text("전체 읽음") }
              .font(.system(size: 11)).foregroundColor(AppTheme.muted).padding(6)
          }.buttonStyle(.plain).disabled(store.inbox.isInitialInboxLoading || store.inbox.unreadCount == 0 || store.inbox.isMarkingAllRead)
            .accessibilityLabel("불러온 알림 전체 읽음")
        }.padding(.horizontal, 14).padding(.top, 9).padding(.bottom, 10)
  }
}
struct ReadFailureNotice: View {
  @ObservedObject var store: AppStore
  var body: some View {
    if let recovery = store.inbox.failedReadRecovery {
      VStack(alignment: .leading, spacing: 5) {
        HStack(spacing: 0) {
          NoticeView(text: recovery.message, isError: true)
          Button { store.inbox.dismissFailedRead() } label: { AppIcon(name: "close", size: 12) }
            .buttonStyle(AppButtonStyle(.icon)).accessibilityLabel("읽음 처리 오류 안내 닫기")
        }
        Button { Task { await store.inbox.retryFailedRead() } } label: {
          HStack(spacing: 5) {
            RefreshIcon(isRefreshing: store.inbox.isRetryingFailedRead)
            Text(recovery.retryTitle)
          }
        }.buttonStyle(AppButtonStyle(.secondary))
          .disabled(!store.inbox.canRetryFailedRead)
          .accessibilityIdentifier("inbox-read-retry").accessibilityLabel(recovery.retryTitle)
          .accessibilityValue(store.inbox.isRetryingFailedRead ? "재시도 중" : "")
          .padding(.horizontal, 8).padding(.bottom, 5)
        if recovery.message.contains("Atlassian") && store.session.online {
          AccountRecoveryLinks(tokenPage: AccountRecovery.needsCredentialReview(error: recovery.message)
            ? AccountRecovery.tokenPage(provider: "atlassian", baseURL: "") : nil,
            openURL: store.operations.openURL).padding(.horizontal, 8).padding(.bottom, 5)
        }
      }
    }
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
          // Rebuild the viewport when switching between All and Unread. A reused
          // lazy scroll view can leave the shorter document outside the viewport.
          NativeScrollView(position: scrollPosition) {
            InboxExitRows(input: exitInput, position: scrollPosition, presentation: exits, header: { hasNoRows in
              if store.session.isDemo {
                Text("샘플 알림이에요. 실제 서비스에 연결되어 있지 않습니다.")
                  .font(.system(size: 9)).foregroundColor(AppTheme.warningLabel)
                  .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.vertical, 6)
                  .background(AppTheme.warningSoft)
              }
              ForEach(store.session.accounts.filter { $0.raw["readSyncNeedsAttention"].bool || !$0.raw["readSyncError"].string.isEmpty }) { account in
                let syncError = account.raw["readSyncError"].string
                let pendingCount = Int(account.raw["pendingReadCount"].string) ?? 0
                let message = pendingCount == 0 ? "로컬 대기열을 읽지 못했어요. 기존 데이터는 보존했어요."
                  : syncError.isEmpty ? (store.session.online
                    ? "이 Mac에 변경 \(pendingCount)개를 저장했어요. 서버 반영에 실패해 자동으로 다시 시도합니다."
                    : "이 Mac에 변경 \(pendingCount)개를 저장했어요. 인터넷에 연결되면 자동으로 반영합니다.")
                  : "이 Mac에 변경 \(pendingCount)개를 저장했어요. 계정 문제를 해결한 뒤 다시 시도해 주세요."
                ConnectionNoticeView(title: syncError.isEmpty ? "읽음 상태를 서버에 반영하지 못했어요" : "읽음 상태 동기화가 멈췄어요",
                  message: message,
                  icon: "arrow.clockwise", detail: syncError, isWarning: !syncError.isEmpty) {
                  ConnectionRetryButton(title: "동기화 다시 시도", progressTitle: "연결 중",
                    isRetrying: account.syncing, isEnabled: store.session.online && !account.syncing) {
                    Task { await store.retryAccount(account) }
                  }
                }.padding(.horizontal, 12).padding(.vertical, 6).accessibilityIdentifier("inbox-read-outbox-\(account.id)")
              }
              ForEach(store.session.accounts.filter { !$0.error.isEmpty }) { account in
                AccountErrorView(store: store, account: account).padding(.horizontal, 12).padding(.vertical, 6)
              }
              if store.inbox.inboxPresentationStatus == .loading {
                LoadingSkeletonView(kind: .inbox)
              } else if store.inbox.inboxPresentationStatus == .empty && hasNoRows {
                EmptyStateView(title: store.inbox.emptyStateTitle,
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
              if store.inbox.unreadOnly {
                ForEach(store.inbox.unreadAccounts) { account in
                  let status = store.inbox.unreadStatus(account)
                  ConnectionNoticeView(title: status.title, message: status.detail,
                    icon: status.icon, detail: status.errorDetail, isWarning: status.isWarning) {
                    ConnectionRetryButton(title: "미읽음 다시 확인", progressTitle: "확인 중",
                      isRetrying: status.isChecking, isEnabled: store.inbox.canRetryUnread(account)) {
                      Task { await store.retryAccount(account) }
                    }.accessibilityIdentifier("inbox-unread-retry-\(account.id)")
                  }.frame(maxWidth: .infinity).padding(12)
                }
              } else {
                ForEach(store.inbox.olderAccounts) { account in
                  let isLoading = store.inbox.isLoadingOlder(account)
                  let error = account.raw["olderError"].string
                  VStack(spacing: 5) {
                    Button(isLoading ? "불러오는 중…" : error.isEmpty ? "이전 알림 더 보기" : "이전 알림 다시 불러오기") {
                      Task { await store.inbox.loadOlder(account) }
                    }.buttonStyle(AppButtonStyle(.secondary)).disabled(isLoading)
                      .accessibilityIdentifier("inbox-older-\(account.id)")
                    Text(account.serviceName).font(.system(size: 9)).foregroundColor(AppTheme.muted)
                    if !error.isEmpty { NoticeView(text: error, isError: true) }
                  }.frame(maxWidth: .infinity).padding(12)
                }
              }
            })
          }.id(store.inbox.unreadOnly)
            .onChange(of: store.inbox.focusedNotificationID) { id in if let id = id { reader.scrollTo(id) } }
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
      }.padding(.horizontal, 12).frame(height: InboxProductHeaderLayout.rowHeight).background(AppTheme.surfaceLight)
        .overlay(AppTheme.line.frame(height: 1), alignment: .bottom).contentShape(Rectangle())
    }.buttonStyle(.plain).padding(.top, isFirst ? 0 : InboxProductHeaderLayout.sectionGap)
      .background(AppTheme.canvas)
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
          Text(item.description).font(.system(size: 9)).foregroundColor(AppTheme.muted).lineLimit(1)
          if !item.searchURL.isEmpty {
            Text("Confluence에서 검색").font(.system(size: 9)).foregroundColor(AppTheme.muted)
          } else if item.destination != item.url {
            Text("최근 수정 보기").font(.system(size: 9)).foregroundColor(AppTheme.muted)
          }
        }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
      }.buttonStyle(.plain)
        .accessibilityLabel(item.title)
        .accessibilityValue(item.description)
        .accessibilityHint(item.searchURL.isEmpty ? "알림 열기" : "Confluence에서 검색")
        .help("\(item.title)\n알림 열기, Command 클릭으로 창 유지")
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
        Button(item.searchURL.isEmpty ? "열기" : "Confluence에서 검색") { Task { await store.inbox.open(item) } }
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
        let background = NSEvent.modifierFlags.contains(.command)
        Task { await store.inbox.open(bundle, background: background) }
      } label: {
        VStack(alignment: .leading, spacing: 4) {
          Text(bundle.title).font(.system(size: 11, weight: .semibold))
            .lineLimit(1).truncationMode(.tail)
          Text(bundle.description).font(.system(size: 9)).foregroundColor(AppTheme.muted).lineLimit(1)
          ForEach(Array(bundle.activitySummary.enumerated()), id: \.offset) { _, summary in
            Text(summary).font(.system(size: 9)).foregroundColor(AppTheme.text)
              .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
          }
          Text(bundle.isRead ? "모두 읽음" : "읽지 않음 \(bundle.items.filter { !$0.isRead }.count)개").font(.system(size: 9)).foregroundColor(AppTheme.muted)
        }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityLabel(bundle.title)
        .accessibilityValue(([bundle.description] + bundle.activitySummary
          + [bundle.isRead ? "모두 읽음" : "읽지 않음 \(bundle.items.filter { !$0.isRead }.count)개"]).joined(separator: ", "))
        .help("\(bundle.title)\n묶음 열기, Command 클릭으로 창 유지")
      Button { store.inbox.toggleBundle(bundle.id) } label: {
        AppIcon(name: "chevron", size: 11).rotationEffect(.degrees(expanded ? 90 : 0))
          .frame(width: 24, height: 24).contentShape(Rectangle())
      }.buttonStyle(.plain)
        .accessibilityLabel(expanded ? "알림 묶음 접기" : "알림 묶음 펼치기")
        .accessibilityValue(expanded ? "펼쳐짐" : "접힘")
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
      if ["enter", " "].contains(key), window.firstResponder is NSButton { return event }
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
