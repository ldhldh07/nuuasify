import Foundation

private actor Requests {
  var calls: [String] = []
  let state: JSONValue
  init(state: JSONValue) { self.state = state }
  func request(_ method: String, _ arguments: [JSONValue]) -> JSONValue {
    calls.append(method)
    return method == "state" ? state : .null
  }
}
private final class IntentLog: @unchecked Sendable {
  private let lock = NSLock()
  private var intents: [String] = []
  func append(_ value: String) { lock.lock(); defer { lock.unlock() }; intents.append(value) }
  var values: [String] { lock.lock(); defer { lock.unlock() }; return intents }
}
@main struct NavigationParityTests {
  @MainActor static func main() async {
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message)
      checked += 1
    }
    let empty: JSONValue = .object(["accounts": .array([]), "notifications": .array([]), "settings": .object([:])])
    let requests = Requests(state: empty)
    let store = AppStore(request: { await requests.request($0, $1) }, openURL: { _, _ in })
    await store.start()
    store.inbox.focusedNotificationID = "old:focus"
    store.query = "new query"
    expect(store.inbox.focusedNotificationID == nil, "changing search clears the previous keyboard target")
    store.inbox.focusedNotificationID = "current:focus"
    store.query = "new query"
    expect(store.inbox.focusedNotificationID == "current:focus", "assigning the same search is a no-op")
    store.query = ""
    expect(store.inbox.focusedNotificationID == nil, "clearing search also clears keyboard focus")
    let log = IntentLog()
    let observer = NotificationCenter.default.addObserver(
      forName: Notification.Name("nuuasify.presentation"), object: nil, queue: nil
    ) { event in if let value = event.object as? String { log.append(value) } }
    defer { NotificationCenter.default.removeObserver(observer) }
    await store.refresh()
    expect(log.values == ["account-dialog"], "refresh without accounts requests the existing connection UI intent")
    expect(!(await requests.calls).contains("refresh"), "account-free refresh never calls the provider boundary")
    await store.refresh()
    expect(log.values.count == 2, "repeated account-free refresh can reopen a previously closed dialog")
    store.startDemo(NativeDemoContent(snapshot: empty, boards: [:]))
    await store.refresh()
    expect(log.values.count == 2 && store.operations.message == "데모에서는 자동으로 샘플을 갱신하지 않아요.",
      "demo refresh retains its sample-only feedback without opening connection UI")
    print("Swift navigation parity tests passed: \(checked)")
  }
}
