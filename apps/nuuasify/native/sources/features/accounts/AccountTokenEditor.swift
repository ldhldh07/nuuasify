import SwiftUI

struct AccountTokenEditor: View {
  let account: ConnectedAccount
  let saveToken: (String, String) async throws -> Void
  @State private var token = ""
  @State private var isEditing = false
  @State private var isSaving = false
  @State private var didSave = false
  @State private var error = ""
  @FocusState private var isTokenFocused: Bool

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if isEditing {
        Text(fieldLabel).font(.system(size: 10, weight: .semibold))
        SecureField("", text: $token)
          .textFieldStyle(AppFieldStyle(fontSize: 11, verticalPadding: 8, horizontalPadding: 8))
          .accessibilityLabel(fieldLabel)
          .focused($isTokenFocused)
          .onSubmit(submit)
          .task { isTokenFocused = true }
        Text(AccountRecovery.tokenGuidance(provider: account.provider))
          .font(.system(size: 9)).foregroundColor(AppTheme.muted)
        if !error.isEmpty { NoticeView(text: error, isError: true) }
        HStack(spacing: 8) {
          Spacer()
          Button("취소", action: close).buttonStyle(AppButtonStyle(.secondary))
          Button(isSaving ? "확인 중…" : "토큰 저장", action: submit)
            .buttonStyle(AppButtonStyle(.primary)).disabled(trimmedToken.isEmpty)
        }
      } else {
        HStack(spacing: 8) {
          Button("토큰 변경") {
            didSave = false
            isEditing = true
          }.buttonStyle(AppButtonStyle(.secondary))
          if didSave {
            Text("토큰을 변경했어요.").font(.system(size: 9)).foregroundColor(AppTheme.muted)
          }
        }
      }
    }.disabled(isSaving)
      .onDisappear(perform: close)
  }

  private var trimmedToken: String { token.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var fieldLabel: String { "새 \(account.serviceName) API 토큰" }

  private func close() {
    token = ""
    error = ""
    isEditing = false
  }

  private func submit() {
    let replacement = trimmedToken
    guard !isSaving, !replacement.isEmpty else { return }
    isSaving = true
    error = ""
    Task { @MainActor in
      defer { isSaving = false }
      do {
        try await saveToken(account.id, replacement)
        close()
        didSave = true
      } catch {
        guard isEditing else { return }
        self.error = error.localizedDescription
      }
    }
  }
}
