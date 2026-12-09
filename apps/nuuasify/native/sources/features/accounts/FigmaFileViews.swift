import SwiftUI

struct FigmaFileFields: View {
  @Binding var files: [FigmaFileField]
  var focusFirstOnAppear = false
  var issuesByLink: [String: FigmaFileIssue] = [:]
  @FocusState private var focusedFile: UUID?

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text("Figma에서 ‘링크 복사’로 가져온 HTTPS 주소를 붙여넣으세요. /design/, /file/, /board/ 형식을 사용할 수 있어요.")
        .font(.system(size: 9)).foregroundColor(AppTheme.muted)
        .fixedSize(horizontal: false, vertical: true)
      ForEach(Array(files.enumerated()), id: \.element.id) { index, file in
        let position = index + 1
        VStack(alignment: .leading, spacing: 4) {
          if let name = file.nameFromLink {
            Text(name)
              .font(.system(size: 10, weight: .semibold))
              .lineLimit(1).help(name)
              .accessibilityLabel("Figma 파일 \(position), \(name)")
          }
          HStack(spacing: 6) {
            TextField("", text: linkBinding(for: file),
              prompt: Text(verbatim: "https://www.figma.com/design/…").foregroundColor(AppTheme.muted))
              .textFieldStyle(AppFieldStyle(fontSize: 11, verticalPadding: 8, horizontalPadding: 8))
              .focused($focusedFile, equals: file.id)
              .accessibilityLabel("Figma 파일 링크 \(position)")
            Button {
              remove(file.id)
            } label: {
              AppIcon(name: "close", size: 13)
            }.buttonStyle(AppButtonStyle(.icon))
              .accessibilityLabel("Figma 파일 \(position) 삭제").help("파일 삭제")
          }
          if let issue = issuesByLink[file.link.trimmingCharacters(in: .whitespacesAndNewlines)] {
            Text(issue.message)
              .font(.system(size: 9)).foregroundColor(AppTheme.warningLabel)
              .accessibilityLabel("Figma 파일 \(position), \(issue.message)")
          }
        }
      }
      HStack {
        Button("+ 파일 추가", action: add).buttonStyle(AppButtonStyle(.secondary))
          .disabled(files.count >= FigmaFileField.limit)
        Spacer()
        Text("\(files.count) / \(FigmaFileField.limit)개").font(.system(size: 9))
          .foregroundColor(AppTheme.muted)
      }
    }.task {
      guard focusFirstOnAppear, !Task.isCancelled else { return }
      focusedFile = files.first?.id
    }
  }

  private func linkBinding(for file: FigmaFileField) -> Binding<String> {
    Binding(
      get: { files.first { $0.id == file.id }?.link ?? file.link },
      set: { link in
        if let index = files.firstIndex(where: { $0.id == file.id }) { files[index].link = link }
      })
  }

  private func add() {
    guard files.count < FigmaFileField.limit else { return }
    let file = FigmaFileField()
    files.append(file)
    focusedFile = file.id
  }

  private func remove(_ id: UUID) {
    if focusedFile == id {
      focusedFile = files.last { $0.id != id }?.id
    }
    files.removeAll { $0.id == id }
  }
}

struct FigmaAccountFiles: View {
  let account: ConnectedAccount
  let saveFiles: (String, [FigmaFileField]) async throws -> Void
  @State private var files: [FigmaFileField] = []
  @State private var isEditing = false
  @State private var isSaving = false
  @State private var error = ""

  var body: some View {
    let issuesByLink = account.figmaFileIssuesByLink
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text("알림 파일 \(account.figmaFileLinks.count)개")
          .font(.system(size: 10, weight: .semibold))
        if !issuesByLink.isEmpty {
          Label("\(issuesByLink.count)개 확인 필요", systemImage: "exclamationmark.triangle")
            .font(.system(size: 9)).foregroundColor(AppTheme.warningLabel)
        }
        Spacer()
        if !isEditing {
          Button("파일 목록 편집") {
            files = account.figmaFileLinks.map { FigmaFileField(link: $0) }
            isEditing = true
            error = ""
          }.buttonStyle(AppButtonStyle(.secondary))
        }
      }
      if isEditing {
        FigmaFileFields(files: $files, focusFirstOnAppear: true, issuesByLink: issuesByLink)
        Text("저장하면 이 목록에 있는 파일의 새 활동을 확인해요.")
          .font(.system(size: 9)).foregroundColor(AppTheme.muted)
        if !error.isEmpty { NoticeView(text: error, isError: true) }
        HStack(spacing: 8) {
          Spacer()
          Button("취소") { isEditing = false }.buttonStyle(AppButtonStyle(.secondary))
          Button(isSaving ? "저장 중…" : "파일 목록 저장") { Task { await save() } }
            .buttonStyle(AppButtonStyle(.primary)).disabled(!FigmaFileField.canSubmit(files))
        }
      }
    }.disabled(isSaving)
  }

  private func save() async {
    guard !isSaving, FigmaFileField.canSubmit(files) else { return }
    isSaving = true
    error = ""
    defer { isSaving = false }
    do {
      try await saveFiles(account.id, files)
      isEditing = false
    } catch {
      self.error = error.localizedDescription
    }
  }
}
