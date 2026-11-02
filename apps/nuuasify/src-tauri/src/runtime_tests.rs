use super::*;
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    os::unix::{
        fs::{symlink, MetadataExt, PermissionsExt},
        net::UnixStream,
    },
    path::Path,
    thread::{self, JoinHandle},
    time::Instant,
};

fn until(mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while !condition() {
        assert!(Instant::now() < deadline, "owned test operation timed out");
        thread::sleep(Duration::from_millis(3));
    }
}

struct Peer {
    endpoint: String,
    calls: Arc<AtomicUsize>,
    replies: Arc<AtomicUsize>,
    release: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    requests: Arc<Mutex<Vec<Value>>>,
}
impl Peer {
    fn new(block: bool) -> Self {
        Self::responding(block, |input| {
            assert!(["notifications", "profile"].contains(&input["method"].as_str().unwrap()));
            if input["method"] == "profile" {
                json!({"ok":true,"value":{"userId":"7","name":"Fixture"}})
            } else {
                json!({"ok":true,"value":{"items":[{"id":"synthetic","accountId":input["account"]["id"],"product":"gitlab","title":"Synthetic","read":false}],"truncated":false,"continuation":null}})
            }
        })
    }
    fn responding(block: bool, response: impl Fn(&Value) -> Value + Send + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let replies = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(AtomicBool::new(!block));
        let stopped = Arc::new(AtomicBool::new(false));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let recorded = requests.clone();
        let (count, answered, ready, stop) = (
            calls.clone(),
            replies.clone(),
            release.clone(),
            stopped.clone(),
        );
        let thread = thread::spawn(move || {
            while !stop.load(Ordering::Acquire) {
                let (mut stream, _) = match listener.accept() {
                    Ok(pair) => pair,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(2));
                        continue;
                    }
                    Err(error) => panic!("owned fixture listener failed: {error}"),
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" {
                        break;
                    }
                    if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = value.trim().parse::<usize>().unwrap();
                    }
                }
                assert!(length < 65536);
                let mut bytes = vec![0; length];
                reader.read_exact(&mut bytes).unwrap();
                let input: Value = serde_json::from_slice(&bytes).unwrap();
                assert!(input["account"].get("token").is_none());
                recorded.lock().unwrap().push(input.clone());
                count.fetch_add(1, Ordering::Release);
                while !ready.load(Ordering::Acquire) && !stop.load(Ordering::Acquire) {
                    thread::sleep(Duration::from_millis(2));
                }
                let body = serde_json::to_string(&response(&input)).unwrap();
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                answered.fetch_add(1, Ordering::Release);
            }
        });
        Self {
            endpoint,
            calls,
            replies,
            release,
            stopped,
            thread: Some(thread),
            requests,
        }
    }
}
impl Drop for Peer {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        self.release.store(true, Ordering::Release);
        let result = self.thread.take().unwrap().join();
        if !thread::panicking() {
            result.unwrap();
        }
    }
}

struct Fixture {
    runtime: Arc<Runtime>,
    directory: PathBuf,
    events: Arc<Mutex<Vec<Value>>>,
    peer: Peer,
    store: Arc<Mutex<AccountStore>>,
}
impl Fixture {
    fn new(account: bool, block: bool) -> Self {
        let fixture = Self::with_peer(Peer::new(block));
        if account {
            fixture.account("gitlab");
        }
        fixture
    }
    fn with_peer(peer: Peer) -> Self {
        // macOS Unix socket paths are limited to 104 bytes.
        let directory = PathBuf::from("/tmp").join(format!("nuuasify-rt-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(Mutex::new(
            AccountStore::with_cipher(
                directory.clone(),
                Cipher::with_key("AAAAAAAAAAAAAAAAAAAAAA==").unwrap(),
            )
            .unwrap(),
        ));
        let events = Arc::new(Mutex::new(Vec::new()));
        let recorded = events.clone();
        let callback: Callback = Arc::new(move |value| recorded.lock().unwrap().push(value));
        let closed = Arc::new(AtomicBool::new(false));
        let event_closed = closed.clone();
        let emit_callback = callback.clone();
        let emit = Arc::new(move |event: &str, value: Value| {
            if !event_closed.load(Ordering::Acquire) {
                emit_callback(json!({"event":event,"value":value}));
            }
        });
        let service = NativeService::new(
            store.clone(),
            Arc::new(Providers::with_test_transport(&peer.endpoint).unwrap()),
            emit,
        );
        let runtime = Arc::new(Runtime {
            service,
            callback,
            closed,
            arrivals: Arc::new(Mutex::new(Arrivals::default())),
            started: AtomicBool::new(false),
            ready_scheduled: AtomicBool::new(false),
            lifecycle: Mutex::new(()),
            active_requests: AtomicUsize::new(0),
            server: Mutex::new(None),
            sequence: AtomicU64::new(1),
            pending: Mutex::new(HashMap::new()),
        });
        Self {
            runtime,
            directory,
            events,
            peer,
            store,
        }
    }
    fn account(&self, provider: &str) -> String {
        account_store::add(&self.store, &json!({"provider":provider,"baseUrl":"https://synthetic.invalid","username":"synthetic@example.invalid","token":"synthetic-only","storage":"session"}), &json!({"userId":"7","name":"Fixture","siteHostname":"team.atlassian.net","siteCloudId":"synthetic-cloud"})).unwrap()
    }
    fn socket(&self) -> PathBuf {
        self.directory.join("agent/control.sock")
    }
    fn serve(&self) {
        *self.runtime.server.lock().unwrap() =
            Some(control::Server::start(self.socket(), Arc::downgrade(&self.runtime)).unwrap());
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.runtime.stop();
        self.peer.release.store(true, Ordering::Release);
        let _ = fs::remove_dir_all(&self.directory);
    }
}

