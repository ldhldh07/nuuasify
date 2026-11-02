//! Small owned-string C ABI. No callback crosses into the host; polling and
//! requests may run concurrently on the host's background executors.
use crate::{cli, runtime::Runtime, storage};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    ffi::{c_char, c_int, CStr, CString},
    fs,
    io::Write,
    os::unix::fs::MetadataExt,
    panic::{catch_unwind, AssertUnwindSafe},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
};

const MAX_EVENTS: usize = 256;
const MAX_INPUT: usize = 4 * 1024 * 1024;
const MAX_HANDLES: usize = 16;
type Registry = Mutex<HashMap<u64, Arc<Session>>>;
static SESSIONS: OnceLock<Registry> = OnceLock::new();
static NEXT_HANDLE: AtomicU64 = AtomicU64::new(1);

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    test_profile: Option<TestProfile>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TestProfile {
    directory: PathBuf,
    fixture_path: PathBuf,
}
impl TestProfile {
    fn load(self) -> Result<(PathBuf, Value), String> {
        if !self.directory.is_absolute() || !self.fixture_path.is_absolute() {
            return Err("테스트 프로필과 fixture는 절대 경로로 지정해 주세요.".into());
        }
        let metadata = fs::symlink_metadata(&self.directory)
            .map_err(|_| "테스트 프로필 폴더를 확인해 주세요.")?;
        if !metadata.is_dir()
            || metadata.uid() != unsafe { libc::getuid() }
            || metadata.mode() & 0o077 != 0
        {
            return Err("테스트 프로필은 현재 사용자 전용 폴더여야 해요.".into());
        }
        let directory =
            fs::canonicalize(&self.directory).map_err(|_| "테스트 프로필 경로를 확인해 주세요.")?;
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or("사용자 폴더를 찾지 못했어요.")?;
        let home = fs::canonicalize(home).map_err(|_| "사용자 폴더를 확인해 주세요.")?;
        for name in ["nuuasify", "Nudge"] {
            let production = home.join("Library/Application Support").join(name);
            let production = fs::canonicalize(&production).unwrap_or(production);
            if directory.starts_with(&production) || production.starts_with(&directory) {
                return Err("실제 계정 폴더를 테스트 프로필로 사용할 수 없어요.".into());
            }
        }
        let fixture_metadata = fs::symlink_metadata(&self.fixture_path)
            .map_err(|_| "테스트 fixture를 확인해 주세요.")?;
        if !fixture_metadata.is_file()
            || fixture_metadata.uid() != unsafe { libc::getuid() }
            || fixture_metadata.len() > MAX_INPUT as u64
        {
            return Err("테스트 fixture 파일을 확인해 주세요.".into());
        }
        let fixture: Value = serde_json::from_slice(
            &fs::read(self.fixture_path).map_err(|_| "테스트 fixture를 읽지 못했어요.")?,
        )
        .map_err(|_| "테스트 fixture 형식을 확인해 주세요.")?;
        // An explicit synthetic key prevents even an empty test profile from
        // opening the user's production Keychain item.
        let key = fixture["derivedKey"]
            .as_str()
            .ok_or("테스트 fixture에 합성 암호화 키를 지정해 주세요.")?;
        storage::Cipher::with_key(key)?;
        Ok((directory, fixture))
    }
}

