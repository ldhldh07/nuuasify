//! In-process Rust service boundary. Blocking network/Keychain work never runs
//! on the WebView thread or the async executor.
use crate::{
    account_store::{self, AccountStore},
    cli, context_presenter, control,
    native_service::NativeService,
    notification_banners, orca,
    providers::Providers,
    rules,
    storage::Cipher,
    workboard,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};
#[derive(Default)]
struct Arrivals {
    active: bool,
    inbox: bool,
    unseen: bool,
}
type Callback = Arc<dyn Fn(Value) + Send + Sync>;
pub struct Runtime {
    pub service: Arc<NativeService>,
    callback: Callback,
    arrivals: Arc<Mutex<Arrivals>>,
    closed: Arc<AtomicBool>,
    started: AtomicBool,
    ready_scheduled: AtomicBool,
    lifecycle: Mutex<()>,
    active_requests: AtomicUsize,
    server: Mutex<Option<control::Server>>,
    sequence: AtomicU64,
    pending: Mutex<HashMap<u64, mpsc::Sender<Result<Value, String>>>>,
    test_bin: Option<PathBuf>,
    orca: Option<Arc<orca::Coordinator>>,
}
impl Runtime {
    pub fn spawn(callback: impl Fn(Value) + Send + Sync + 'static) -> Result<Arc<Self>, String> {
        let directory = account_store::resolve_directory()?;
        let test_directory = crate::test_directory().ok();
        let mut fixture = Value::Null;
        if test_directory.is_some() {
            if let Some(path) = std::env::var_os("NUUASIFY_TEST_FIXTURE") {
                let path = PathBuf::from(path);
                if !path.is_absolute() {
                    return Err("테스트 환경을 확인해 주세요.".into());
                }
                fixture = serde_json::from_slice(
                    &std::fs::read(path).map_err(|_| "테스트 fixture를 읽지 못했어요.")?,
                )
                .map_err(|_| "테스트 fixture 형식을 확인해 주세요.")?;
            }
        }
        Self::initialize(
            callback,
            directory,
            fixture,
            test_directory.map(|p| p.join("test-bin")),
        )
    }
    /// Native hosts select a profile explicitly, without process-global test env.
    #[allow(dead_code)] // Shared source: this entry belongs to the native library.
    pub(crate) fn spawn_native(
        callback: impl Fn(Value) + Send + Sync + 'static,
        profile: Option<(PathBuf, Value)>,
    ) -> Result<Arc<Self>, String> {
        let (directory, fixture, test_bin) = match profile {
            Some((directory, fixture)) => {
                let test_bin = Some(directory.join("test-bin"));
                (directory, fixture, test_bin)
            }
            None => (
                account_store::resolve_production_directory()?,
                Value::Null,
                None,
            ),
        };
        Self::initialize(callback, directory, fixture, test_bin)
    }
    fn initialize(
        callback: impl Fn(Value) + Send + Sync + 'static,
        directory: PathBuf,
        fixture: Value,
        test_bin: Option<PathBuf>,
    ) -> Result<Arc<Self>, String> {
        let callback: Callback = Arc::new(callback);
        let init = std::thread::spawn(move || {
            let store = if let Some(key) = fixture["derivedKey"].as_str() {
                AccountStore::with_cipher(directory.clone(), Cipher::with_key(key)?)?
            } else {
                AccountStore::new(directory.clone())?
            };
            let store = Arc::new(Mutex::new(store));
            let banner_settings = store.clone();
            let providers = if let Some(endpoint) = fixture["endpoint"].as_str() {
                Providers::with_test_transport(endpoint)?
            } else {
                Providers::new()?
            };
            let providers = providers.with_diagnostics(directory.join("logs"));
            let arrivals = Arc::new(Mutex::new(Arrivals::default()));
            let tracker = arrivals.clone();
            let emit_callback = callback.clone();
            let closed = Arc::new(AtomicBool::new(false));
            let event_closed = closed.clone();
            let orca_observer: Arc<Mutex<Option<std::sync::Weak<orca::Coordinator>>>> =
                Arc::new(Mutex::new(None));
            let observer = orca_observer.clone();
            let emit = Arc::new(move |event: &str, value: Value| {
                if event_closed.load(Ordering::Acquire) {
                    return;
                }
                if event == "new-notifications" && !value.as_array().is_none_or(Vec::is_empty) {
                    let mut state = tracker.lock().unwrap();
                    state.unseen = !(state.active && state.inbox);
                }
                if let Some(coordinator) = observer
                    .lock()
                    .unwrap()
                    .as_ref()
                    .and_then(std::sync::Weak::upgrade)
                {
                    coordinator.observe(event, &value);
                }
                let banner = if matches!(event, "new-notifications" | "orca-result") {
                    let settings = banner_settings.lock().unwrap().settings();
                    notification_banners::frame(event, &value, &settings)
                } else {
                    None
                };
                emit_callback(json!({"event":event,"value":value}));
                if let Some(banner) = banner {
                    emit_callback(banner);
                }
            });
            let service = NativeService::new(store, Arc::new(providers), emit.clone());
            let orca_executable = fixture["orcaExecutable"]
                .as_str()
                .filter(|_| test_bin.is_some())
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    let mut paths = vec![
                        PathBuf::from("/usr/local/bin/orca"),
                        PathBuf::from("/opt/homebrew/bin/orca"),
                        PathBuf::from("/Applications/Orca.app/Contents/Resources/bin/orca"),
                    ];
                    if let Some(home) = std::env::var_os("HOME") {
                        paths.push(PathBuf::from(&home).join(".local/bin/orca"));
                        paths.push(
                            PathBuf::from(home)
                                .join("Applications/Orca.app/Contents/Resources/bin/orca"),
                        );
                    }
                    paths.into_iter().find(|p| p.is_file()).unwrap_or_else(|| {
                        PathBuf::from("/Applications/Orca.app/Contents/Resources/bin/orca")
                    })
                });
            let coordinator = orca::Coordinator::new(
                &directory.join("agent"),
                Arc::new(orca::client::CliClient::new(
                    std::env::current_exe().map_err(|_| "앱 실행 경로를 확인하지 못했어요.")?,
                    orca_executable,
                )),
                service.clone(),
                emit,
            )?;
            *orca_observer.lock().unwrap() = Some(Arc::downgrade(&coordinator));
            let runtime = Arc::new(Self {
                service,
                callback,
                arrivals,
                closed,
                started: AtomicBool::new(false),
                ready_scheduled: AtomicBool::new(false),
                lifecycle: Mutex::new(()),
                active_requests: AtomicUsize::new(0),
                server: Mutex::new(None),
                sequence: AtomicU64::new(1),
                pending: Mutex::new(HashMap::new()),
                test_bin,
                orca: Some(coordinator),
            });
            let server = control::Server::start(
                directory.join("agent/control.sock"),
                Arc::downgrade(&runtime),
            )?;
            *runtime.server.lock().unwrap() = Some(server);
            Ok(runtime)
        });
        init.join()
            .map_err(|_| "동기화 서비스를 시작하지 못했어요.".to_owned())?
    }
    pub fn emit(&self, event: &str, value: Value) {
        if !self.closed.load(Ordering::Acquire) {
            (self.callback)(json!({"event":event,"value":value}));
        }
    }
    fn request_input(&self, args: Value) -> Result<Value, String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("앱이 종료 중이에요.".into());
        }
        let args = args
            .as_array()
            .filter(|a| a.len() <= 1)
            .ok_or("지원하지 않는 서비스 요청이에요.")?;
        Ok(args.first().cloned().unwrap_or(Value::Null))
    }
    /// Blocking entry point for a native host's background request executor.
    pub fn request_blocking(self: &Arc<Self>, method: &str, args: Value) -> Result<Value, String> {
        let input = self.request_input(args)?;
        // Host replies must remain possible while all ordinary request slots are
        // occupied waiting for an external operation.
        if method == "native-result" {
            self.native_result(input);
            return Ok(Value::Null);
        }
        if self.active_requests.fetch_add(1, Ordering::AcqRel) >= 64 {
            self.active_requests.fetch_sub(1, Ordering::AcqRel);
            return Err("진행 중인 요청을 기다려 주세요.".into());
        }
        struct Active<'a>(&'a AtomicUsize);
        impl Drop for Active<'_> {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::AcqRel);
            }
        }
        let _guard = Active(&self.active_requests);
        self.dispatch(method, input)
    }
    pub async fn request(self: &Arc<Self>, method: &str, args: Value) -> Result<Value, String> {
        // Validate before scheduling, then validate again inside the operation so
        // close racing with the executor cannot start a new service request.
        self.request_input(args.clone())?;
        let runtime = self.clone();
        let method = method.to_owned();
        let task = tokio::task::spawn_blocking(move || runtime.request_blocking(&method, args));
        tokio::time::timeout(Duration::from_secs(180), task)
            .await
            .map_err(|_| "요청 시간이 초과됐어요.".to_owned())?
            .map_err(|_| "요청을 처리하지 못했어요.".to_owned())?
    }
    fn dispatch(self: &Arc<Self>, method: &str, input: Value) -> Result<Value, String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("앱이 종료 중이에요.".into());
        }
        match method {
            "ready" => {
                if !self.ready_scheduled.swap(true, Ordering::AcqRel) {
                    let runtime = self.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_millis(100));
                        let _guard = runtime.lifecycle.lock().unwrap();
                        if !runtime.closed.load(Ordering::Acquire) {
                            runtime.started.store(true, Ordering::Release);
                            runtime.service.start();
                            if let Some(orca) = &runtime.orca {
                                orca.start();
                            }
                        }
                    });
                }
                Ok(Value::Null)
            }
            "show" => {
                let navigation = if self.arrivals.lock().unwrap().unseen {
                    json!({"unreadInbox":true})
                } else {
                    Value::Null
                };
                if self.started.load(Ordering::Acquire) {
                    let service = self.service.clone();
                    std::thread::spawn(move || {
                        let _ = service.dispatch("refresh-on-open", Value::Null);
                    });
                }
                Ok(json!({"navigation":navigation}))
            }
            "online" => {
                self.service.set_online(input == true, false);
                if input == true && self.started.load(Ordering::Acquire) {
                    self.service.refresh(0);
                }
                Ok(Value::Null)
            }
            "window-active" | "inbox-selected" => {
                let mut a = self.arrivals.lock().unwrap();
                if method == "window-active" {
                    a.active = input == true;
                } else {
                    a.inbox = input == true;
                }
                if a.active && a.inbox {
                    a.unseen = false;
                }
                Ok(Value::Null)
            }
            "workboard" => {
                let mode = input["mode"].as_str().unwrap_or("all");
                let query = input["query"].as_str().unwrap_or("");
                if !["all", "tickets", "mine", "reviews"].contains(&mode)
                    || query.chars().count() > 500
                {
                    return Err("업무 필터를 확인해 주세요.".into());
                }
                let notifications =
                    workboard_notifications(&self.service.snapshot(), input.get("readOverrides"))?;
                let mut board =
                    workboard::build(&self.service.work_snapshot(), &notifications, mode, query);
                if let Some(cards) = board["cards"].as_array_mut() {
                    for card in cards {
                        card["timeline"] = workboard::timeline(card, &Value::Null);
                    }
                }
                Ok(board)
            }
            "default-comment-rules" => Ok(rules::default_rules()),
            "comment-rules-preview" => {
                if !input.is_object() {
                    return Err("미리보기 입력을 확인해 주세요.".into());
                }
                let rules =
                    rules::validate_rules(input.get("rules").unwrap_or(&rules::default_rules()))?;
                let text = input.get("text").unwrap_or(&Value::Null);
                if !text.is_null() && !text.is_string() {
                    return Err("미리보기 본문을 확인해 주세요.".into());
                }
                Ok(
                    json!({"result":rules::preview(&rules,text.as_str().unwrap_or(""))?,"rules":rules}),
                )
            }
            "ticket-context" => {
                if !input.is_object() {
                    return Err("잘못된 티켓 요청이에요.".into());
                }
                Ok(context_presenter::activity_response(
                    &self.full_context(&input)?,
                ))
            }
            "full-context" => {
                if !input.is_object() {
                    return Err("잘못된 티켓 요청이에요.".into());
                }
                self.full_context(&input)
            }
            "install-cli" => {
                let exe = std::env::current_exe().map_err(|_| "앱 실행 경로를 찾지 못했어요.")?;
                let app =
                    cli::app_path(&exe).ok_or("설치한 nuuasify 앱에서 CLI를 설치할 수 있어요.")?;
                if input.as_str().map(PathBuf::from).as_ref() != Some(&app) {
                    return Err("설치한 nuuasify 앱에서 CLI를 설치할 수 있어요.".into());
                }
                cli::install(&app, self.test_bin.clone())
            }
            "orca-state" | "orca-discover" | "orca-configure" | "orca-retry" | "orca-report" => {
                self.orca_request(method, input)
            }
            _ => self.service.dispatch(method, input),
        }
    }
    pub fn orca_request(&self, method: &str, input: Value) -> Result<Value, String> {
        if self.is_closed() {
            return Err("앱이 종료 중이에요.".into());
        }
        self.orca
            .as_ref()
            .ok_or("Orca 연결을 사용할 수 없어요.")?
            .request(method, input)
    }
    pub fn full_context(&self, params: &Value) -> Result<Value, String> {
        let raw = self.service.ticket_context(&json!({
            "key": params["key"].as_str().unwrap_or("").to_uppercase(),
            "site": params["site"],
            "accountId": params["accountId"],
            "refresh": params["refresh"],
        }))?;
        context_presenter::full_context(&raw, &self.service.snapshot()["notifications"])
    }
    pub fn open_external(&self, url: &str) -> Result<(), String> {
        if self.is_closed() {
            return Err("앱이 종료 중이에요.".into());
        }
        let parsed = url::Url::parse(url).map_err(|_| "열 수 없는 링크예요.")?;
        if parsed.scheme() != "https"
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err("HTTPS 링크만 열 수 있어요.".into());
        }
        let id = self.sequence.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        {
            let mut p = self.pending.lock().unwrap();
            if self.is_closed() {
                return Err("앱이 종료 중이에요.".into());
            }
            if p.len() >= 64 {
                return Err("진행 중인 요청을 기다려 주세요.".into());
            }
            p.insert(id, tx);
        }
        self.emit(
            "native-request",
            json!({"id":id,"method":"open-external","args":[parsed.as_str()]}),
        );
        let reply = rx.recv_timeout(Duration::from_secs(15));
        self.pending.lock().unwrap().remove(&id);
        reply.map_err(|_| "앱 응답을 기다리는 시간이 지났어요.".to_owned())??;
        Ok(())
    }
    #[allow(dead_code)] // Native event polling; the Tauri host uses callbacks.
    pub(crate) fn has_native_request(&self, id: u64) -> bool {
        self.pending.lock().unwrap().contains_key(&id)
    }
    pub fn native_result(&self, value: Value) {
        if let Some(id) = value["id"].as_u64() {
            if let Some(sender) = self.pending.lock().unwrap().remove(&id) {
                let _ = sender.send(if value["ok"] == true {
                    Ok(value["value"].clone())
                } else {
                    Err("링크를 열지 못했어요.".into())
                });
            }
        }
    }
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
    pub fn stop(&self) {
        let _guard = self.lifecycle.lock().unwrap();
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Some(orca) = &self.orca {
            orca.stop();
        }
        self.service.stop();
        if let Some(server) = self.server.lock().unwrap().as_ref() {
            server.stop();
        }
        for (_, sender) in self.pending.lock().unwrap().drain() {
            let _ = sender.send(Err("앱이 종료 중이에요.".into()));
        }
    }
}