#[test]
fn renderer_ready_is_the_only_start_barrier_and_shutdown_cancels_its_delay() {
    let f = Fixture::new(true, false);
    let start_gate = f.runtime.lifecycle.lock().unwrap();
    let owners = Arc::strong_count(&f.runtime);
    f.runtime.dispatch("online", json!(true)).unwrap();
    f.runtime.dispatch("show", Value::Null).unwrap();
    assert!(!f.runtime.ready_scheduled.load(Ordering::Acquire));
    assert!(!f.runtime.started.load(Ordering::Acquire));
    assert_eq!(f.peer.calls.load(Ordering::Acquire), 0);
    let scheduled = Instant::now();
    f.runtime.dispatch("ready", Value::Null).unwrap();
    f.runtime.dispatch("ready", Value::Null).unwrap();
    // The lifecycle gate, rather than a short sleep, keeps the single ready
    // worker from starting even if CI deschedules this test for over 100ms.
    assert!(f.runtime.ready_scheduled.load(Ordering::Acquire));
    assert_eq!(Arc::strong_count(&f.runtime), owners + 1);
    assert!(!f.runtime.started.load(Ordering::Acquire));
    assert_eq!(f.peer.calls.load(Ordering::Acquire), 0);
    drop(start_gate);
    until(|| f.peer.calls.load(Ordering::Acquire) > 0);
    assert!(scheduled.elapsed() >= Duration::from_millis(100));

    let cancelled = Fixture::new(true, false);
    let cancel_gate = cancelled.runtime.lifecycle.lock().unwrap();
    let owners = Arc::strong_count(&cancelled.runtime);
    cancelled.runtime.dispatch("ready", Value::Null).unwrap();
    assert_eq!(Arc::strong_count(&cancelled.runtime), owners + 1);
    // Exercise the delayed worker's already-closed branch deterministically.
    // The in-flight shutdown test covers public Runtime::stop. This fixture
    // has no server/pending requests and its service has never started. Stop
    // that service explicitly because Runtime::stop will see closed=true.
    cancelled.runtime.service.stop();
    cancelled.runtime.closed.store(true, Ordering::Release);
    drop(cancel_gate);
    // The worker owns the only extra Runtime Arc, so this waits for completion
    // rather than assuming a fixed sleep was long enough for it to run.
    until(|| Arc::strong_count(&cancelled.runtime) == owners);
    assert_eq!(cancelled.peer.calls.load(Ordering::Acquire), 0);
    assert!(!cancelled.runtime.started.load(Ordering::Acquire));
    assert!(cancelled.runtime.dispatch("ready", Value::Null).is_err());
}

