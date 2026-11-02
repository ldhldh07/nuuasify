import AppKit
import SwiftUI

public struct RootView: View {
  @ObservedObject var store: AppStore
  @State<Bool> private var showingAccountDialog = false
  @FocusState private var searchFocused: Bool
  public init(store: AppStore) { self.store = store }
  public var body: some View {
    HStack(spacing: 0) {
      VStack(spacing: 12) {
        Text("n˙").font(.system(size: 32, weight: .bold)).padding(.top, 18).accessibilityLabel(
          "nuuasify")
        ForEach(AppPage.allCases) { page in
          Button {
            store.selectPage(page)
          } label: {
            VStack(spacing: 4) {
              Image(systemName: page.icon).font(.system(size: 19))
              Text(page.title).font(.caption)
            }.frame(width: 58, height: 54)
          }.buttonStyle(.plain).background(
            store.page == page ? Color.accentColor.opacity(0.15) : Color.clear
          ).cornerRadius(10).accessibilityLabel(page.title).accessibilityAddTraits(
            store.page == page ? .isSelected : [])
        }
        Spacer()
        Button {
          showingAccountDialog = true
        } label: {
          Image(systemName: "plus.circle").font(.title2)
        }.buttonStyle(.plain).help("계정 연결").accessibilityLabel("계정 연결").padding(.bottom, 18)
      }.frame(width: 76).background(Color(NSColor.controlBackgroundColor))
      Divider()
      VStack(spacing: 0) {
        HStack {
          Text(store.page.title).font(.title2.bold())
          if store.page == .inbox {
            Text("\(store.unreadCount)").font(.headline).foregroundColor(.secondary)
              .accessibilityLabel("읽지 않은 알림 \(store.unreadCount)개")
          }
          Spacer()
          if [.inbox, .work].contains(store.page) {
            Button {
              Task { await store.refresh() }
            } label: {
              Image(systemName: "arrow.clockwise")
            }.help("새로고침").accessibilityLabel("새로고침").keyboardShortcut("r", modifiers: .command)
              .disabled(store.busy.contains("refresh") || store.busy.contains("work"))
          }
        }.padding(18)
        if [.inbox, .work].contains(store.page) {
          HStack {
            Image(systemName: "magnifyingglass").foregroundColor(.secondary)
            TextField(
              store.page == .work ? "티켓, 담당자, MR 검색" : "알림, 문서, 프로젝트 검색", text: $store.query
            ).textFieldStyle(.plain).focused($searchFocused)
            if !store.query.isEmpty {
              Button {
                store.query = ""
              } label: {
                Image(systemName: "xmark.circle.fill")
              }.buttonStyle(.plain).accessibilityLabel("검색어 지우기")
            }
          }.padding(9).background(Color(NSColor.controlBackgroundColor)).cornerRadius(8).padding(
            .horizontal, 18
          ).padding(.bottom, 12)
        }
        if !store.online { NoticeView(text: "오프라인이에요. 마지막으로 가져온 내용을 표시합니다.", isError: false) }
        if !store.error.isEmpty {
          HStack(alignment: .top) {
            NoticeView(text: store.error, isError: true)
            Button {
              store.error = ""
            } label: {
              Image(systemName: "xmark")
            }.buttonStyle(.plain).accessibilityLabel("오류 안내 닫기").padding(8)
          }
        }
        if !store.message.isEmpty { NoticeView(text: store.message, isError: false) }
        Divider()
        Group {
          switch store.page {
          case .inbox: InboxView(store: store, connect: { showingAccountDialog = true })
          case .work: WorkView(store: store)
          case .accounts: AccountView(store: store, connect: { showingAccountDialog = true })
          case .settings: SettingsView(store: store)
          }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }.frame(maxWidth: .infinity, maxHeight: .infinity).background(
      Color(NSColor.windowBackgroundColor)
    )
    .sheet(isPresented: $showingAccountDialog, onDismiss: { store.dialogChanged(false) }) {
      AddAccountView(store: store, isPresented: $showingAccountDialog)
    }
    .onChange(of: showingAccountDialog) { store.dialogChanged($0) }
    .onChange(of: store.query) { _ in if store.page == .work { Task { await store.loadBoard() } } }
    .background(InboxKeyboardHandler(store: store))
    .background(
      Button("") { searchFocused = true }.keyboardShortcut("f", modifiers: .command).hidden()
        .accessibilityHidden(true))
  }
}

struct NoticeView: View {
  let text: String
  var isError = false
  var body: some View {
    Label(text, systemImage: isError ? "exclamationmark.triangle" : "info.circle").font(.callout)
      .foregroundColor(isError ? .red : .secondary).frame(maxWidth: .infinity, alignment: .leading)
      .padding(10).textSelection(.enabled).accessibilityLabel(text)
  }
}
struct EmptyStateView: View {
  let title: String
  let description: String
  var body: some View {
    VStack(spacing: 12) {
      Image(systemName: "tray").font(.largeTitle).foregroundColor(.secondary)
      Text(title).font(.headline)
      Text(description).foregroundColor(.secondary).multilineTextAlignment(.center)
    }.padding(30).frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}
struct InboxView: View {
  @ObservedObject var store: AppStore
  let connect: () -> Void
  var body: some View {
    let accounts = store.accounts
    let notifications = store.visibleNotifications
    let rows = inboxRows(
      notifications: notifications, accounts: accounts,
      collapsedProducts: store.collapsedProducts, expandedBundleIDs: store.expandedBundleIDs)
    VStack(spacing: 0) {
      HStack {
        Picker("알림 범위", selection: $store.unreadOnly) {
          Text("읽지 않음").tag(true)
          Text("전체").tag(false)
        }.pickerStyle(.segmented).frame(maxWidth: 210)
        Spacer()
        Button("모두 읽음") {
          Task { await store.markRead(store.notifications.filter { !$0.isRead }, read: true) }
        }.disabled(store.unreadCount == 0 || store.busy.contains("read"))
      }.padding(12)
      HStack {
        Picker("서비스", selection: $store.product) {
          Text("모든 서비스").tag("all")
          ForEach(["jira", "gitlab", "confluence"], id: \.self) { Text(productName($0)).tag($0) }
        }.frame(maxWidth: .infinity)
        Picker("계정", selection: $store.accountFilter) {
          Text("모든 계정").tag("all")
          ForEach(store.accounts) { Text($0.name).tag($0.id) }
        }.frame(maxWidth: .infinity)
      }.padding(.horizontal, 12).padding(.bottom, 10)
      if !store.loaded {
        ProgressView("알림을 불러오는 중…").frame(maxHeight: .infinity)
      } else if store.accounts.isEmpty {
        VStack {
          EmptyStateView(title: "업무 알림을 한곳에서", description: "Jira, Confluence, GitLab 계정을 연결하세요.")
          Button("계정 연결", action: connect).keyboardShortcut(.defaultAction).padding(.bottom, 40)
        }
      } else {
        ScrollViewReader { reader in
          ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
              ForEach(store.accounts.filter { !$0.error.isEmpty }) { account in
                AccountErrorView(store: store, account: account)
              }
              if store.visibleNotifications.isEmpty {
                EmptyStateView(
                  title: store.query.isEmpty ? "표시할 알림이 없어요" : "검색 결과가 없어요",
                  description: store.accounts.contains(where: { !$0.error.isEmpty })
                    ? "위의 연결 안내를 확인해 주세요."
                    : store.unreadOnly ? "읽지 않은 알림이 여기에 모여요." : "새 알림이 들어오면 여기에 표시합니다.")
              }
              ForEach(rows) { row in
                switch row {
                case .productHeader(let product, let count):
                  InboxProductHeader(store: store, product: product, count: count)
                case .accountHeader(_, let account):
                  Text("\(account.name)  \(account.host)").font(.caption).foregroundColor(
                    .secondary
                  )
                  .padding(.top, 6)
                case .bundleHeader(let bundle):
                  InboxBundleHeader(store: store, bundle: bundle)
                case .notification(let item):
                  NotificationRow(store: store, item: item)
                }
              }
              ForEach(store.accounts.filter(\.hasOlder)) { account in
                VStack(alignment: .leading) {
                  Button(
                    account.raw["loadingOlder"].bool
                      ? "불러오는 중…" : "\(account.serviceName), \(account.name) 이전 알림"
                  ) {
                    Task {
                      _ = await store.perform(
                        "older-notifications", .string(account.id), key: "older-" + account.id)
                    }
                  }.disabled(
                    account.raw["loadingOlder"].bool || store.busy.contains("older-" + account.id))
                  if !account.raw["olderError"].string.isEmpty {
                    NoticeView(text: account.raw["olderError"].string, isError: true)
                  }
                }
              }
            }.padding(12)
          }.onChange(of: store.focusedNotificationID) { id in
            if let id = id { reader.scrollTo(id, anchor: .center) }
          }
          .onChange(of: store.inboxNavigationRevision) { _ in
            DispatchQueue.main.async {
              if let id = store.focusedNotificationID { reader.scrollTo(id, anchor: .center) }
            }
          }
        }
      }
    }
  }
}
struct AccountErrorView: View {
  @ObservedObject var store: AppStore
  let account: ConnectedAccount
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Label("\(account.serviceName), \(account.name)", systemImage: "exclamationmark.triangle")
        .font(.headline)
      Text(account.error).font(.callout).textSelection(.enabled)
      Button(account.syncing || store.busy.contains("retry-" + account.id) ? "연결 중…" : "다시 연결") {
        Task {
          _ = await store.perform("account-retry", .string(account.id), key: "retry-" + account.id)
        }
      }.disabled(account.syncing || !store.online || store.busy.contains("retry-" + account.id))
    }.padding(12).frame(maxWidth: .infinity, alignment: .leading).background(
      Color.orange.opacity(0.1)
    ).cornerRadius(8)
  }
}
struct InboxProductHeader: View {
  @ObservedObject var store: AppStore
  let product: String
  let count: Int
  var body: some View {
    let expanded = !store.collapsedProducts.contains(product)
    Button {
      if expanded {
        store.collapsedProducts.insert(product)
      } else {
        store.collapsedProducts.remove(product)
      }
    } label: {
      HStack {
        Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.caption)
          .accessibilityHidden(true)
        Text(productName(product)).font(.headline)
        Text("\(count)").foregroundColor(.secondary)
        Spacer()
      }.contentShape(Rectangle())
    }.buttonStyle(.plain)
      .accessibilityLabel("\(productName(product)) 알림 \(count)개")
      .accessibilityValue(expanded ? "펼쳐짐" : "접힘")
      .accessibilityHint(expanded ? "알림 목록 접기" : "알림 목록 펼치기")
  }
}
struct NotificationRow: View {
  @ObservedObject var store: AppStore
  let item: InboxNotification
  var body: some View {
    HStack(alignment: .top, spacing: 8) {
      Circle().fill(item.isRead ? Color.clear : Color.accentColor).frame(width: 6, height: 6)
        .padding(.top, 8).accessibilityHidden(true)
      Button {
        let background = NSEvent.modifierFlags.contains(.command)
        Task { await store.open(item, background: background) }
      } label: {
        VStack(alignment: .leading, spacing: 5) {
          Text(item.title).font(.system(size: 13, weight: item.isRead ? .regular : .semibold))
            .foregroundColor(.primary).multilineTextAlignment(.leading).fixedSize(
              horizontal: false, vertical: true)
          if !item.description.isEmpty {
            Text(item.description).font(.callout).foregroundColor(.secondary).lineLimit(4)
              .multilineTextAlignment(.leading)
          }
          Text(formattedDate(item.timestamp)).font(.caption2).foregroundColor(.secondary)
        }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
      }.buttonStyle(.plain).help(
        item.destination == item.url ? "알림 열기, Command 클릭으로 창 유지" : "최근 수정 보기, Command 클릭으로 창 유지")
      Button {
        Task { await store.markRead([item], read: !item.isRead) }
      } label: {
        Image(systemName: item.isRead ? "envelope.badge" : "checkmark")
      }.buttonStyle(.borderless).help(item.isRead ? "읽지 않음으로 표시" : "읽음으로 표시").accessibilityLabel(
        item.isRead ? "읽지 않음으로 표시" : "읽음으로 표시"
      ).disabled(store.busy.contains("read") || (item.product == "gitlab" && item.isRead))
    }.padding(10).background(Color(NSColor.controlBackgroundColor)).cornerRadius(8)
      .overlay(
        RoundedRectangle(cornerRadius: 8).stroke(
          store.focusedNotificationID == item.id ? Color.accentColor : Color.clear, lineWidth: 2)
      )
      .id(item.id)
      .contextMenu {
        Button("열기") { Task { await store.open(item) } }
        Button("창을 유지하고 열기") { Task { await store.open(item, background: true) } }
        if item.destination != item.url {
          Button("원문 열기") { Task { await store.open(item, original: true) } }
        }
        Button(item.isRead ? "읽지 않음으로 표시" : "읽음으로 표시") {
          Task { await store.markRead([item], read: !item.isRead) }
        }.disabled(item.product == "gitlab" && item.isRead)
      }
  }
}

