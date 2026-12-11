import SwiftUI

struct InboxReadSyncDetails: View {
  let accounts: [ConnectedAccount]
  let online: Bool
  let isRetrying: (ConnectedAccount) -> Bool
  let close: () -> Void
  let retry: (ConnectedAccount) -> Void

  var body: some View {
    VStack(spacing: 0) {
      header
      ScrollView {
        VStack(alignment: .leading, spacing: 8) {
          ForEach(accounts) { account in
            let retryInProgress = isRetrying(account)
            if accounts.count > 1 {
              Text(account.name.isEmpty ? account.serviceName : account.name)
                .font(.system(size: 10, weight: .semibold)).lineLimit(1)
            }
            ConnectionNoticeView(
              title: account.readSyncError.isEmpty ? "읽음 상태를 서버에 반영하지 못했어요" : "읽음 상태 동기화가 멈췄어요",
              message: message(for: account),
              icon: "arrow.clockwise", detail: account.readSyncError, isWarning: !account.readSyncError.isEmpty
            ) {
              ConnectionRetryButton(title: "동기화 다시 시도", progressTitle: "동기화 중",
                isRetrying: retryInProgress, isEnabled: online && !retryInProgress) {
                retry(account)
              }
            }.accessibilityIdentifier("inbox-read-outbox-\(account.id)")
          }
        }.padding(.horizontal, 10).padding(.vertical, 8)
      }.frame(height: 136)
    }.frame(width: 330)
      .background(AppTheme.canvas, in: RoundedRectangle(cornerRadius: 8))
      .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(AppTheme.lineStrong, lineWidth: 1).allowsHitTesting(false))
      .shadow(color: .black.opacity(0.12), radius: 8, y: 2)
  }

  private var header: some View {
    HStack {
      Text("읽음 동기화").font(.system(size: 11, weight: .semibold))
        .foregroundColor(AppTheme.muted)
        .accessibilityAddTraits(.isHeader)
      Spacer(minLength: 8)
      Button(action: close) { AppIcon(name: "close", size: 12) }
        .buttonStyle(AppButtonStyle(.icon)).accessibilityLabel("읽음 동기화 상세 닫기")
    }
    .padding(.horizontal, 10)
    .frame(height: 32)
    .overlay(alignment: .bottom) {
      AppTheme.line.frame(height: 1).padding(.horizontal, 10).accessibilityHidden(true)
        .allowsHitTesting(false)
    }
  }

  private func message(for account: ConnectedAccount) -> String {
    guard account.pendingReadCount > 0 else { return "로컬 대기열을 읽지 못했어요. 기존 데이터는 보존했어요." }
    let localStatus = "이 Mac에 변경 \(account.pendingReadCount)개를 저장했어요."
    if !account.readSyncError.isEmpty {
      return localStatus + " 계정 문제를 해결한 뒤 다시 시도해 주세요."
    }
    return localStatus + (online
      ? " 서버 반영에 실패해 자동으로 다시 시도합니다."
      : " 인터넷에 연결되면 자동으로 반영합니다.")
  }
}
