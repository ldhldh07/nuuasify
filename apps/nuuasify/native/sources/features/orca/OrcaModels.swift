import Foundation

enum OrcaAction: String, Codable, CaseIterable {
  case off, prepare, agent
  var title: String {
    switch self {
    case .off: return "사용 안 함"
    case .prepare: return "워크트리 준비"
    case .agent: return "에이전트 시작"
    }
  }
}

enum OrcaAgent: String, Codable, CaseIterable {
  case codex, claude
  var title: String { self == .codex ? "Codex" : "Claude" }
}

struct OrcaJiraRoute: Codable, Identifiable, Equatable {
  let id = UUID()
  var host: String
  var project: String
  var repoId: String
  var titlePrefix: String
  enum CodingKeys: String, CodingKey { case host, project, repoId, titlePrefix }

  init(host: String, project: String, repoId: String, titlePrefix: String = "") {
    self.host = host
    self.project = project
    self.repoId = repoId
    self.titlePrefix = titlePrefix
  }

  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    host = try values.decode(String.self, forKey: .host)
    project = try values.decode(String.self, forKey: .project)
    repoId = try values.decode(String.self, forKey: .repoId)
    titlePrefix = try values.decodeIfPresent(String.self, forKey: .titlePrefix) ?? ""
  }

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.host == rhs.host && lhs.project == rhs.project && lhs.repoId == rhs.repoId
      && lhs.titlePrefix == rhs.titlePrefix
  }
}

struct OrcaConfiguration: Codable, Equatable {
  var enabled = false
  var reviewAction: OrcaAction = .prepare
  var assignmentAction: OrcaAction = .prepare
  var agent: OrcaAgent = .codex
  var jiraRoutes: [OrcaJiraRoute] = []
}

struct OrcaRepository: Codable, Identifiable, Equatable {
  let id: String
  let name: String
  let path: String
  let remote: String
}

enum OrcaJobStatus: String, Codable {
  case blocked, queued, dispatching, prepared, started, completed, failed
  case needsInput = "needs-input"
  case uncertain

  var title: String {
    switch self {
    case .blocked: return "설정 확인 필요"
    case .queued: return "대기 중"
    case .dispatching: return "요청 중"
    case .prepared: return "준비 완료"
    case .started: return "실행 요청 전달됨"
    case .completed: return "완료"
    case .failed: return "실패"
    case .needsInput: return "답변 필요"
    case .uncertain: return "실행 결과 확인 필요"
    }
  }
  var canRetry: Bool { self == .blocked || self == .failed }
}

struct OrcaJob: Codable, Identifiable, Equatable {
  enum Kind: String, Codable { case review, assignment }
  let id: String
  let kind: Kind
  let reference: String
  let title: String
  let status: OrcaJobStatus
  let message: String
  let worktreeId: String
  let worktreePath: String
  let agentHandle: String
  let reportReceived: Bool?
  var canRetry: Bool {
    status.canRetry && worktreeId.isEmpty && agentHandle.isEmpty && reportReceived != true
  }
}

struct OrcaSnapshot: Codable, Equatable {
  let revision: Int
  let configRevision: Int
  let config: OrcaConfiguration
  let repositories: [OrcaRepository]
  let jobs: [OrcaJob]
  let error: String

  init?(_ value: JSONValue) {
    guard let data = try? JSONEncoder().encode(value),
      let decoded = try? JSONDecoder().decode(Self.self, from: data),
      decoded.revision >= 0, decoded.configRevision >= 0 else { return nil }
    self = decoded
  }
}

enum OrcaConfigurationPolicy {
  static func normalized(_ config: OrcaConfiguration) -> OrcaConfiguration {
    var normalized = config
    normalized.jiraRoutes = config.jiraRoutes.map { route in
      var route = route
      route.host = route.host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      route.project = route.project.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
      route.titlePrefix = route.titlePrefix.trimmingCharacters(in: .whitespacesAndNewlines)
      return route
    }
    return normalized
  }

  static func validationMessage(_ config: OrcaConfiguration) -> String? {
    guard config.jiraRoutes.count <= 50 else { return "Jira 프로젝트 연결은 50개까지 저장할 수 있어요." }
    var routes: Set<String> = []
    for route in normalized(config).jiraRoutes {
      let host = route.host
      let project = route.project
      let validHost = !host.isEmpty && host.utf8.count <= 253
        && host.utf8.allSatisfy { isLetter($0) || isDigit($0) || $0 == 45 || $0 == 46 }
        && URLComponents(string: "https://" + host)?.host == host
      let validProject = !project.isEmpty && project.utf8.count <= 50
        && project.utf8.first.map { (65...90).contains($0) } == true
        && project.utf8.allSatisfy { (65...90).contains($0) || isDigit($0) || $0 == 95 }
      guard validHost, validProject, UUID(uuidString: route.repoId) != nil else {
        return "Jira 호스트, 프로젝트 키, 연결할 저장소를 입력하세요. 호스트에는 https://나 경로를 넣지 마세요."
      }
      guard route.titlePrefix.unicodeScalars.count <= 128,
        !route.titlePrefix.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) else {
        return "티켓 제목 접두어는 제어 문자 없이 128자까지 입력할 수 있어요."
      }
      guard routes.insert(host + "/" + project + "/" + route.titlePrefix.lowercased()).inserted else {
        return "같은 Jira 호스트, 프로젝트, 제목 접두어는 한 저장소에만 연결할 수 있어요."
      }
    }
    return nil
  }

  private static func isLetter(_ value: UInt8) -> Bool { (97...122).contains(value) || (65...90).contains(value) }
  private static func isDigit(_ value: UInt8) -> Bool { (48...57).contains(value) }
}