#[test]
fn cli_socket_is_private_and_preserves_live_socket_regular_files_and_symlinks() {
    let f = Fixture::new(false, false);
    f.serve();
    assert_eq!(
        fs::metadata(f.socket().parent().unwrap()).unwrap().mode() & 0o777,
        0o700
    );
    assert_eq!(fs::metadata(f.socket()).unwrap().mode() & 0o777, 0o600);
    let inode = fs::metadata(f.socket()).unwrap().ino();
    assert!(control::Server::start(f.socket(), Arc::downgrade(&f.runtime)).is_err());
    assert_eq!(fs::metadata(f.socket()).unwrap().ino(), inode);
    let status = cli::send(
        &json!({"command":"status"}),
        &f.socket(),
        Duration::from_secs(2),
    )
    .unwrap();
    assert_eq!(status["accounts"], json!([]));
    let file = f.directory.join("agent/normal");
    fs::write(&file, "keep").unwrap();
    assert!(control::Server::start(file.clone(), Arc::downgrade(&f.runtime)).is_err());
    assert_eq!(fs::read(&file).unwrap(), b"keep");
    let link = f.directory.join("agent/link");
    symlink(&file, &link).unwrap();
    assert!(control::Server::start(link.clone(), Arc::downgrade(&f.runtime)).is_err());
    assert_eq!(fs::read_link(link).unwrap(), file);
    let public = f.directory.join("public");
    fs::create_dir(&public).unwrap();
    fs::set_permissions(&public, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(
        control::Server::start(public.join("control.sock"), Arc::downgrade(&f.runtime)).is_err()
    );
    f.runtime.stop();
    assert!(!f.socket().exists());
    assert!(cli::send(
        &json!({"command":"status"}),
        &f.socket(),
        Duration::from_millis(100)
    )
    .is_err());
}

#[test]
fn stopped_runtime_keeps_profile_leased_until_its_last_owner_drops() {
    // The fixture owns profile cleanup independently of the Runtime under test.
    let profile = Fixture::new(false, false);
    let runtime = Arc::new(Runtime {
        service: profile.runtime.service.clone(),
        callback: profile.runtime.callback.clone(),
        arrivals: Arc::new(Mutex::new(Arrivals::default())),
        closed: Arc::new(AtomicBool::new(false)),
        started: AtomicBool::new(false),
        ready_scheduled: AtomicBool::new(false),
        lifecycle: Mutex::new(()),
        active_requests: AtomicUsize::new(0),
        server: Mutex::new(None),
        sequence: AtomicU64::new(1),
        pending: Mutex::new(HashMap::new()),
    });
    *runtime.server.lock().unwrap() =
        Some(control::Server::start(profile.socket(), Arc::downgrade(&runtime)).unwrap());
    let observer = Arc::downgrade(&runtime);
    runtime.stop();
    assert!(!profile.socket().exists());
    assert!(control::Server::start(profile.socket(), observer.clone()).is_err());
    drop(runtime);
    assert!(observer.upgrade().is_none());
    let reopened = control::Server::start(profile.socket(), observer).unwrap();
    assert!(profile.socket().exists());
    drop(reopened);
    assert!(!profile.socket().exists());
}

#[test]
fn stopped_runtime_rejects_inflight_account_add_without_overwriting_replacement_settings() {
    let profile = Fixture::new(false, true);
    let runtime = profile.runtime.clone();
    let operation = thread::spawn(move || {
        runtime.dispatch(
            "account-add",
            json!({"provider":"gitlab","baseUrl":"https://synthetic.invalid","token":"synthetic-only","storage":"keychain"}),
        )
    });
    until(|| profile.peer.calls.load(Ordering::Acquire) > 0);
    profile.runtime.stop();
    let mut replacement = AccountStore::with_cipher(
        profile.directory.clone(),
        Cipher::with_key("AAAAAAAAAAAAAAAAAAAAAA==").unwrap(),
    )
    .unwrap();
    replacement
        .update_settings(&json!({"hideOwnActivity":false}))
        .unwrap();
    profile.peer.release.store(true, Ordering::Release);
    assert!(operation.join().unwrap().unwrap_err().contains("종료"));
    let persisted: Value =
        serde_json::from_slice(&fs::read(profile.directory.join("accounts.json")).unwrap())
            .unwrap();
    assert_eq!(persisted["accounts"], json!([]));
    assert_eq!(persisted["settings"]["hideOwnActivity"], false);
}

#[test]
fn stopped_service_poll_cannot_overwrite_replacement_settings_after_its_response() {
    let profile = Fixture::new(false, true);
    account_store::add(
        &profile.store,
        &json!({"provider":"gitlab","baseUrl":"https://synthetic.invalid","token":"synthetic-only","storage":"keychain"}),
        &json!({"userId":"7","name":"Original profile"}),
    )
    .unwrap();
    let service = profile.runtime.service.clone();
    let polling = thread::spawn(move || service.refresh(0));
    until(|| profile.peer.calls.load(Ordering::Acquire) > 0);
    profile.runtime.stop();
    let mut replacement = AccountStore::with_cipher(
        profile.directory.clone(),
        Cipher::with_key("AAAAAAAAAAAAAAAAAAAAAA==").unwrap(),
    )
    .unwrap();
    replacement
        .update_settings(&json!({"hideOwnActivity":false}))
        .unwrap();
    profile.peer.release.store(true, Ordering::Release);
    polling.join().unwrap();
    let persisted: Value =
        serde_json::from_slice(&fs::read(profile.directory.join("accounts.json")).unwrap())
            .unwrap();
    assert_eq!(persisted["settings"]["hideOwnActivity"], false);
    assert_eq!(persisted["accounts"][0]["name"], "Original profile");
}

fn raw_reply(socket: &Path, bytes: &[u8]) -> Value {
    let mut stream = UnixStream::connect(socket).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    let _ = stream.write_all(bytes);
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}
#[test]
fn cli_rejects_invalid_json_and_oversized_frames_without_losing_the_server() {
    let f = Fixture::new(false, false);
    f.serve();
    assert_eq!(raw_reply(&f.socket(), b"invalid\n")["ok"], false);
    let mut oversized = vec![b' '; 128 * 1024 + 1];
    oversized.push(b'\n');
    let response = raw_reply(&f.socket(), &oversized);
    assert_eq!(response["ok"], false);
    assert!(
        response["error"].as_str().unwrap().contains("너무 길"),
        "{response}"
    );
    assert!(cli::send(
        &json!({"command":"status"}),
        &f.socket(),
        Duration::from_secs(2)
    )
    .is_ok());
}

#[test]
fn stopped_runtime_drops_inflight_events_and_releases_pending_native_requests() {
    let f = Fixture::new(true, true);
    f.runtime.dispatch("ready", Value::Null).unwrap();
    until(|| f.peer.calls.load(Ordering::Acquire) > 0);
    f.runtime.stop();
    let before = f.events.lock().unwrap().len();
    f.peer.release.store(true, Ordering::Release);
    until(|| f.peer.replies.load(Ordering::Acquire) > 0);
    thread::sleep(Duration::from_millis(50));
    f.runtime.emit("late", Value::Null);
    assert_eq!(f.events.lock().unwrap().len(), before);
    assert!(tauri::async_runtime::block_on(f.runtime.request("show", json!([]))).is_err());

    let f = Fixture::new(false, false);
    for url in [
        "javascript:alert(1)",
        "file:///tmp/test",
        "http://example.invalid",
        "https://u:p@example.invalid",
    ] {
        assert!(f.runtime.open_external(url).is_err());
    }
    assert!(f.events.lock().unwrap().is_empty());
    let runtime = f.runtime.clone();
    let request = thread::spawn(move || runtime.open_external("https://example.invalid/synthetic"));
    until(|| !f.runtime.pending.lock().unwrap().is_empty());
    f.runtime.native_result(json!({"id":9999,"ok":true}));
    assert_eq!(f.runtime.pending.lock().unwrap().len(), 1);
    let id = *f.runtime.pending.lock().unwrap().keys().next().unwrap();
    f.runtime
        .native_result(json!({"id":id,"ok":true,"value":null}));
    assert!(request.join().unwrap().is_ok());
    let runtime = f.runtime.clone();
    let request = thread::spawn(move || runtime.open_external("https://example.invalid/stopping"));
    until(|| !f.runtime.pending.lock().unwrap().is_empty());
    f.runtime.stop();
    assert!(request.join().unwrap().is_err());
    assert!(f.runtime.pending.lock().unwrap().is_empty());
}

fn context_document() -> Value {
    json!({
        "issue":{"key":"DEMO-1","title":"Synthetic ticket","url":"https://team.atlassian.net/browse/DEMO-1","updatedAt":"2026-01-02T00:00:00Z","status":"Open","statusCategory":"new","assignedToMe":true,
            "parent":{"key":"DEMO-0","title":"Parent","url":"https://team.atlassian.net/browse/DEMO-0","raw":"private-marker"},
            "children":{"items":[{"key":"DEMO-2","title":"Child","url":"https://team.atlassian.net/browse/DEMO-2","raw":"private-marker"}],"truncated":false,"unavailable":false,"raw":"private-marker"},
            "links":[{"kind":"design","url":"https://figma.com/design/synthetic","raw":"private-marker"}],"mergeRequestLinks":[],"raw":"private-marker"},
        "description":{"text":"Synthetic external description","truncated":false,"raw":"private-marker"},
        "comments":{"items":[{"id":"comment","url":"https://team.atlassian.net/browse/DEMO-1?focusedCommentId=1","authorName":"Writer","text":"Synthetic comment","truncated":false,"raw":"private-marker"}],"total":1,"truncated":false,"unavailable":false,"raw":"private-marker"},
        "changes":{"items":[{"id":"change","timestamp":"2026-01-01T00:00:00Z","authorName":"Writer","from":"Open","to":"Done","raw":"private-marker"}],"total":1,"truncated":false,"unavailable":false,"raw":"private-marker"},
        "raw":"private-marker"
    })
}
fn context_fixture(document: Value, source_error: bool) -> Fixture {
    let peer = Peer::responding(false, move |request| {
        let value = match request["method"].as_str().unwrap() {
            "profile" => json!({"userId":"7","name":"Fixture"}),
            "enrichNotificationComments" => {
                let mut items = request["items"].as_array().unwrap().clone();
                for item in &mut items {
                    item["commentText"] = json!("Synthetic resolved comment");
                    item["commentTextUnavailable"] = json!(false);
                }
                json!(items)
            }
            "context" => document.clone(),
            "notifications" => {
                let items: Vec<_> = [
                    ("same", "jira", "https://team.atlassian.net/browse/DEMO-1"),
                    ("comment", "jira", "https://team.atlassian.net/browse/DEMO-1?focusedCommentId=1#comment-1"),
                    ("other-site", "jira", "https://other.atlassian.net/browse/DEMO-1"),
                    ("other-path", "jira", "https://team.atlassian.net/browse/DEMO-2"),
                    ("other-product", "confluence", "https://team.atlassian.net/browse/DEMO-1"),
                ].into_iter().map(|(id,product,url)|json!({"id":id,"accountId":request["account"]["id"],"product":product,"url":url,"title":id,"timestamp":"2026-01-01T00:00:00Z","read":false,"raw":"private-marker"})).collect();
                json!({"items":items,"continuation":null,"truncated":false})
            }
            "work" if source_error => {
                return json!({"ok":false,"error":{"message":"Synthetic source unavailable","status":403}})
            }
            "work" => json!({"issues":[],"mergeRequests":[]}),
            method => panic!("unexpected context fixture request: {method}"),
        };
        json!({"ok":true,"value":value})
    });
    let fixture = Fixture::with_peer(peer);
    fixture.account("atlassian");
    if source_error {
        fixture.account("gitlab");
    }
    fixture
}
fn activity(fixture: &Fixture) -> Value {
    tauri::async_runtime::block_on(
        fixture
            .runtime
            .request("ticket-context", json!([{"key":"DEMO-1"}])),
    )
    .unwrap()
}
fn keys_are(value: &Value, keys: &[&str]) {
    let actual: std::collections::BTreeSet<_> = value
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(actual, keys.iter().copied().collect());
}

#[test]
fn full_context_filters_sites_projects_and_products_and_whitelists_external_content() {
    let f = context_fixture(context_document(), false);
    f.runtime.service.refresh(0);
    let full = f.runtime.full_context(&json!({"key":"demo-1"})).unwrap();
    keys_are(
        &full,
        &[
            "readOnly",
            "online",
            "sources",
            "partial",
            "fetchedAt",
            "stale",
            "error",
            "nextRetryAt",
            "full",
            "externalContent",
            "timeline",
            "card",
            "description",
            "comments",
            "changes",
        ],
    );
    keys_are(&full["description"], &["text", "truncated", "format"]);
    keys_are(
        &full["comments"],
        &["items", "total", "truncated", "unavailable"],
    );
    keys_are(
        &full["comments"]["items"][0],
        &["id", "url", "authorName", "text", "truncated"],
    );
    keys_are(
        &full["changes"]["items"][0],
        &["id", "timestamp", "authorName", "from", "to"],
    );
    keys_are(&full["card"]["issue"]["parent"], &["key", "title", "url"]);
    keys_are(
        &full["card"]["issue"]["children"]["items"][0],
        &["key", "title", "url"],
    );
    keys_are(&full["card"]["links"][0], &["kind", "url"]);
    let ids: std::collections::BTreeSet<_> = full["card"]["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["same", "comment"].into_iter().collect());
    assert_eq!(full["card"]["notificationCount"], 2);
    assert_eq!(full["description"]["format"], "plain-text");
    assert_eq!(full["partial"], false);
    assert!(!full.to_string().contains("private-marker"));
    assert!(!full.to_string().contains("synthetic-only"));
}

#[test]
fn cli_full_context_and_renderer_activity_share_cached_query_and_null_changes() {
    let mut document = context_document();
    document["changes"] = Value::Null;
    let f = context_fixture(document, false);
    f.serve();
    let full = cli::send(
        &json!({"command":"context","params":{"key":"DEMO-1","full":true}}),
        &f.socket(),
        Duration::from_secs(2),
    )
    .unwrap();
    let ui = activity(&f);
    keys_are(
        &ui,
        &[
            "timeline",
            "fetchedAt",
            "stale",
            "error",
            "nextRetryAt",
            "partial",
            "changes",
        ],
    );
    for field in [
        "timeline",
        "fetchedAt",
        "stale",
        "error",
        "nextRetryAt",
        "partial",
        "changes",
    ] {
        assert_eq!(ui[field], full[field], "{field}");
    }
    assert_eq!(ui["changes"], Value::Null);
    assert_eq!(
        f.peer
            .requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r["method"] == "context")
            .count(),
        1
    );
    f.runtime.dispatch("online", json!(false)).unwrap();
    let stale = f.runtime.full_context(&json!({"key":"DEMO-1"})).unwrap();
    let stale_ui = activity(&f);
    assert_eq!(stale["stale"], true);
    assert_eq!(stale["online"], false);
    assert_eq!(stale["partial"], true);
    assert_eq!(stale_ui["partial"], true);
    assert_eq!(stale["fetchedAt"], full["fetchedAt"]);
    for field in ["timeline", "fetchedAt", "stale", "error", "nextRetryAt"] {
        assert_eq!(stale_ui[field], stale[field], "{field}");
    }
    assert!(stale["error"].as_str().unwrap().contains("오프라인"));
    assert_eq!(
        f.peer
            .requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r["method"] == "context")
            .count(),
        1
    );
}

