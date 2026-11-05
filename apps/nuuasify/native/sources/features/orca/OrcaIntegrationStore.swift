import Combine
import Foundation

@MainActor final class OrcaIntegrationStore: ObservableObject {
  private let operations: NativeOperations
  @Published private(set) var state: OrcaSnapshot?
  @Published var draft = OrcaConfiguration()
  @Published private(set) var busy: Set<String> = []
  @Published private(set) var error = ""
  private var draftConfigRevision = 0
  private var savedConfiguration = OrcaConfiguration()

  init(operations: NativeOperations) { self.operations = operations }

  var hasChanges: Bool { draft != savedConfiguration }
  var validationMessage: String? { OrcaConfigurationPolicy.validationMessage(draft) }
  var canSave: Bool { state != nil && hasChanges && validationMessage == nil && !isSaving }
  var isSaving: Bool { busy.contains("orca-configure") }
  var isDiscovering: Bool { busy.contains("orca-discover") }
  var repositories: [OrcaRepository] { state?.repositories ?? [] }
  var jobs: [OrcaJob] { state?.jobs ?? [] }
  var recentJobs: [OrcaJob] { Array(jobs.prefix(20)) }
  var additionalJobCount: Int { max(0, jobs.count - recentJobs.count) }
  var connectionError: String { error.isEmpty ? state?.error ?? "" : error }

  @discardableResult func receive(_ value: JSONValue) -> Bool {
    guard let next = OrcaSnapshot(value), next.revision > (state?.revision ?? -1) else { return false }
    let preserveDraft = hasChanges
    state = next
    if !preserveDraft {
      draft = next.config
      savedConfiguration = next.config
      draftConfigRevision = next.configRevision
    }
    return true
  }

  func load() async { _ = await request("orca-state") }
  func discover() async { _ = await request("orca-discover") }

  func save() async {
    guard canSave else { return }
    let submitted = draft
    let normalized = OrcaConfigurationPolicy.normalized(submitted)
    let expectedRevision = draftConfigRevision
    guard let data = try? JSONEncoder().encode(normalized),
      let config = try? JSONDecoder().decode(JSONValue.self, from: data) else { return }
    guard await request("orca-configure", .object([
      "config": config, "expectedConfigRevision": .number(Double(expectedRevision)),
    ])) != nil else { return }
    // An event may precede the reply. Only acknowledge a configuration the core accepted.
    if draft == submitted, let state, state.configRevision >= expectedRevision,
      state.config == normalized {
      draft = state.config
      savedConfiguration = state.config
      draftConfigRevision = state.configRevision
    }
  }

  func resetDraft() {
    guard !isSaving, let state else { return }
    draft = state.config
    savedConfiguration = state.config
    draftConfigRevision = state.configRevision
  }

  func addRoute() { draft.jiraRoutes.append(OrcaJiraRoute(host: "", project: "", repoId: "")) }
  func removeRoute(_ id: UUID) { draft.jiraRoutes.removeAll { $0.id == id } }
  func isRetrying(_ id: String) -> Bool { busy.contains("orca-retry-" + id) }
  func retry(_ id: String) async {
    guard jobs.first(where: { $0.id == id })?.canRetry == true else { return }
    _ = await request("orca-retry", .object(["jobId": .string(id)]), key: "orca-retry-" + id)
  }

  @discardableResult private func request(_ method: String, _ input: JSONValue? = nil, key: String? = nil) async -> JSONValue? {
    let key = key ?? method
    guard !busy.contains(key) else { return nil }
    busy.insert(key)
    defer { busy.remove(key) }
    do {
      let value = try await operations.request(method, input.map { [$0] } ?? [])
      guard OrcaSnapshot(value) != nil else {
        error = "Orca 연결 상태 응답을 확인하지 못했어요."
        return nil
      }
      receive(value)
      error = ""
      return value
    } catch {
      self.error = error.localizedDescription
      return nil
    }
  }
}
