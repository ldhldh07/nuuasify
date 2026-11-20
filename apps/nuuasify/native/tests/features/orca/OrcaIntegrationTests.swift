import Foundation

private actor OrcaRequests {
  var calls: [(String, [JSONValue])] = []
  var response: JSONValue = .null
  var failure = false
  var delayed = false
  private var continuation: CheckedContinuation<Void, Never>?
  var waiting: Bool { continuation != nil }
  func respond(_ value: JSONValue) { response = value }
  func fail(_ value: Bool) { failure = value }
  func delay() { delayed = true }
  func finish() { delayed = false; continuation?.resume(); continuation = nil }
  func request(_ method: String, _ args: [JSONValue]) async throws -> JSONValue {
    calls.append((method, args))
    let value = response
    if delayed { await withCheckedContinuation { continuation = $0 } }
    if failure { throw NSError(domain: "synthetic", code: 1, userInfo: [NSLocalizedDescriptionKey: "합성 연결 실패"]) }
    return value
  }
}

private func state(_ revision: Int, configRevision: Int = 0, enabled: Bool = false,
  jobs: [JSONValue] = [], routes: [JSONValue] = []) -> JSONValue {
  .object([
    "revision": .number(Double(revision)), "configRevision": .number(Double(configRevision)),
    "config": .object([
      "enabled": .bool(enabled), "reviewAction": .string("prepare"),
      "assignmentAction": .string("prepare"), "agent": .string("codex"), "jiraRoutes": .array(routes),
    ]),
    "repositories": .array([.object([
      "id": .string("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), "name": .string("합성 저장소"),
      "path": .string("/synthetic/repo"), "remote": .string("https://git.example.test/team/repo.git"),
    ])]), "jobs": .array(jobs), "error": .string(""),
  ])
}

private func job(_ id: String, _ status: String, worktreeID: String = "", agentHandle: String = "",
  reportReceived: Bool = false) -> JSONValue {
  .object([
    "id": .string(id), "kind": .string("review"), "reference": .string("!17"),
    "title": .string("합성 리뷰"), "status": .string(status), "message": .string(""),
    "worktreeId": .string(worktreeID), "worktreePath": .string(""), "agentHandle": .string(agentHandle),
    "reportReceived": .bool(reportReceived),
  ])
}

@main struct OrcaIntegrationTests {
  @MainActor static func main() async {
    var checked = 0
    func expect(_ value: Bool, _ message: String) {
      precondition(value, message); checked += 1
    }
    let requests = OrcaRequests()
    let operations = NativeOperations(request: { try await requests.request($0, $1) }, openURL: { _, _ in })
    let store = OrcaIntegrationStore(operations: operations)
    expect(!store.draft.enabled && store.draft.reviewAction == .prepare && store.draft.agent == .codex,
      "automation starts disabled with prepare actions and Codex")
    expect(!store.canSave, "unknown server configuration cannot be overwritten")
    let legacyRoute: JSONValue = .object([
      "host": .string("jira.example.test"), "project": .string("QA"),
      "repoId": .string("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
    ])
    let legacySnapshot = OrcaSnapshot(state(0, routes: [legacyRoute]))
    expect(legacySnapshot?.config.jiraRoutes.first?.titlePrefix == "",
      "saved routes predating title rules decode as project defaults")
    var titleRoutes = OrcaConfiguration()
    titleRoutes.jiraRoutes = [
      OrcaJiraRoute(host: "jira.example.test", project: "QA", repoId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
      OrcaJiraRoute(host: "jira.example.test", project: "QA", repoId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", titlePrefix: " [Portal] "),
    ]
    expect(OrcaConfigurationPolicy.validationMessage(titleRoutes) == nil,
      "one Jira project accepts both a project default and title-specific repository")
    let normalizedTitles = OrcaConfigurationPolicy.normalized(titleRoutes)
    expect(normalizedTitles.jiraRoutes[1].titlePrefix == "[Portal]",
      "title rule normalization trims outer whitespace without changing display text")
    let encodedTitles = try! JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(normalizedTitles))
    expect(encodedTitles["jiraRoutes"].array[1]["titlePrefix"] == .string("[Portal]"),
      "title rules use the backend titlePrefix wire key")
    var differentTitleRule = titleRoutes.jiraRoutes[0]
    differentTitleRule.titlePrefix = "[Portal]"
    expect(titleRoutes.jiraRoutes[0] != differentTitleRule, "title rules participate in draft equality")
    titleRoutes.jiraRoutes.append(OrcaJiraRoute(host: "JIRA.example.test", project: "qa",
      repoId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", titlePrefix: "[portal]"))
    expect(OrcaConfigurationPolicy.validationMessage(titleRoutes) != nil,
      "case variants of the same title rule cannot target different repositories")
    titleRoutes.jiraRoutes.removeLast()
    titleRoutes.jiraRoutes[1].titlePrefix = String(repeating: "가", count: 128)
    expect(OrcaConfigurationPolicy.validationMessage(titleRoutes) == nil,
      "title rules accept the maximum Unicode scalar length")
    titleRoutes.jiraRoutes[1].titlePrefix += "가"
    expect(OrcaConfigurationPolicy.validationMessage(titleRoutes) != nil,
      "title rules reject prefixes exceeding 128 Unicode scalars")
    titleRoutes.jiraRoutes[1].titlePrefix = "[Portal]\u{0000}"
    expect(OrcaConfigurationPolicy.validationMessage(titleRoutes) != nil,
      "title rules reject control characters")
    await requests.respond(state(1))
    await store.load()
    expect(store.state?.revision == 1 && store.repositories.count == 1, "initial state decodes repository discovery")
    var call = await requests.calls.last
    expect(call?.0 == "orca-state" && call?.1 == [], "state uses the no-argument runtime contract")
    store.draft.enabled = true
    store.receive(state(2, jobs: [job("running", "started")]))
    expect(store.draft.enabled && store.hasChanges && store.jobs.first?.status == .started,
      "job updates preserve unsaved configuration while updating displayed progress")
    expect(!store.receive(state(1, enabled: true)) && store.state?.revision == 2,
      "stale snapshots cannot roll server state backward")
    expect(!store.receive(.null) && store.state?.revision == 2, "malformed snapshots preserve the last known state")
    await requests.fail(true)
    await store.save()
    expect(store.draft.enabled && store.hasChanges && !store.isSaving && !store.error.isEmpty,
      "save failure preserves the draft and clears busy state")
    call = await requests.calls.last
    expect(call?.0 == "orca-configure" && call?.1.first?["expectedConfigRevision"] == .number(0),
      "save carries the configuration revision originally edited")
    expect(call?.1.first?["config"]["enabled"] == .bool(true), "save sends the typed draft")
    await requests.fail(false)
    await requests.respond(state(3, configRevision: 1, enabled: true))
    await requests.delay()
    let save = Task { await store.save() }
    while !(await requests.waiting) { await Task.yield() }
    let countBeforeDuplicate = await requests.calls.count
    await store.save()
    expect(await requests.calls.count == countBeforeDuplicate, "duplicate saves are suppressed while pending")
    // The accepted event may arrive before the request finishes.
    store.receive(state(4, configRevision: 1, enabled: true, jobs: [job("running", "completed")]))
    await requests.finish()
    await save.value
    expect(!store.hasChanges && !store.isSaving && store.state?.revision == 4,
      "late save reply acknowledges accepted config without replacing newer job state")
    store.draft.enabled = false
    store.receive(state(5, configRevision: 2, enabled: true))
    await requests.fail(true)
    await store.save()
    call = await requests.calls.last
    expect(call?.1.first?["expectedConfigRevision"] == .number(1) && store.hasChanges,
      "external config updates do not silently rebase an edited draft")
    store.resetDraft()
    expect(store.draft.enabled && !store.hasChanges, "cancel explicitly adopts current server config")
    await requests.fail(false)
    await requests.respond(state(6, configRevision: 2, enabled: true,
      jobs: [job("blocked", "blocked"), job("failed", "failed"), job("unknown", "uncertain"), job("running", "started"),
        job("failed-worktree", "failed", worktreeID: "existing"), job("failed-agent", "failed", agentHandle: "existing"),
        job("failed-reported", "failed", reportReceived: true)]))
    await store.discover()
    call = await requests.calls.last
    expect(call?.0 == "orca-discover" && call?.1 == [], "discovery is explicit and takes no arguments")
    let countBeforeUnsafeRetry = await requests.calls.count
    await store.retry("unknown")
    await store.retry("running")
    await store.retry("failed-worktree")
    await store.retry("failed-agent")
    await store.retry("failed-reported")
    expect(await requests.calls.count == countBeforeUnsafeRetry,
      "uncertain, running, previously reported and failed jobs with existing execution receipts cannot be retried")
    expect(store.jobs.first { $0.id == "failed-reported" }?.canRetry == false,
      "a failed callback received before dispatch handles arrive never exposes retry")
    await requests.delay()
    let retry = Task { await store.retry("blocked") }
    while !(await requests.waiting) { await Task.yield() }
    let countBeforeRetryDuplicate = await requests.calls.count
    await store.retry("blocked")
    expect(await requests.calls.count == countBeforeRetryDuplicate, "duplicate job retry is suppressed")
    await requests.finish()
    await retry.value
    call = await requests.calls.last
    expect(call?.0 == "orca-retry" && call?.1 == [.object(["jobId": .string("blocked")])],
      "blocked job retry sends only the job identifier")
    await store.retry("failed")
    expect(!store.isRetrying("failed"), "failed job retry clears busy state")
    store.addRoute()
    expect(store.validationMessage != nil && !store.canSave, "incomplete routes cannot be saved")
    let routeID = store.draft.jiraRoutes[0].id
    store.draft.jiraRoutes[0].host = "example.atlassian.net"
    store.draft.jiraRoutes[0].project = "TEST"
    store.draft.jiraRoutes[0].repoId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    expect(store.validationMessage == nil && store.canSave, "complete route can be saved")
    store.draft.jiraRoutes.append(OrcaJiraRoute(host: "EXAMPLE.atlassian.net", project: "test", repoId: "other"))
    expect(store.validationMessage != nil, "case variants cannot duplicate a host/project route")
    store.removeRoute(routeID)
    expect(store.draft.jiraRoutes.count == 1, "route removal targets stable draft identity")
    store.resetDraft()
    let rawRoute = OrcaJiraRoute(host: "  JIRA.Example.Test  ", project: " qa_test ",
      repoId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
    store.draft.jiraRoutes = [rawRoute]
    expect(store.validationMessage == nil, "normalizable input follows the backend host/project grammar")
    await requests.fail(true)
    await store.save()
    expect(store.draft.jiraRoutes == [rawRoute] && store.hasChanges,
      "failed save preserves the user's raw host and project draft")
    call = await requests.calls.last
    let normalizedRoute = call?.1.first?["config"]["jiraRoutes"].array.first
    expect(normalizedRoute?["host"] == .string("jira.example.test")
      && normalizedRoute?["project"] == .string("QA_TEST"),
      "the command payload normalizes host and project before saving")
    let acceptedRoute: JSONValue = .object(["host": .string("jira.example.test"),
      "project": .string("QA_TEST"), "repoId": .string("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")])
    await requests.fail(false)
    await requests.respond(state(7, configRevision: 3, enabled: true, routes: [acceptedRoute]))
    await requests.delay()
    let normalizedSave = Task { await store.save() }
    while !(await requests.waiting) { await Task.yield() }
    store.receive(state(8, configRevision: 3, enabled: true,
      jobs: [job("normalized", "completed")], routes: [acceptedRoute]))
    await requests.finish()
    await normalizedSave.value
    expect(!store.hasChanges && store.draft.jiraRoutes[0].host == "jira.example.test"
      && store.draft.jiraRoutes[0].project == "QA_TEST" && store.state?.revision == 8,
      "normalized accepted config is acknowledged even when a newer event precedes the reply")
    store.draft.jiraRoutes[0].host = "  JIRA.Example.Test  "
    store.draft.jiraRoutes[0].project = " qa_test "
    await requests.respond(state(8, configRevision: 3, enabled: true, routes: [acceptedRoute]))
    await store.save()
    expect(!store.hasChanges && store.draft.jiraRoutes[0].host == "jira.example.test"
      && store.draft.jiraRoutes[0].project == "QA_TEST",
      "normalization-only saves acknowledge unchanged accepted configuration revisions")
    var invalid = store.draft
    invalid.jiraRoutes[0].project = "QA-BAD"
    expect(OrcaConfigurationPolicy.validationMessage(invalid) != nil, "project grammar rejects dashes like the Rust policy")
    invalid.jiraRoutes[0].project = "1QA"
    expect(OrcaConfigurationPolicy.validationMessage(invalid) != nil, "project grammar requires a leading letter")
    invalid = store.draft
    invalid.jiraRoutes[0].host = "bad_host.example"
    expect(OrcaConfigurationPolicy.validationMessage(invalid) != nil, "host grammar rejects underscores")
    invalid = store.draft
    invalid.jiraRoutes[0].repoId = "not-a-repository-id"
    expect(OrcaConfigurationPolicy.validationMessage(invalid) != nil, "repository identity must be a UUID")
    let manyJobs = (0..<200).map { job("history-\($0)", "completed") }
    store.receive(state(9, configRevision: 3, enabled: true, jobs: manyJobs, routes: [acceptedRoute]))
    expect(store.jobs.count == 200 && store.recentJobs.count == 20 && store.additionalJobCount == 180,
      "rendering is bounded to twenty recent jobs while retaining the full authoritative state")
    print("Orca integration tests passed (\(checked) checks).")
  }
}
