import SwiftUI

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
