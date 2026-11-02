import SwiftUI

struct AccountView: View {
  @ObservedObject var store: AppStore
  let connect: () -> Void
  @State<ConnectedAccount?> private var removing = nil
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        HStack {
          Text("연결한 계정").font(.headline)
          Spacer()
          Button("계정 연결", action: connect)
        }
        if store.accounts.isEmpty {
          EmptyStateView(title: "연결한 계정이 없어요", description: "계정을 연결하면 알림과 업무를 확인할 수 있어요.")
        }
        ForEach(store.accounts) { account in
          VStack(alignment: .leading, spacing: 10) {
            HStack {
              Image(systemName: "person.crop.circle.fill").font(.title)
              VStack(alignment: .leading) {
                Text(account.name).font(.headline)
                Text("\(account.serviceName), \(account.host)").font(.caption).foregroundColor(
                  .secondary)
              }
              Spacer()
            }
            Text(account.raw["storage"].string == "session" ? "앱 종료 시 연결 해제" : "이 Mac에 안전하게 저장됨")
              .font(.caption).foregroundColor(.secondary)
            if account.syncing { ProgressView("동기화 중…").controlSize(.small) }
            if !account.raw["lastSyncAt"].isNull {
              Text("마지막 동기화: \(syncTime(account.raw["lastSyncAt"]))").font(.caption)
                .foregroundColor(.secondary)
            }
            if !account.error.isEmpty { AccountErrorView(store: store, account: account) }
            Button("연결 해제") { removing = account }.disabled(
              store.busy.contains("remove-" + account.id))
          }.padding(14).frame(maxWidth: .infinity, alignment: .leading).background(
            Color(NSColor.controlBackgroundColor)
          ).cornerRadius(10)
        }
      }.padding(18)
    }.alert(item: $removing) { account in
      Alert(
        title: Text("계정 연결을 해제할까요?"), message: Text("\(account.name)의 저장된 토큰도 삭제됩니다."),
        primaryButton: .destructive(Text("연결 해제")) {
          Task {
            _ = await store.perform(
              "account-remove", .string(account.id), key: "remove-" + account.id)
          }
        }, secondaryButton: .cancel(Text("취소")))
    }
  }
  private func syncTime(_ value: JSONValue) -> String {
    if case .number(let time) = value {
      return Date(timeIntervalSince1970: time / 1000).formatted(
        date: .abbreviated, time: .shortened)
    }
    return formattedDate(value.string)
  }
}

struct AddAccountView: View {
  @ObservedObject var store: AppStore
  @Binding var isPresented: Bool
  @State<String> private var provider = "atlassian"
  @State<String> private var username = ""
  @State<String> private var baseURL = "https://gitlab.com"
  // Credentials have the dialog's lifetime and never enter published app state.
  @State<String> private var token = ""
  @State<String> private var storage = "keychain"
  @State<Bool> private var submitting = false
  @State<String> private var error = ""
  @FocusState private var focusedField: Field?
  private enum Field { case username, server, token }
  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text("계정 연결").font(.title2.bold())
      Picker("서비스", selection: $provider) {
        Text("Atlassian, Jira / Confluence").tag("atlassian")
        Text("GitLab").tag("gitlab")
      }
      if provider == "atlassian" {
        TextField("Atlassian 이메일", text: $username).focused($focusedField, equals: .username)
      } else {
        TextField("서버 주소 (https://)", text: $baseURL).focused($focusedField, equals: .server)
      }
      SecureField("API 토큰", text: $token).focused($focusedField, equals: .token)
      Text(
        provider == "atlassian"
          ? "Atlassian 계정의 API 토큰을 입력해 주세요." : "GitLab API 접근 권한이 있는 개인 액세스 토큰을 입력해 주세요."
      ).font(.caption).foregroundColor(.secondary)
      Button("토큰 발급 페이지 열기") {
        if provider == "atlassian" {
          store.openURL("https://id.atlassian.com/manage-profile/security/api-tokens", true)
        } else if var parts = URLComponents(string: baseURL), parts.scheme == "https",
          parts.host != nil
        {
          parts.path = "/-/user_settings/personal_access_tokens"
          parts.query = nil
          parts.fragment = nil
          if let url = parts.string { store.openURL(url, true) }
        } else {
          error = "https://로 시작하는 서버 주소를 입력해 주세요."
        }
      }.buttonStyle(.link)
      Picker("토큰 저장", selection: $storage) {
        Text("이 Mac에 안전하게 저장").tag("keychain")
        Text("이번 실행에서만 사용").tag("session")
      }
      Text(
        storage == "session"
          ? "토큰을 파일이나 키체인에 저장하지 않습니다. 앱을 완전히 종료하면 다시 입력해야 합니다." : "이 앱의 암호화 키를 macOS 키체인에 보관합니다."
      ).font(.caption).foregroundColor(.secondary)
      if !error.isEmpty { NoticeView(text: error, isError: true) }
      HStack {
        Spacer()
        Button("취소") {
          token = ""
          isPresented = false
        }.keyboardShortcut(.cancelAction)
        Button(submitting ? "계정 확인 중…" : "연결하기") { connect() }.keyboardShortcut(.defaultAction)
          .disabled(
            token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
              || (provider == "atlassian" && !username.contains("@")))
      }
    }.padding(24).frame(width: 430).textFieldStyle(.roundedBorder).disabled(submitting)
      .interactiveDismissDisabled(submitting)
      .onAppear { focusedField = provider == "atlassian" ? .username : .server }
      .onDisappear { token = "" }
  }
  private func connect() {
    guard !submitting else { return }
    submitting = true
    error = ""
    let credentials = JSONValue.object([
      "provider": .string(provider), "username": .string(username), "baseUrl": .string(baseURL),
      "token": .string(token), "storage": .string(storage),
    ])
    Task { @MainActor in
      defer {
        submitting = false
        token = ""
      }
      do {
        try await store.connectAccount(credentials)
        isPresented = false
      } catch {
        self.error = error.localizedDescription
        focusedField = .token
      }
    }
  }
}