#[derive(Default)]
struct EventQueue {
    events: VecDeque<Value>,
    closed: bool,
}
fn native_id(frame: &Value) -> Option<u64> {
    (frame["event"] == "native-request")
        .then(|| frame["value"]["id"].as_u64())
        .flatten()
}
impl EventQueue {
    fn push(&mut self, frame: Value, runtime: Option<&Runtime>) -> Option<u64> {
        if self.closed {
            return native_id(&frame);
        }
        // Full snapshots supersede earlier snapshots of their own kind. Keep
        // the newest frame at the back so unrelated events retain their order.
        let event = frame["event"].as_str().unwrap_or("");
        if matches!(event, "changed" | "work-changed") {
            self.events.retain(|old| old["event"] != event);
        }
        if self.events.len() == MAX_EVENTS {
            // A timed-out native request is no longer actionable. Never evict a
            // live one: Runtime permits at most 64 of these, below this bound.
            if let Some(runtime) = runtime {
                self.events
                    .retain(|old| native_id(old).is_none_or(|id| runtime.has_native_request(id)));
            }
            if self.events.len() == MAX_EVENTS {
                if let Some(index) = self.events.iter().position(|old| native_id(old).is_none()) {
                    self.events.remove(index);
                } else {
                    return native_id(&frame);
                }
            }
        }
        self.events.push_back(frame);
        None
    }
    fn drain(&mut self, runtime: &Runtime) -> Vec<Value> {
        self.events
            .drain(..)
            .filter(|frame| native_id(frame).is_none_or(|id| runtime.has_native_request(id)))
            .collect()
    }
}
struct Session {
    runtime: Arc<Runtime>,
    queue: Arc<Mutex<EventQueue>>,
}
impl Session {
    fn close(&self) {
        // Mark the runtime closed and wake pending host operations first. A
        // callback racing with close must observe shutdown, not a queue-full
        // rejection reported as an unrelated link-opening failure.
        self.runtime.stop();
        if let Ok(mut queue) = self.queue.lock() {
            queue.closed = true;
            queue.events.clear();
        }
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        self.close();
    }
}
fn sessions() -> &'static Registry {
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}
fn session(handle: u64) -> Result<Arc<Session>, String> {
    sessions()
        .lock()
        .map_err(|_| "서비스 상태를 확인하지 못했어요.".to_owned())?
        .get(&handle)
        .cloned()
        .ok_or("유효하지 않거나 종료된 서비스예요.".into())
}
fn open(config: Config) -> Result<Value, String> {
    let profile = config.test_profile.map(TestProfile::load).transpose()?;
    let queue = Arc::new(Mutex::new(EventQueue::default()));
    let callback_queue = queue.clone();
    let runtime_ref: Arc<OnceLock<Weak<Runtime>>> = Arc::new(OnceLock::new());
    let callback_runtime = runtime_ref.clone();
    let runtime = Runtime::spawn_native(
        move |frame| {
            let runtime = callback_runtime.get().and_then(Weak::upgrade);
            let rejected = callback_queue
                .lock()
                .ok()
                .and_then(|mut queue| queue.push(frame, runtime.as_deref()));
            // Defensive overflow failure is a completed error, never a silently
            // lost external operation left waiting for its timeout.
            if let (Some(id), Some(runtime)) = (rejected, runtime) {
                runtime.native_result(json!({"id":id,"ok":false}));
            }
        },
        profile,
    )?;
    let _ = runtime_ref.set(Arc::downgrade(&runtime));
    let session = Arc::new(Session { runtime, queue });
    let mut registry = sessions()
        .lock()
        .map_err(|_| "서비스 상태를 확인하지 못했어요.".to_owned())?;
    if registry.len() >= MAX_HANDLES {
        return Err("열려 있는 서비스를 먼저 종료해 주세요.".into());
    }
    // Allocation is serialized by the registry lock; checked arithmetic keeps
    // closed handles invalid forever, even at the integer boundary.
    let handle = NEXT_HANDLE.load(Ordering::Relaxed);
    let next = handle
        .checked_add(1)
        .ok_or("서비스를 더 이상 생성할 수 없어요.")?;
    NEXT_HANDLE.store(next, Ordering::Relaxed);
    registry.insert(handle, session);
    Ok(json!({"handle":handle}))
}
fn envelope(operation: impl FnOnce() -> Result<Value, String>) -> *mut c_char {
    let response = match catch_unwind(AssertUnwindSafe(operation)) {
        Ok(Ok(result)) => json!({"ok":true,"result":result}),
        Ok(Err(error)) => json!({"ok":false,"error":error}),
        Err(_) => json!({"ok":false,"error":"서비스 요청을 처리하지 못했어요."}),
    };
    // JSON always escapes embedded NUL bytes, so it is a valid C string.
    CString::new(response.to_string()).unwrap().into_raw()
}
unsafe fn input<'a>(pointer: *const c_char, max: usize) -> Result<&'a str, String> {
    if pointer.is_null() {
        return Err("요청 문자열이 없어요.".into());
    }
    if unsafe { libc::strnlen(pointer, max + 1) } > max {
        return Err("요청 문자열이 너무 길어요.".into());
    }
    unsafe { CStr::from_ptr(pointer) }
        .to_str()
        .map_err(|_| "요청 문자열은 UTF-8이어야 해요.".into())
}

