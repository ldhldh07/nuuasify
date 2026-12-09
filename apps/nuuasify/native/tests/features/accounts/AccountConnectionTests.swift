import Foundation

@main struct AccountConnectionTests {
  @MainActor static func main() async {
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message); checked += 1
    }
    var draft = AccountConnectionDraft()
    expect(!draft.canSubmit(token: "synthetic"), "Atlassian requires an email")
    draft.username = "sample@example.test"
    expect(!draft.canSubmit(token: " \n") && draft.canSubmit(token: "synthetic"), "empty credentials remain disabled")
    expect(draft.tokenPage?.absoluteString == "https://id.atlassian.com/manage-profile/security/api-tokens",
      "Atlassian token page is independent of GitLab draft")
    let authAccount = ConnectedAccount(raw: .object(["provider": .string("atlassian"),
      "error": .string("Atlassian 요청이 거부됐어요. 이메일, 토큰 범위와 계정 권한을 확인해 주세요.")]))
    expect(AccountRecovery(account: authAccount, isOnline: true).tokenPage == draft.tokenPage,
      "credential guidance links to the same validated issuer as account connection")
    expect(AccountRecovery(account: authAccount, isOnline: false).tokenPage == nil,
      "offline guidance does not imply credentials need changing")
    let serverAccount = ConnectedAccount(raw: .object(["provider": .string("atlassian"),
      "error": .string("Atlassian 서비스에 일시적인 오류가 발생했어요. 잠시 후 다시 시도해 주세요.")]))
    expect(AccountRecovery(account: serverAccount, isOnline: true).tokenPage == nil
      && AccountRecovery(account: serverAccount, isOnline: true).message.contains("잠시 후"),
      "server failures guide retry without prompting token management")
    expect(!AccountRecovery.needsCredentialReview(error: "공유 오피스 Wi-Fi에서 접근을 거부했어요. (HTTP 403)"),
      "network access denial does not imply token failure")
    draft.provider = "gitlab"
    draft.baseURL = "https://git.example.test:8443/group?old=true#section"
    expect(draft.tokenPage?.absoluteString == "https://git.example.test:8443/-/user_settings/personal_access_tokens",
      "GitLab token URL keeps host and port while replacing resource/query/fragment")
    draft.baseURL = "http://git.example.test"
    expect(draft.tokenPage == nil, "token issuer rejects insecure server")
    draft.baseURL = "https://git.example.test"
    let credentials = draft.credentials(token: "synthetic", storage: "session")
    expect(credentials["provider"] == .string("gitlab") && credentials["baseUrl"] == .string(draft.baseURL)
      && credentials["token"] == .string("synthetic") && credentials["storage"] == .string("session"),
      "credential transport preserves provider and storage choices")

    var figmaDraft = draft
    figmaDraft.provider = "figma"
    figmaDraft.figmaFiles = [FigmaFileField(link: " \n")]
    expect(!figmaDraft.canSubmit(token: "synthetic"), "Figma requires a file link to connect")
    let fileLinks = ["https://www.figma.com/design/test1", "https://www.figma.com/design/test2"]
    let namedFileLinks = [
      (" https://www.figma.com/design/Test1/AI-%EC%97%85%EB%AC%B4?node-id=1%3A2#details ", "AI 업무"),
      ("https://figma.com/file/Test2/Sample%20Design", "Sample Design"),
      ("https://www.figma.com/board/Test3/Planning-Board", "Planning Board"),
    ]
    for (link, name) in namedFileLinks {
      expect(FigmaFileField(link: link).nameFromLink == name, "Display the decoded Figma link title")
    }
    for link in [
      "", "https://www.figma.com/file/Test1", "https://www.figma.com/design/Test1/",
      "https://www.figma.com/assets/Test1/Design", "https://figma.com.example.test/file/Test1/Design",
      "https://www.figma.com/design//Design", "https://www.figma.com/design/bad%2Fkey/Design",
    ] {
      expect(FigmaFileField(link: link).nameFromLink == nil, "Only display titles from supported links with a title")
    }
    figmaDraft.figmaFiles = fileLinks.map { FigmaFileField(link: $0) }
    expect(figmaDraft.canSubmit(token: "synthetic") && !figmaDraft.canSubmit(token: " "),
      "Figma connection requires both the links and the token")
    let figmaCredentials = figmaDraft.credentials(token: "synthetic", storage: "session")
    expect(figmaCredentials["figmaFiles"] == .array(fileLinks.map(JSONValue.string))
      && figmaCredentials["provider"] == .string("figma") && figmaCredentials["baseUrl"].isNull
      && figmaCredentials["username"].isNull,
      "Figma payload carries separate file links without the other service's fields")
    let figmaAccount = ConnectedAccount(raw: .object(["provider": .string("figma"),
      "error": .string("Figma 토큰 범위와 파일 접근 권한을 확인해 주세요.")]))
    let legacyFigma = ConnectedAccount(raw: .object(["figmaFiles": .array([.string("Legacy123")])]))
    expect(legacyFigma.figmaFileLinks == ["https://www.figma.com/file/Legacy123"],
      "previously stored file keys become editable URLs")
    expect(!FigmaFileField.canSubmit([FigmaFileField(link: fileLinks[0]), FigmaFileField()]),
      "saving a blank file row requires filling or removing it")
    let partialFigma = ConnectedAccount(raw: .object([
      "figmaFiles": .array([.string("Working"), .string("Restricted")]),
      "figmaFileLinks": .array(fileLinks.map(JSONValue.string)),
      "figmaFileIssues": .object(["Restricted": .string("forbidden"), "Removed": .string("notFound")]),
    ]))
    expect(partialFigma.figmaFileIssuesByLink == [fileLinks[1]: .forbidden],
      "the matching file shows its warning and ignores removed keys")
    let figmaRecovery = AccountRecovery(account: figmaAccount, isOnline: true)
    expect(figmaRecovery.tokenPage == figmaDraft.tokenPage && figmaRecovery.tokenPage?.host == "developers.figma.com"
      && !figmaRecovery.message.contains("이메일"),
      "Figma recovery points to Figma token guidance and only asks for Figma credentials")

    var opened: [(String, Bool)] = []
    var submitted: [JSONValue] = []
    var reply: CheckedContinuation<Void, Error>?
    let connection = AccountConnectionStore(openURL: { opened.append(($0, $1)) }, connect: { payload in
      submitted.append(payload)
      try await withCheckedThrowingContinuation { reply = $0 }
    })
    connection.openTokenPage(draft)
    expect(opened.count == 1 && opened[0].1, "token issuer opens in background")
    var invalidDraft = draft
    invalidDraft.baseURL = "invalid"
    connection.openTokenPage(invalidDraft)
    expect(opened.count == 1 && !connection.error.isEmpty, "invalid issuer reports guidance without opening")
    connection.token = "synthetic"
    connection.storage = "session"
    let first = Task { await connection.submit(draft) }
    while reply == nil { await Task.yield() }
    expect(connection.isSubmitting && connection.error.isEmpty, "submission resets earlier error and owns busy state")
    expect(!(await connection.submit(draft)) && submitted.count == 1, "concurrent submit never duplicates credentials")
    reply?.resume(throwing: NSError(domain: "synthetic", code: 1,
      userInfo: [NSLocalizedDescriptionKey: "합성 연결 실패"]))
    reply = nil
    expect(!(await first.value) && !connection.isSubmitting && connection.token.isEmpty
      && connection.error == "합성 연결 실패" && connection.storage == "session",
      "failure clears secret, preserves storage choice and exposes retry error")
    expect(draft.username == "sample@example.test" && draft.baseURL == "https://git.example.test",
      "nonsecret form draft survives failed submission")
    connection.token = "synthetic-retry"
    let retry = Task { await connection.submit(draft) }
    while reply == nil { await Task.yield() }
    reply?.resume(); reply = nil
    expect(await retry.value && connection.token.isEmpty && !connection.isSubmitting && connection.error.isEmpty,
      "successful retry clears secret and returns a presentation outcome")
    connection.token = "synthetic-provider-specific"
    connection.changeProvider()
    expect(connection.token.isEmpty && connection.storage == "session",
      "switching services clears that service's secret and preserves the chosen storage mode")
    connection.token = "synthetic-close"
    connection.clearCredentials()
    expect(connection.token.isEmpty && connection.storage == "keychain", "dialog close/disappear clears credentials")
    print("native account connection tests: \(checked) passed")
  }
}
