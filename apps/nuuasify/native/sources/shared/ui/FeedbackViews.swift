import SwiftUI

struct ConnectionNoticeView<Actions: View>: View {
  let title: String
  let message: String
  var icon = "wifi.exclamationmark"
  var detail = ""
  var isWarning = true
  @ViewBuilder let actions: Actions

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: icon).font(.system(size: 15, weight: .medium))
        .foregroundColor(isWarning ? AppTheme.warningLabel : AppTheme.muted)
        .frame(width: 32, height: 32).background(isWarning ? AppTheme.warningSoft : AppTheme.brandSoft).cornerRadius(8)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 8) {
        VStack(alignment: .leading, spacing: isWarning ? 5 : 8) {
          Text(title).font(.system(size: 12, weight: .semibold)).foregroundColor(AppTheme.text)
          Text(message).font(.system(size: 10)).foregroundColor(AppTheme.muted).lineSpacing(3)
        }.fixedSize(horizontal: false, vertical: true)
        actions
        if !detail.isEmpty {
          DisclosureGroup("오류 상세") {
            Text(detail).font(.system(size: 10)).foregroundColor(AppTheme.muted)
              .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
              .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 5)
          }.font(.system(size: 10)).foregroundColor(AppTheme.muted).accentColor(AppTheme.muted)
        }
      }.frame(maxWidth: .infinity, alignment: .leading)
    }.padding(12).frame(maxWidth: .infinity, alignment: .leading)
      .background(AppTheme.surfaceLight).cornerRadius(8)
      .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(AppTheme.line, lineWidth: 1))
  }
}

struct ConnectionRetryButton: View {
  var title = "다시 연결"
  var progressTitle = "연결 중"
  let isRetrying: Bool
  let isEnabled: Bool
  let action: () -> Void
  var body: some View {
    Button(action: action) {
      HStack(spacing: 6) {
        RefreshIcon(isRefreshing: isRetrying, size: 13)
        Text(isRetrying ? progressTitle + "…" : title)
      }.frame(minWidth: 78)
    }.buttonStyle(AppButtonStyle(.primary)).disabled(!isEnabled)
      .accessibilityLabel(isRetrying ? progressTitle : title)
      .accessibilityValue(isRetrying ? "진행 중" : "")
  }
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
