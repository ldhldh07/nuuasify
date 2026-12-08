import Foundation

struct AccountRecovery {
  let account: ConnectedAccount
  let isOnline: Bool

  var needsCredentialReview: Bool {
    guard isOnline else { return false }
    return Self.needsCredentialReview(error: account.error)
  }
  var icon: String {
    if needsCredentialReview { return "key" }
    return isOnline && account.error.contains("일시적인 오류") ? "exclamationmark.triangle" : "wifi.exclamationmark"
  }
  var message: String {
    if !isOnline { return "인터넷이 연결되면 다시 시도할 수 있어요." }
    if needsCredentialReview {
      if account.provider == "figma" {
        return "토큰 만료와 범위, 등록한 파일의 접근 권한을 확인해 주세요. 토큰을 바꿨다면 기존 연결을 해제한 뒤 다시 연결해 주세요."
      }
      return "다시 연결해도 계속되면 로그인 이메일, 토큰 만료와 범위, 서비스 접근 권한을 확인해 주세요. 토큰을 바꿨다면 계정 화면에서 기존 연결을 해제한 뒤 새 토큰으로 다시 연결해 주세요."
    }
    if account.error.contains("일시적인 오류") {
      return "서비스에서 일시적인 오류가 발생했어요. 토큰을 바꾸기 전에 잠시 후 다시 시도해 주세요."
    }
    return "인터넷 연결과 서비스 상태를 확인한 뒤 다시 시도해 주세요."
  }
  var tokenPage: URL? {
    guard needsCredentialReview else { return nil }
    return Self.tokenPage(provider: account.provider, baseURL: account.raw["baseUrl"].string)
  }
  static func needsCredentialReview(error: String) -> Bool {
    error.contains("HTTP 401") || error.contains("토큰 범위")
      || error.contains("인증에 실패") || error.contains("회사 계정과 권한")
  }
  static let helpPage = URL(string: "https://github.com/ldhldh07/nuuasify/blob/main/apps/nuuasify/README.md#계정-연결")!

  static func tokenPage(provider: String, baseURL: String) -> URL? {
    if provider == "atlassian" { return URL(string: "https://id.atlassian.com/manage-profile/security/api-tokens") }
    if provider == "figma" {
      return URL(string: "https://developers.figma.com/docs/rest-api/personal-access-tokens/#generate-a-personal-access-token")
    }
    guard provider == "gitlab", var parts = URLComponents(string: baseURL),
      parts.scheme == "https", parts.host != nil, parts.user == nil, parts.password == nil else { return nil }
    parts.path = "/-/user_settings/personal_access_tokens"
    parts.query = nil
    parts.fragment = nil
    return parts.url
  }
}
