import Foundation

private actor BoardReplies {
  private var replies: [CheckedContinuation<JSONValue, Never>] = []
  var calls: [(String, [JSONValue])] = []
  var count: Int { replies.count }
  func request(_ method: String, _ args: [JSONValue]) async -> JSONValue {
    calls.append((method, args))
    guard method == "workboard" else { return .null }
    return await withCheckedContinuation { replies.append($0) }
  }
  func finish(_ index: Int, _ value: JSONValue) { replies[index].resume(returning: value) }
}

@main struct WorkFlowTests {
  @MainActor static func main() async {
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message); checked += 1
    }
    let replies = BoardReplies()
    var links: [(String, Bool)] = []
    let session = NativeSession()
    let navigation = NativeNavigation()
    let operations = NativeOperations(request: { await replies.request($0, $1) }, openURL: { links.append(($0, $1)) })
    let work = WorkStore(session: session, navigation: navigation, operations: operations)
    work.selectMode("mine")
    expect(await replies.calls.isEmpty, "selecting the active work mode is a no-op")
    navigation.query = "first"
    let oldBoard = Task { await work.loadBoard() }
    while await replies.count < 1 { await Task.yield() }
    navigation.query = "latest"
    work.selectMode("reviews")
    expect(work.mode == "reviews", "mode intent updates synchronously before asynchronous loading")
    while await replies.count < 2 { await Task.yield() }
    let latest: JSONValue = .object(["cards": .array([.object(["id": .string("latest")])])])
    await replies.finish(1, latest)
    while work.board != latest { await Task.yield() }
    await replies.finish(0, .object(["cards": .array([])]))
    await oldBoard.value
    expect(work.board == latest && work.mode == "reviews", "older query response cannot replace the latest mode and board")
    let calls = await replies.calls
    expect(calls[0].1.first?["query"] == .string("first")
      && calls[1].1.first?["query"] == .string("latest")
      && calls[1].1.first?["mode"] == .string("reviews"), "each request captures its shared search and view selection")
    let beforeAccountChange = Task { await work.loadBoard() }
    while await replies.count < 3 { await Task.yield() }
    work.snapshotChanged(accountsChanged: true)
    await replies.finish(2, .null)
    await beforeAccountChange.value
    expect(work.board == latest, "snapshot/account revision invalidates an in-flight board response")
    work.openLink("https://example.test/live", background: true)
    expect(links.count == 1 && links[0].1, "work opening preserves Command background intent")
    session.demo = NativeDemoContent(snapshot: .object([:]), boards: [:])
    work.openLink("https://example.test/sample", background: false)
    expect(links.count == 1 && operations.message.hasPrefix("샘플 링크"), "demo work links never cross the OS opening boundary")
    let countBeforeDemo = await replies.calls.count
    await work.refreshWork()
    await work.loadBoard()
    await work.loadContext(WorkCard(raw: .object(["id": .string("sample"), "key": .string("DEMO-1")])))
    expect(await replies.calls.count == countBeforeDemo, "demo work operations never invoke provider commands")
    let app = AppStore(request: { _, _ in .null }, openURL: { _, _ in })
    app.query = "shared search"
    app.selectPage(.work)
    app.selectPage(.inbox)
    expect(app.query == "shared search", "cross-page navigation keeps one shared query source")
    print("native work flow tests: \(checked) passed")
  }
}