/// # Safety
/// `config_json` must point to a valid NUL-terminated UTF-8 string for this call.
#[no_mangle]
pub unsafe extern "C" fn nuuasify_core_open(config_json: *const c_char) -> *mut c_char {
    envelope(|| {
        let config = serde_json::from_str(unsafe { input(config_json, 16 * 1024)? })
            .map_err(|_| "서비스 설정 형식을 확인해 주세요.")?;
        open(config)
    })
}
/// # Safety
/// Both strings must remain valid and NUL-terminated for the duration of the call.
#[no_mangle]
pub unsafe extern "C" fn nuuasify_core_request(
    handle: u64,
    method: *const c_char,
    args_json: *const c_char,
) -> *mut c_char {
    envelope(|| {
        let session = session(handle)?;
        let method = unsafe { input(method, 128)? };
        let args = serde_json::from_str(unsafe { input(args_json, MAX_INPUT)? })
            .map_err(|_| "서비스 요청 인수를 확인해 주세요.")?;
        session.runtime.request_blocking(method, args)
    })
}
#[no_mangle]
pub extern "C" fn nuuasify_core_poll(handle: u64) -> *mut c_char {
    envelope(|| {
        let session = session(handle)?;
        if session.runtime.is_closed() {
            return Err("앱이 종료 중이에요.".into());
        }
        let frames = session
            .queue
            .lock()
            .map_err(|_| "서비스 이벤트를 읽지 못했어요.")?
            .drain(&session.runtime);
        Ok(json!(frames))
    })
}
#[no_mangle]
pub extern "C" fn nuuasify_core_close(handle: u64) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        let session = sessions().lock().ok().and_then(|mut r| r.remove(&handle));
        if let Some(session) = session {
            session.close();
        }
    }));
}
/// # Safety
/// Pass NULL or a string returned by this library, exactly once. Host-owned or
/// previously freed pointers are invalid, as with any C allocator boundary.
#[no_mangle]
pub unsafe extern "C" fn nuuasify_core_string_free(string: *mut c_char) {
    if !string.is_null() {
        drop(unsafe { CString::from_raw(string) });
    }
}
fn run_cli(args: Vec<String>) -> Result<i32, String> {
    match args.first().map(String::as_str) {
        Some("--storage") => {
            storage::run_storage(args.get(1).map(String::as_str).unwrap_or(""))?;
            Ok(0)
        }
        Some("--install-cli") => {
            let result = (|| {
                let app = std::env::current_exe()
                    .ok()
                    .and_then(|path| cli::app_path(&path))
                    .ok_or("설치한 nuuasify 앱에서 CLI를 설치할 수 있어요.")?;
                let mut bin = None;
                let mut update_profile = true;
                let mut args = args.into_iter().skip(1);
                while let Some(flag) = args.next() {
                    match flag.as_str() {
                        "--no-path" => update_profile = false,
                        "--bin-dir" => {
                            let path =
                                PathBuf::from(args.next().ok_or("CLI 설치 경로를 지정해 주세요.")?);
                            bin = Some(if path.is_absolute() {
                                path
                            } else {
                                std::env::current_dir()
                                    .map_err(|_| "현재 경로를 확인하지 못했어요.")?
                                    .join(path)
                            });
                        }
                        _ => return Err("지원하지 않는 CLI 설치 인수예요.".to_owned()),
                    }
                }
                cli::install_options(&app, bin, update_profile)
            })();
            match result {
                Ok(value) => {
                    println!("{}", json!({"ok":true,"result":value}));
                    Ok(0)
                }
                Err(error) => {
                    println!("{}", json!({"ok":false,"error":error}));
                    Ok(1)
                }
            }
        }
        _ => cli::run(args),
    }
}
/// # Safety
/// `argv` must point to `argc` valid NUL-terminated UTF-8 strings. Arguments omit
/// the executable and --cli; --storage/--install-cli are forwarded with flags.
#[no_mangle]
pub unsafe extern "C" fn nuuasify_core_cli(argc: c_int, argv: *const *const c_char) -> c_int {
    let result = catch_unwind(AssertUnwindSafe(|| {
        if !(0..=1024).contains(&argc) || (argc != 0 && argv.is_null()) {
            return Err("CLI 인수를 확인해 주세요.".to_owned());
        }
        let mut args = Vec::with_capacity(argc as usize);
        for i in 0..argc as usize {
            args.push(unsafe { input(*argv.add(i), MAX_INPUT)? }.to_owned());
        }
        run_cli(args)
    }));
    let code = match result {
        Ok(Ok(code)) => code,
        Ok(Err(error)) => {
            eprintln!("{error}");
            1
        }
        Err(_) => {
            eprintln!("CLI 요청을 처리하지 못했어요.");
            1
        }
    };
    // Swift exits through libc, so Rust's process-exit stdout cleanup does not
    // run. In particular storage JSON deliberately has no trailing newline.
    let flushed = std::io::stdout()
        .flush()
        .and_then(|_| std::io::stderr().flush());
    if flushed.is_err() {
        1
    } else {
        code
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{os::unix::fs::DirBuilderExt, ptr, thread};

    fn decoded(pointer: *mut c_char) -> Value {
        assert!(!pointer.is_null());
        let value =
            serde_json::from_str(unsafe { CStr::from_ptr(pointer) }.to_str().unwrap()).unwrap();
        unsafe { nuuasify_core_string_free(pointer) };
        value
    }
    fn request(handle: u64, method: &str, args: Value) -> Value {
        let method = CString::new(method).unwrap();
        let args = CString::new(args.to_string()).unwrap();
        decoded(unsafe { nuuasify_core_request(handle, method.as_ptr(), args.as_ptr()) })
    }
    struct Profile(PathBuf);
    impl Profile {
        fn new() -> Self {
            let directory = PathBuf::from("/tmp").join(format!("nuu-ffi-{}", uuid::Uuid::new_v4()));
            fs::DirBuilder::new()
                .mode(0o700)
                .create(&directory)
                .unwrap();
            fs::write(
                directory.join("fixture.json"),
                r#"{"derivedKey":"AAAAAAAAAAAAAAAAAAAAAA=="}"#,
            )
            .unwrap();
            Self(directory)
        }
        fn config(&self) -> CString {
            CString::new(json!({"testProfile":{"directory":self.0,"fixturePath":self.0.join("fixture.json")}}).to_string()).unwrap()
        }
        fn open(&self) -> u64 {
            let result = decoded(unsafe { nuuasify_core_open(self.config().as_ptr()) });
            assert_eq!(result["ok"], true, "{result}");
            result["result"]["handle"].as_u64().unwrap()
        }
    }
    impl Drop for Profile {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }
    struct ProfileGate {
        arrived: std::sync::mpsc::Receiver<()>,
        release: Option<std::sync::mpsc::Sender<()>>,
        thread: Option<thread::JoinHandle<()>>,
    }
    impl ProfileGate {
        fn new(profile: &Profile, notifications_first: bool) -> Self {
            use std::io::{BufRead, Read, Write};
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let endpoint = format!("http://{}", listener.local_addr().unwrap());
            listener.set_nonblocking(true).unwrap();
            fs::write(
                profile.0.join("fixture.json"),
                json!({"derivedKey":"AAAAAAAAAAAAAAAAAAAAAA==","endpoint":endpoint}).to_string(),
            )
            .unwrap();
            let (arrived_tx, arrived) = std::sync::mpsc::channel();
            let (release, released) = std::sync::mpsc::channel();
            let thread = thread::spawn(move || {
                let methods: &[&str] = if notifications_first {
                    &["notifications", "profile"]
                } else {
                    &["profile"]
                };
                for expected in methods {
                    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
                    let mut stream = loop {
                        match listener.accept() {
                            Ok((stream, _)) => break stream,
                            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                                assert!(
                                    std::time::Instant::now() < deadline,
                                    "synthetic request did not arrive"
                                );
                                thread::sleep(std::time::Duration::from_millis(2));
                            }
                            Err(error) => panic!("synthetic server: {error}"),
                        }
                    };
                    stream.set_nonblocking(false).unwrap();
                    stream
                        .set_read_timeout(Some(std::time::Duration::from_secs(2)))
                        .unwrap();
                    let mut reader = std::io::BufReader::new(stream.try_clone().unwrap());
                    let mut length = 0;
                    loop {
                        let mut line = String::new();
                        reader.read_line(&mut line).unwrap();
                        if line == "\r\n" {
                            break;
                        }
                        if let Some(value) =
                            line.to_ascii_lowercase().strip_prefix("content-length:")
                        {
                            length = value.trim().parse::<usize>().unwrap();
                        }
                    }
                    assert!(length < 65536);
                    let mut bytes = vec![0; length];
                    reader.read_exact(&mut bytes).unwrap();
                    let input: Value = serde_json::from_slice(&bytes).unwrap();
                    assert_eq!(input["method"], *expected);
                    let value = if *expected == "profile" {
                        arrived_tx.send(()).unwrap();
                        released
                            .recv_timeout(std::time::Duration::from_secs(5))
                            .unwrap();
                        json!({"userId":"fixture","name":"Late profile"})
                    } else {
                        json!({"items":[],"truncated":false,"continuation":null})
                    };
                    let body = json!({"ok":true,"value":value}).to_string();
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                }
            });
            Self {
                arrived,
                release: Some(release),
                thread: Some(thread),
            }
        }
        fn wait(&self) {
            self.arrived
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
        }
        fn release(&mut self) {
            self.release.take().unwrap().send(()).unwrap();
            self.thread.take().unwrap().join().unwrap();
        }
    }
    impl Drop for ProfileGate {
        fn drop(&mut self) {
            if let Some(release) = self.release.take() {
                let _ = release.send(());
            }
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }
    #[test]
    fn close_keeps_profile_leased_until_inflight_ffi_add_fails_without_persisting() {
        let profile = Profile::new();
        let mut gate = ProfileGate::new(&profile, false);
        let handle = profile.open();
        let operation = thread::spawn(move || {
            request(
                handle,
                "account-add",
                json!([{
                    "provider":"gitlab","baseUrl":"https://synthetic.invalid","token":"synthetic-only","storage":"keychain"
                }]),
            )
        });
        gate.wait();
        nuuasify_core_close(handle);
        assert_eq!(
            fs::symlink_metadata(profile.0.join("agent/control.sock"))
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::NotFound,
            "close must unlink the socket even while the active caller retains the lease"
        );
        assert_eq!(
            decoded(unsafe { nuuasify_core_open(profile.config().as_ptr()) })["ok"],
            false
        );
        gate.release();
        let result = operation.join().unwrap();
        assert_eq!(result["ok"], false);
        assert!(result["error"].as_str().unwrap().contains("종료"));
        let next = profile.open();
        assert_eq!(
            request(next, "settings", json!([{"hideOwnActivity":false}]))["ok"],
            true
        );
        let persisted: Value =
            serde_json::from_slice(&fs::read(profile.0.join("accounts.json")).unwrap()).unwrap();
        assert_eq!(persisted["accounts"], json!([]));
        assert_eq!(persisted["settings"]["hideOwnActivity"], false);
        nuuasify_core_close(next);
    }
    #[test]
    fn service_only_poll_cannot_overwrite_a_reopened_profiles_new_settings() {
        let profile = Profile::new();
        let mut gate = ProfileGate::new(&profile, true);
        let store = Arc::new(Mutex::new(
            crate::account_store::AccountStore::with_cipher(
                profile.0.clone(),
                storage::Cipher::with_key("AAAAAAAAAAAAAAAAAAAAAA==").unwrap(),
            )
            .unwrap(),
        ));
        crate::account_store::add(&store, &json!({"provider":"gitlab","baseUrl":"https://synthetic.invalid","token":"synthetic-only","storage":"keychain"}), &json!({"userId":"fixture","name":"Original profile"})).unwrap();
        drop(store);
        let handle = profile.open();
        // Retain only the service, exactly like the production poll worker.
        let old_service = session(handle).unwrap().runtime.service.clone();
        assert_eq!(request(handle, "ready", json!([]))["ok"], true);
        gate.wait();
        nuuasify_core_close(handle);
        let next = profile.open();
        assert_eq!(
            request(next, "settings", json!([{"hideOwnActivity":false}]))["ok"],
            true
        );
        gate.release();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while old_service.snapshot()["accounts"][0]["syncing"] == true {
            assert!(std::time::Instant::now() < deadline);
            thread::yield_now();
        }
        let persisted: Value =
            serde_json::from_slice(&fs::read(profile.0.join("accounts.json")).unwrap()).unwrap();
        assert_eq!(persisted["settings"]["hideOwnActivity"], false);
        assert_eq!(persisted["accounts"][0]["name"], "Original profile");
        assert_eq!(
            request(next, "state", json!([]))["result"]["settings"]["hideOwnActivity"],
            false
        );
        nuuasify_core_close(next);
    }
    #[test]
    fn ffi_rejects_null_invalid_utf8_json_and_stale_handles() {
        assert_eq!(
            decoded(unsafe { nuuasify_core_open(ptr::null()) })["ok"],
            false
        );
        let invalid = [0xffu8, 0];
        assert_eq!(
            decoded(unsafe { nuuasify_core_open(invalid.as_ptr().cast()) })["ok"],
            false
        );
        let invalid = CString::new("[]").unwrap();
        assert_eq!(
            decoded(unsafe { nuuasify_core_open(invalid.as_ptr()) })["ok"],
            false
        );
        assert_eq!(request(u64::MAX, "state", json!([]))["ok"], false);
        assert_eq!(decoded(nuuasify_core_poll(u64::MAX))["ok"], false);
        nuuasify_core_close(u64::MAX);
        unsafe { nuuasify_core_string_free(ptr::null_mut()) };
    }
    #[test]
    fn explicit_profile_lifetime_reopens_without_global_environment_or_late_events() {
        let profile = Profile::new();
        for _ in 0..3 {
            let handle = profile.open();
            // A second native host cannot replace the first host's live socket.
            let duplicate = decoded(unsafe { nuuasify_core_open(profile.config().as_ptr()) });
            assert_eq!(duplicate["ok"], false);
            assert_eq!(
                request(handle, "state", json!([]))["result"]["accounts"],
                json!([])
            );
            assert_eq!(request(handle, "state", json!({}))["ok"], false);
            assert_eq!(request(handle, "unsupported", json!([]))["ok"], false);
            assert!(request(handle, "default-comment-rules", json!([]))["result"].is_array());
            assert_eq!(
                request(handle, "workboard", json!([{"mode":"mine"}]))["result"]["cards"],
                json!([])
            );
            assert_eq!(
                request(handle, "settings", json!([{"hideOwnActivity":false}]))["ok"],
                true
            );
            let frames = decoded(nuuasify_core_poll(handle));
            assert!(frames["result"]
                .as_array()
                .unwrap()
                .iter()
                .any(|f| f["event"] == "changed"));
            assert_eq!(decoded(nuuasify_core_poll(handle))["result"], json!([]));
            nuuasify_core_close(handle);
            nuuasify_core_close(handle);
            assert_eq!(
                fs::symlink_metadata(profile.0.join("agent/control.sock"))
                    .unwrap_err()
                    .kind(),
                std::io::ErrorKind::NotFound,
                "graceful close must remove the socket before returning"
            );
            assert_eq!(request(handle, "state", json!([]))["ok"], false);
            assert_eq!(decoded(nuuasify_core_poll(handle))["ok"], false);
        }
    }
    #[test]
    fn external_reply_and_close_unblock_waiters() {
        let profile = Profile::new();
        let handle = profile.open();
        let active = session(handle).unwrap();
        let runtime = active.runtime.clone();
        let operation =
            thread::spawn(move || runtime.open_external("https://example.invalid/synthetic"));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let id = loop {
            let frames = decoded(nuuasify_core_poll(handle));
            if let Some(id) = frames["result"]
                .as_array()
                .unwrap()
                .iter()
                .find_map(native_id)
            {
                break id;
            }
            assert!(std::time::Instant::now() < deadline);
            thread::yield_now();
        };
        assert_eq!(
            request(
                handle,
                "native-result",
                json!([{"id":id,"ok":true,"value":null}])
            )["ok"],
            true
        );
        assert!(operation.join().unwrap().is_ok());
        let runtime = active.runtime.clone();
        let operation =
            thread::spawn(move || runtime.open_external("https://example.invalid/close"));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while !active.runtime.has_native_request(2) {
            assert!(std::time::Instant::now() < deadline);
            thread::yield_now();
        }
        nuuasify_core_close(handle);
        assert!(operation.join().unwrap().unwrap_err().contains("종료"));
        assert!(active.queue.lock().unwrap().closed);
        assert!(active.queue.lock().unwrap().events.is_empty());
    }
    #[test]
    fn concurrent_native_opens_share_one_profile_lease_and_keep_the_winner_usable() {
        let profile = Profile::new();
        let barrier = Arc::new(std::sync::Barrier::new(3));
        let mut threads = Vec::new();
        for _ in 0..2 {
            let config = profile.config();
            let barrier = barrier.clone();
            threads.push(thread::spawn(move || {
                barrier.wait();
                decoded(unsafe { nuuasify_core_open(config.as_ptr()) })
            }));
        }
        barrier.wait();
        let results: Vec<_> = threads
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .collect();
        assert_eq!(
            results.iter().filter(|result| result["ok"] == true).count(),
            1,
            "{results:?}"
        );
        let handle = results
            .iter()
            .find_map(|result| result["result"]["handle"].as_u64())
            .unwrap();
        assert_eq!(request(handle, "state", json!([]))["ok"], true);
        let status = cli::send(
            &json!({"command":"status"}),
            &profile.0.join("agent/control.sock"),
            std::time::Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(status["accounts"], json!([]));
        nuuasify_core_close(handle);
        let reopened = profile.open();
        assert_ne!(handle, reopened);
        nuuasify_core_close(reopened);
    }
    #[test]
    fn queue_coalesces_snapshots_and_preserves_native_operations_under_pressure() {
        let mut queue = EventQueue::default();
        queue.push(json!({"event":"native-request","value":{"id":7}}), None);
        for value in 0..1000 {
            queue.push(json!({"event":"changed","value":value}), None);
            queue.push(json!({"event":"work-changed","value":value}), None);
            queue.push(json!({"event":"new-notifications","value":[value]}), None);
        }
        assert_eq!(queue.events.len(), MAX_EVENTS);
        assert!(queue.events.iter().any(|f| native_id(f) == Some(7)));
        assert_eq!(
            queue
                .events
                .iter()
                .filter(|f| f["event"] == "changed")
                .count(),
            1
        );
        assert!(queue
            .events
            .iter()
            .any(|f| f["event"] == "changed" && f["value"] == 999));
    }
    #[test]
    fn test_profile_requires_private_absolute_directory_and_explicit_synthetic_key() {
        let profile = Profile::new();
        let relative = CString::new(json!({"testProfile":{"directory":"relative","fixturePath":profile.0.join("fixture.json")}}).to_string()).unwrap();
        assert_eq!(
            decoded(unsafe { nuuasify_core_open(relative.as_ptr()) })["ok"],
            false
        );
        fs::write(profile.0.join("fixture.json"), "{}").unwrap();
        assert_eq!(
            decoded(unsafe { nuuasify_core_open(profile.config().as_ptr()) })["ok"],
            false
        );
    }
}
