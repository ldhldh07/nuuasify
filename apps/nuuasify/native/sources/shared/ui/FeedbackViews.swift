import SwiftUI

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
