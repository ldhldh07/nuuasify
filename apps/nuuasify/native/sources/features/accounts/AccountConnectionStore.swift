import Foundation
import SwiftUI

struct FigmaFileField: Identifiable {
  static let limit = 5
  let id = UUID()
  var link = ""

  var nameFromLink: String? {
    let trimmedLink = link.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let url = URLComponents(string: trimmedLink),
      url.scheme?.lowercased() == "https",
      ["figma.com", "www.figma.com"].contains(url.host?.lowercased() ?? ""),
      url.user == nil, url.password == nil, url.port == nil || url.port == 443
    else { return nil }
    let path = url.percentEncodedPath.split(separator: "/", omittingEmptySubsequences: false)
    guard path.count >= 4, ["design", "file", "board"].contains(path[1]),
      (1...64).contains(path[2].count),
      path[2].allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber) }),
      let name = path[3].replacingOccurrences(of: "-", with: " ").removingPercentEncoding
    else { return nil }
    let singleLineName = name.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    return singleLineName.isEmpty ? nil : singleLineName
  }

  static func canSubmit(_ files: [Self]) -> Bool {
    (1...limit).contains(files.count) && files.allSatisfy { !$0.link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
  }

  static func payload(_ files: [Self]) -> JSONValue {
    .array(files.map { .string($0.link) })
  }
}

struct AccountConnectionDraft {
  var provider = "atlassian"
  var username = ""
  var baseURL = "https://gitlab.nuua.net"
  var figmaFiles = [FigmaFileField()]

  func canSubmit(token: String) -> Bool {
    guard !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
    switch provider {
    case "atlassian": return username.contains("@")
    case "figma": return FigmaFileField.canSubmit(figmaFiles)
    default: return true
    }
  }
  func credentials(token: String, storage: String) -> JSONValue {
    if provider == "figma" {
      return .object([
        "provider": .string(provider), "figmaFiles": FigmaFileField.payload(figmaFiles),
        "token": .string(token), "storage": .string(storage),
      ])
    }
    return .object([
      "provider": .string(provider), "username": .string(username), "baseUrl": .string(baseURL),
      "token": .string(token), "storage": .string(storage),
    ])
  }
  var tokenPage: URL? {
    AccountRecovery.tokenPage(provider: provider, baseURL: baseURL)
  }
}

// A dialog owns this object; credentials never enter application/session state.
@MainActor final class AccountConnectionStore: ObservableObject {
  @Published var token = ""
  @Published var storage = "keychain"
  @Published private(set) var isSubmitting = false
  @Published private(set) var error = ""
  private let openURL: (String, Bool) -> Void
  private let connect: (JSONValue) async throws -> Void

  init(openURL: @escaping (String, Bool) -> Void, connect: @escaping (JSONValue) async throws -> Void) {
    self.openURL = openURL
    self.connect = connect
  }
  func openTokenPage(_ draft: AccountConnectionDraft) {
    guard let url = draft.tokenPage else {
      error = "https://로 시작하는 서버 주소를 입력해 주세요."
      return
    }
    openURL(url.absoluteString, true)
  }
  func changeProvider() { token = ""; error = "" }
  func clearCredentials() { token = ""; storage = "keychain" }
  func submit(_ draft: AccountConnectionDraft) async -> Bool {
    guard !isSubmitting else { return false }
    isSubmitting = true
    error = ""
    let credentials = draft.credentials(token: token, storage: storage)
    defer { isSubmitting = false; token = "" }
    do { try await connect(credentials); return true }
    catch { self.error = error.localizedDescription; return false }
  }
}
