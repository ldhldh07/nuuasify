import SwiftUI

struct AccountErrorView: View {
  @ObservedObject var store: AppStore
  let account: ConnectedAccount
  var body: some View {
    ConnectionNoticeView(
      title: "\(account.serviceName)에 연결하지 못했어요",
      message: "\(account.name)\n" + (store.session.online
        ? "인터넷 연결과 서비스 상태를 확인한 뒤 다시 시도해 주세요."
        : "인터넷이 연결되면 다시 시도할 수 있어요."),
      detail: account.error
    ) {
      ConnectionRetryButton(isRetrying: store.isRetrying(account), isEnabled: store.canRetry(account)) {
        Task { await store.retryAccount(account) }
      }.accessibilityIdentifier("account-retry-\(account.id)")
    }
  }
}
