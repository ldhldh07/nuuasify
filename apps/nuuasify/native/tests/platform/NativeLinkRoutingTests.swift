import Foundation

@main enum NativeLinkRoutingTests {
  private enum OpenError: Error { case refused }

  @MainActor static func main() async throws {
    let app = URL(fileURLWithPath: "/Applications/Figma.app", isDirectory: true)
    let web = URL(string: "https://www.figma.com/file/Example?comment-id=123")!
    let desktop = URL(string: "figma://file/Example?comment-id=123")!
    var opened: [URL] = []

    try await NativeLinkRouting.open(web, background: false, runningFigmaApplication: { app }) {
      url, application in
      precondition(application == app)
      opened.append(url)
    }
    precondition(opened == [desktop])

    opened = []
    try await NativeLinkRouting.open(web, background: false, runningFigmaApplication: { app }) {
      url, application in
      opened.append(url)
      if application != nil { throw OpenError.refused }
    }
    precondition(opened == [desktop, web])

    try await NativeLinkRouting.open(web, background: false, runningFigmaApplication: { nil }) {
      url, application in
      precondition(url == web && application == nil)
    }

    try await NativeLinkRouting.open(web, background: true, runningFigmaApplication: {
      preconditionFailure("Background opening should not look up Figma.")
    }) { url, application in
      precondition(url == web && application == nil)
    }

    let board = URL(string: "https://figma.com/board/Example/Demo%20Board?node-id=1%3A2&comment-id=a%2Bb#anchor")!
    try await NativeLinkRouting.open(board, background: false, runningFigmaApplication: { app }) {
      url, application in
      precondition(url.absoluteString == "figma://board/Example/Demo%20Board?node-id=1%3A2&comment-id=a%2Bb#anchor")
      precondition(application == app)
    }

    for link in [
      "https://www.figma.com/design/Example?comment-id=",
      "https://www.figma.com/other/Example?comment-id=123",
      "https://www.figma.com.example.test/file/Example?comment-id=123",
      "https://www.figma.com:8443/file/Example?comment-id=123",
      "https://example.test/browse/ISSUE-1",
    ] {
      let web = URL(string: link)!
      try await NativeLinkRouting.open(web, background: false, runningFigmaApplication: {
        preconditionFailure("Unrelated links should not look up Figma.")
      }) { url, application in
        precondition(url == web && application == nil)
      }
    }

    print("Native link routing tests passed.")
  }
}
