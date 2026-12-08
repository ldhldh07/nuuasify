import Foundation
import SwiftUI

struct AccountErrorView: View {
  @ObservedObject var store: AppStore
  let account: ConnectedAccount
  private var recovery: AccountRecovery { AccountRecovery(account: account, isOnline: store.session.online) }
  var body: some View {
    ConnectionNoticeView(
      title: "\(account.serviceName)에 연결하지 못했어요",
      message: "\(account.name)\n" + recovery.message,
      icon: recovery.icon,
      detail: account.error
    ) {
      ConnectionRetryButton(isRetrying: store.isRetrying(account), isEnabled: store.canRetry(account)) {
        Task { await store.retryAccount(account) }
      }.accessibilityIdentifier("account-retry-\(account.id)")
      if store.session.online {
        AccountRecoveryLinks(tokenPage: recovery.tokenPage, openURL: store.operations.openURL,
          tokenPageLabel: account.provider == "figma" ? "토큰 발급 방법" : "API 토큰 관리")
      }
    }
  }
}

struct AccountRecoveryLinks: View {
  let tokenPage: URL?
  let openURL: (String, Bool) -> Void
  var tokenPageLabel = "API 토큰 관리"
  var body: some View {
    HStack(spacing: 8) {
      if let tokenPage {
        Button(tokenPageLabel) { openURL(tokenPage.absoluteString, true) }
          .buttonStyle(AppButtonStyle(.secondary))
          .accessibilityLabel("\(tokenPageLabel), 브라우저에서 열기")
      }
      Button("연결 도움말") { openURL(AccountRecovery.helpPage.absoluteString, true) }
        .buttonStyle(AppButtonStyle(.text))
        .accessibilityLabel("계정 연결 도움말, 브라우저에서 열기")
    }
  }
}