// Read intent is a request-local presentation overlay. It must never mutate
// the service cache or call providers while a read waits behind a refresh.
fn workboard_notifications(
    snapshot: &Value,
    overrides: Option<&Value>,
) -> Result<Vec<Value>, String> {
    let mut notifications = workboard::list(&snapshot["notifications"]);
    let Some(overrides) = overrides else {
        return Ok(notifications);
    };
    let invalid = "업무 읽음 상태를 확인해 주세요.";
    let overrides = overrides
        .as_array()
        .filter(|values| values.len() <= 10_000)
        .ok_or(invalid)?;
    let accounts = workboard::list(&snapshot["accounts"]);
    let mut reads = HashMap::new();
    for value in overrides {
        let fields = value.as_object().ok_or(invalid)?;
        let account = value["accountId"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 1024)
            .ok_or(invalid)?;
        let valid_id = match &value["id"] {
            Value::String(id) => !id.is_empty() && id.len() <= 1024,
            Value::Number(id) => id.is_i64() || id.is_u64(),
            _ => false,
        };
        if fields.len() != 3 || !valid_id || !accounts.iter().any(|item| item["id"] == account) {
            return Err(invalid.into());
        }
        let read = value["read"].as_bool().ok_or(invalid)?;
        reads.insert((account.to_owned(), value["id"].to_string()), read);
    }
    for notification in &mut notifications {
        let key = (
            notification["accountId"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            notification["id"].to_string(),
        );
        if let Some(read) = reads.get(&key) {
            notification["read"] = json!(read);
        }
    }
    Ok(notifications)
}
impl Drop for Runtime {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests;