struct InboxBundleHeader: View {
  @ObservedObject var store: AppStore
  let bundle: InboxBundle
  var body: some View {
    let expanded = store.expandedBundleIDs.contains(bundle.id)
    HStack {
      Button {
        if expanded {
          store.expandedBundleIDs.remove(bundle.id)
        } else {
          store.expandedBundleIDs.insert(bundle.id)
        }
      } label: {
        HStack {
          Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.caption)
            .accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 4) {
            Text(bundle.title).font(.headline)
            Text("읽지 않음 \(bundle.items.filter { !$0.isRead }.count)개").font(.caption)
              .foregroundColor(.secondary)
          }
          Spacer()
        }.contentShape(Rectangle())
      }.buttonStyle(.plain)
        .accessibilityLabel(bundle.title)
        .accessibilityValue(expanded ? "펼쳐짐" : "접힘")
        .accessibilityHint(expanded ? "묶음 알림 접기" : "묶음 알림 펼치기")
      Button(bundle.isRead ? "읽지 않음" : "모두 읽음") {
        Task { await store.markRead(bundle.items, read: !bundle.isRead) }
      }.disabled(store.busy.contains("read")).font(.caption)
    }.padding(10).background(Color(NSColor.controlBackgroundColor)).cornerRadius(8)
  }
}

// The monitor belongs to this view/window and never consumes keys from text editing.
struct InboxKeyboardHandler: NSViewRepresentable {
  let store: AppStore
  final class Coordinator {
    var monitor: Any?
    deinit { if let monitor = monitor { NSEvent.removeMonitor(monitor) } }
  }
  func makeCoordinator() -> Coordinator { Coordinator() }
  func makeNSView(context: Context) -> NSView {
    let view = NSView()
    context.coordinator.monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) {
      [weak view, weak store] event in
      guard let window = view?.window, window === event.window,
        !(window.firstResponder is NSTextView), !(window.firstResponder is NSButton),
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
      if modifiers.contains(.command) && key != "enter" { return event }
      return store.handleInboxKey(key, background: modifiers.contains(.command)) ? nil : event
    }
    return view
  }
  func updateNSView(_ view: NSView, context: Context) {}
  static func dismantleNSView(_ view: NSView, coordinator: Coordinator) {
    if let monitor = coordinator.monitor {
      NSEvent.removeMonitor(monitor)
      coordinator.monitor = nil
    }
  }
}