#[test]
fn full_and_activity_preserve_distinct_partial_contracts_and_optional_history_flags() {
    for field in ["description", "comments"] {
        let mut document = context_document();
        document[field]["truncated"] = json!(true);
        let f = context_fixture(document, false);
        let full = f.runtime.full_context(&json!({"key":"DEMO-1"})).unwrap();
        assert_eq!(full["partial"], true, "{field}");
        assert_eq!(activity(&f)["partial"], false, "{field}");
    }
    for field in ["unavailable", "truncated"] {
        let mut document = context_document();
        document["changes"][field] = json!(true);
        document["changes"]["error"] = json!("Synthetic optional history error");
        let f = context_fixture(document, false);
        let full = f.runtime.full_context(&json!({"key":"DEMO-1"})).unwrap();
        let ui = activity(&f);
        assert_eq!(full["partial"], true);
        assert_eq!(ui["partial"], true);
        keys_are(&ui["changes"], &["unavailable", "truncated"]);
        assert_eq!(ui["changes"][field], true);
        assert_eq!(full["changes"]["error"], "Synthetic optional history error");
        assert!(ui["changes"].get("error").is_none());
    }
}

#[test]
fn source_failure_is_partial_without_staleness_and_missing_issue_errors_are_shared() {
    let f = context_fixture(context_document(), true);
    let full = f.runtime.full_context(&json!({"key":"DEMO-1"})).unwrap();
    let ui = activity(&f);
    assert_eq!(full["partial"], true);
    assert_eq!(ui["partial"], true);
    assert_eq!(full["stale"], false);
    assert_eq!(full["error"], Value::Null);
    let source = full["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["provider"] == "gitlab")
        .unwrap();
    assert_eq!(source["error"], "Synthetic source unavailable");
    let mut document = context_document();
    document["issue"] = Value::Null;
    let missing = context_fixture(document, false);
    let cli_error = missing
        .runtime
        .full_context(&json!({"key":"DEMO-1"}))
        .unwrap_err();
    let ui_error = tauri::async_runtime::block_on(
        missing
            .runtime
            .request("ticket-context", json!([{"key":"DEMO-1"}])),
    )
    .unwrap_err();
    assert_eq!(cli_error, "상세 티켓을 구성하지 못했어요.");
    assert_eq!(ui_error, cli_error);
}
