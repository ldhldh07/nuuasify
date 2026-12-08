import Foundation

@MainActor enum NativeLinkRouting {
  static func open(
    _ webURL: URL, background: Bool,
    runningFigmaApplication: () -> URL?,
    openURL: (URL, URL?) async throws -> Void
  ) async throws {
    if !background, let desktopURL = figmaDesktopURL(for: webURL),
      let application = runningFigmaApplication()
    {
      do {
        try await openURL(desktopURL, application)
        return
      } catch {
        // The running app can become unavailable before macOS delivers the link.
      }
    }
    try await openURL(webURL, nil)
  }

  private static func figmaDesktopURL(for url: URL) -> URL? {
    guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
      parts.scheme?.lowercased() == "https", parts.user == nil, parts.password == nil,
      parts.port == nil, ["figma.com", "www.figma.com"].contains(parts.host?.lowercased() ?? "")
    else { return nil }
    let path = parts.percentEncodedPath.split(separator: "/", omittingEmptySubsequences: false)
    guard path.count >= 3, ["file", "design", "board"].contains(path[1]), !path[2].isEmpty,
      parts.queryItems?.contains(where: { $0.name == "comment-id" && !($0.value ?? "").isEmpty }) == true
    else { return nil }
    let query = parts.percentEncodedQuery.map { "?" + $0 } ?? ""
    let fragment = parts.percentEncodedFragment.map { "#" + $0 } ?? ""
    return URL(string: "figma://" + parts.percentEncodedPath.dropFirst() + query + fragment)
  }
}
