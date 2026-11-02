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
}
impl Peer {
    fn new(block: bool) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let replies = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(AtomicBool::new(!block));
        let stopped = Arc::new(AtomicBool::new(false));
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
                assert!(["notifications", "profile"].contains(&input["method"].as_str().unwrap()));
                count.fetch_add(1, Ordering::Release);
                while !ready.load(Ordering::Acquire) && !stop.load(Ordering::Acquire) {
                    thread::sleep(Duration::from_millis(2));
                }
                let body = if input["method"] == "profile" {
                    r#"{"ok":true,"value":{"userId":"7","name":"Fixture"}}"#
                } else {
                    r#"{"ok":true,"value":{"items":[{"id":"synthetic","accountId":"unused","product":"gitlab","title":"Synthetic","read":false}],"truncated":false,"continuation":null}}"#
                };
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
}
impl Fixture {
    fn new(account: bool, block: bool) -> Self {
        // macOS Unix socket paths are limited to 104 bytes.
        let directory = PathBuf::from("/tmp").join(format!("nuuasify-rt-{}", uuid::Uuid::new_v4()));
        let mut store = AccountStore::with_cipher(
            directory.clone(),
            Cipher::with_key("AAAAAAAAAAAAAAAAAAAAAA==").unwrap(),
        )
        .unwrap();
        if account {
            store.add(&json!({"provider":"gitlab","baseUrl":"https://synthetic.invalid","token":"synthetic-only","storage":"session"}), &json!({"userId":"7","name":"Fixture"})).unwrap();
        }
        let peer = Peer::new(block);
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
            Arc::new(Mutex::new(store)),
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
        }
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
    f.runtime.dispatch("online", json!(true)).unwrap();
    f.runtime.dispatch("show", Value::Null).unwrap();
    thread::sleep(Duration::from_millis(120));
    assert_eq!(f.peer.calls.load(Ordering::Acquire), 0);
    let scheduled = Instant::now();
    f.runtime.dispatch("ready", Value::Null).unwrap();
    f.runtime.dispatch("ready", Value::Null).unwrap();
    thread::sleep(Duration::from_millis(40));
    assert_eq!(f.peer.calls.load(Ordering::Acquire), 0);
    until(|| f.peer.calls.load(Ordering::Acquire) > 0);
    assert!(scheduled.elapsed() >= Duration::from_millis(100));
    let cancelled = Fixture::new(true, false);
    cancelled.runtime.dispatch("ready", Value::Null).unwrap();
    cancelled.runtime.stop();
    thread::sleep(Duration::from_millis(150));
    assert_eq!(cancelled.peer.calls.load(Ordering::Acquire), 0);
    assert!(!cancelled.runtime.started.load(Ordering::Acquire));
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
