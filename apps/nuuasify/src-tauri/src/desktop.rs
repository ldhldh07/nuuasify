use crate::{runtime, test_directory};
use serde_json::{json, Value};
use std::{
    path::Path,
    process::Command,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{
    menu::{CheckMenuItem, MenuEvent},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconEvent},
    Emitter, Manager, PhysicalPosition, Position, WindowEvent,
};

#[derive(Default)]
struct WindowState {
    ready: bool,
    requested: bool,
    dialog: bool,
    keep_open: bool,
    grace: Option<Instant>,
    snapshot: Value,
    pending_navigation: Option<Value>,
    show_revision: u64,
}

impl WindowState {
    fn request_show(&mut self, navigation: Option<Value>) -> Option<Option<Value>> {
        self.requested = true;
        self.show_revision = self.show_revision.wrapping_add(1);
        if navigation.is_some() {
            self.pending_navigation = navigation;
        }
        if !self.ready {
            return None;
        }
        self.grace = Some(Instant::now());
        Some(self.pending_navigation.take())
    }

    fn cancel_show(&mut self) {
        self.requested = false;
        self.dialog = false;
        self.show_revision = self.show_revision.wrapping_add(1);
    }

    fn accepts_show(&self, revision: u64) -> bool {
        self.requested && self.show_revision == revision
    }
}

pub(crate) struct Desktop {
    service: Arc<runtime::Runtime>,
    session: Mutex<Option<crate::session::SessionObserver>>,
    #[cfg(target_os = "macos")]
    notifications: Mutex<Option<crate::desktop_notifications::Observer>>,
    notification_diagnostics: Arc<crate::desktop_notifications::Diagnostics>,
    window: Mutex<WindowState>,
    keep_menu: CheckMenuItem<tauri::Wry>,
    login_menu: CheckMenuItem<tauri::Wry>,
}

impl Desktop {
    pub(crate) fn new(
        app: &tauri::AppHandle,
        service: Arc<runtime::Runtime>,
        keep_menu: CheckMenuItem<tauri::Wry>,
        login_menu: CheckMenuItem<tauri::Wry>,
        requested: bool,
    ) -> Self {
        let refresh_service = service.clone();
        let session = crate::session::observe(move || {
            let service = refresh_service.clone();
            tauri::async_runtime::spawn(async move {
                let _ = service.request("refresh", json!([])).await;
            });
        })
        .map_err(|error| eprintln!("{error}"))
        .ok();
        let log_directory = crate::test_directory()
            .ok()
            .map(|directory| directory.join("logs"))
            .or_else(|| app.path().app_log_dir().ok());
        let notification_diagnostics =
            crate::desktop_notifications::Diagnostics::new(log_directory);
        #[cfg(target_os = "macos")]
        let notifications = {
            let app = app.clone();
            crate::desktop_notifications::observe(notification_diagnostics.clone(), move |target| {
                show(&app, Some(target));
            })
            .map_err(|error| eprintln!("{error}"))
            .ok()
        };
        Self {
            service,
            session: Mutex::new(session),
            #[cfg(target_os = "macos")]
            notifications: Mutex::new(notifications),
            notification_diagnostics,
            window: Mutex::new(WindowState {
                requested,
                ..Default::default()
            }),
            keep_menu,
            login_menu,
        }
    }

    pub(crate) fn stop(&self) {
        self.session.lock().unwrap().take();
        #[cfg(target_os = "macos")]
        self.notifications.lock().unwrap().take();
        self.service.stop();
    }
}

fn open_https(value: &str) -> Result<(), String> {
    let url = tauri::Url::parse(value).map_err(|_| "열 수 없는 링크예요.")?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return Err("HTTPS 링크만 열 수 있어요.".into());
    }
    open_url(url.as_str())
}

fn open_url(url: &str) -> Result<(), String> {
    Command::new("/usr/bin/open")
        .arg("--")
        .arg(url)
        .status()
        .map_err(|_| "링크를 열지 못했어요.".to_string())?
        .success()
        .then_some(())
        .ok_or("링크를 열지 못했어요.".into())
}

pub(crate) fn login_state(app: &tauri::AppHandle) -> bool {
    if std::env::var_os("NUUASIFY_TEST_USER_DATA").is_some() {
        return false;
    }
    crate::login::enabled(app).unwrap_or(false)
}

fn publish_login_state(app: &tauri::AppHandle) -> bool {
    let enabled = login_state(app);
    let desktop = app.state::<Desktop>();
    let _ = desktop.login_menu.set_checked(enabled);
    let snapshot = {
        let mut window = desktop.window.lock().unwrap();
        if window.snapshot.is_object() {
            window.snapshot["openAtLogin"] = json!(enabled);
            Some(window.snapshot.clone())
        } else {
            None
        }
    };
    if let Some(snapshot) = snapshot {
        let _ = app.emit_to("main", "nuuasify:changed", snapshot);
    }
    enabled
}

fn set_login_state(app: &tauri::AppHandle, enabled: bool) -> Result<bool, String> {
    let result = crate::login::set_enabled(app, enabled);
    let actual = publish_login_state(app);
    result.map(|_| actual)
}

fn hide(app: &tauri::AppHandle) {
    let state = app.state::<Desktop>();
    {
        let mut window = state.window.lock().unwrap();
        window.cancel_show();
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
    let service = state.service.clone();
    tauri::async_runtime::spawn(async move {
        let _ = service.request("window-active", json!([false])).await;
    });
}

pub(crate) fn show(app: &tauri::AppHandle, navigation: Option<Value>) {
    let desktop = app.state::<Desktop>();
    let (revision, navigation) = {
        let mut state = desktop.window.lock().unwrap();
        let Some(navigation) = state.request_show(navigation) else {
            return;
        };
        (state.show_revision, navigation)
    };
    let handle = app.clone();
    let service = desktop.service.clone();
    tauri::async_runtime::spawn(async move {
        // Capture unseen arrivals before focus can acknowledge a visible inbox.
        let result = service.request("show", json!([])).await;
        let target = navigation.or_else(|| {
            result
                .ok()
                .and_then(|result| result.get("navigation").cloned())
        });
        let app = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            {
                let desktop = app.state::<Desktop>();
                let mut state = desktop.window.lock().unwrap();
                if !state.accepts_show(revision) {
                    return;
                }
                state.grace = Some(Instant::now());
            }
            let _ = app.emit_to("main", "nuuasify:shown", target);
            present_window(&app);
        });
    });
}

fn present_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if let Some(tray) = app.tray_by_id("main") {
            if let Ok(Some(rect)) = tray.rect() {
                let scale = window.scale_factor().unwrap_or(1.0);
                let position = rect.position.to_physical::<f64>(scale);
                let size = rect.size.to_physical::<f64>(scale);
                let width = 500.0 * scale;
                let mut x = position.x + size.width / 2.0 - width / 2.0;
                let mut y = position.y + size.height + 4.0 * scale;
                if let Ok(displays) = window.available_monitors() {
                    if let Some(display) = displays.iter().find(|display| {
                        let p = display.position();
                        let s = display.size();
                        position.x >= p.x as f64
                            && position.x < p.x as f64 + s.width as f64
                            && position.y >= p.y as f64
                            && position.y < p.y as f64 + s.height as f64
                    }) {
                        let work = display.work_area();
                        x = x.clamp(
                            work.position.x as f64,
                            (work.position.x as f64 + work.size.width as f64 - width)
                                .max(work.position.x as f64),
                        );
                        y = y.min(work.position.y as f64 + work.size.height as f64 - 400.0 * scale);
                    }
                }
                let _ = window.set_position(Position::Physical(PhysicalPosition::new(
                    x.round() as i32,
                    y.round() as i32,
                )));
            }
        }
        let _ = window.show();
        let _ = window.set_focus();
    }
}

async fn notify(app: &tauri::AppHandle, body: String, targets: Value) -> Result<Value, String> {
    let diagnostics = app.state::<Desktop>().notification_diagnostics.clone();
    crate::desktop_notifications::send(app.clone(), diagnostics, body, targets).await
}

pub(crate) fn service_event(app: &tauri::AppHandle, frame: Value) {
    match frame["event"].as_str().unwrap_or("") {
        "changed" => {
            let mut snapshot = frame["value"].clone();
            snapshot["openAtLogin"] = json!(login_state(app));
            crate::tray::update(app, &snapshot);
            {
                let desktop = app.state::<Desktop>();
                let mut window = desktop.window.lock().unwrap();
                window.keep_open = snapshot["settings"]["keepWindowOnBlur"] == true;
                let _ = desktop.keep_menu.set_checked(window.keep_open);
                let _ = desktop
                    .login_menu
                    .set_checked(snapshot["openAtLogin"] == true);
                window.snapshot = snapshot.clone();
            }
            let _ = app.emit_to("main", "nuuasify:changed", snapshot);
        }
        "work-changed" => {
            let _ = app.emit_to("main", "nuuasify:work-changed", &frame["value"]);
        }
        "show" => show(app, None),
        "hide" => hide(app),
        "new-notifications" => {
            let desktop = app.state::<Desktop>();
            let enabled =
                desktop.window.lock().unwrap().snapshot["settings"]["desktopNotifications"] == true;
            if enabled {
                let items = frame["value"].as_array().cloned().unwrap_or_default();
                let targets: Vec<Value> = items
                    .iter()
                    .map(|item| json!({"id":item["id"],"accountId":item["accountId"]}))
                    .collect();
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if notify(
                        &app,
                        format!("{}개의 새 알림이 있어요.", items.len()),
                        json!(targets),
                    )
                    .await
                    .is_err()
                    {
                        // Details are recorded by the privacy-safe notification boundary.
                        eprintln!("nuuasify: desktop notification submission result unavailable");
                    }
                });
            }
        }
        "native-request" => {
            let value = &frame["value"];
            let result = match value["method"].as_str() {
                Some("open-external") => open_https(value["args"][0].as_str().unwrap_or("")),
                _ => Err("허용하지 않은 요청이에요.".into()),
            };
            let response = match result {
                Ok(()) => json!({"id":value["id"],"ok":true,"value":null}),
                Err(error) => json!({"id":value["id"],"ok":false,"error":error}),
            };
            app.state::<Desktop>().service.native_result(response);
        }
        "service-stopped" => {
            if let Some(tray) = app.tray_by_id("main") {
                let _ = tray.set_title(Some("!"));
                let _ = tray.set_tooltip(Some("nuuasify, 동기화 서비스 종료됨"));
            }
            let _ = app.emit_to(
                "main",
                "nuuasify:runtime-error",
                "동기화 서비스가 종료됐어요. 앱을 다시 실행해 주세요.",
            );
        }
        _ => {}
    }
}

#[tauri::command]
pub(crate) async fn desktop_request(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    method: String,
    args: Vec<Value>,
) -> Result<Value, String> {
    if window.label() != "main"
        || args.len() > 4
        || serde_json::to_vec(&args)
            .map_err(|_| "잘못된 요청이에요.")?
            .len()
            > 128 * 1024
    {
        return Err("허용하지 않은 요청이에요.".into());
    }
    let desktop = app.state::<Desktop>();
    match method.as_str() {
        "test-report" => {
            let directory = test_directory()?;
            std::fs::write(
                directory.join("result.json"),
                serde_json::to_vec(&args.first().cloned().unwrap_or(Value::Null))
                    .map_err(|_| "테스트 결과를 만들지 못했어요.")?,
            )
            .map_err(|_| "테스트 결과를 저장하지 못했어요.")?;
            Ok(Value::Null)
        }
        "test-exit" => {
            test_directory()?;
            app.exit(0);
            Ok(Value::Null)
        }
        "test-capture" => {
            let directory = test_directory()?;
            let name = args
                .first()
                .and_then(Value::as_str)
                .filter(|name| {
                    name.ends_with(".png")
                        && name.len() < 100
                        && name
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
                })
                .ok_or("테스트 캡처 이름을 확인해 주세요.")?;
            let output = directory.join(name);
            #[cfg(target_os = "macos")]
            {
                let destination = std::ffi::CString::new(output.to_string_lossy().as_bytes())
                    .map_err(|_| "캡처 경로를 확인해 주세요.")?;
                window
                    .with_webview(move |webview| {
                        unsafe extern "C" {
                            fn nuuasify_capture_webview(
                                pointer: *mut std::ffi::c_void,
                                destination: *const std::ffi::c_char,
                            );
                        }
                        unsafe {
                            nuuasify_capture_webview(webview.inner().cast(), destination.as_ptr());
                        }
                    })
                    .map_err(|_| "캡처를 시작하지 못했어요.")?;
                for _ in 0..100 {
                    if output.is_file() {
                        return Ok(
                            json!({"path":output,"windowVisible":window.is_visible().unwrap_or(false)}),
                        );
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
            Err("캡처를 저장하지 못했어요.".into())
        }
        "get-runtime" => Ok(
            json!({"appVersion":app.package_info().version.to_string(),"runtime":"tauri","serviceRuntime":"rust"}),
        ),
        "state" => {
            let mut state = desktop.service.request("state", json!(args)).await?;
            state["openAtLogin"] = json!(login_state(&app));
            Ok(state)
        }
        "open" => {
            open_https(args.first().and_then(Value::as_str).unwrap_or(""))?;
            Ok(Value::Null)
        }
        "hide" => {
            hide(&app);
            Ok(Value::Null)
        }
        "dialog" => {
            desktop.window.lock().unwrap().dialog = args.first() == Some(&Value::Bool(true));
            Ok(Value::Null)
        }
        "ready" => {
            let requested = {
                let mut window = desktop.window.lock().unwrap();
                window.ready = true;
                window.requested
            };
            if requested {
                show(&app, None);
            }
            desktop.service.request("ready", json!([])).await
        }
        "login" => {
            let enabled = args.first() == Some(&Value::Bool(true));
            Ok(json!(set_login_state(&app, enabled)?))
        }
        "test-notification" => {
            notify(
                &app,
                "테스트 알림이에요. 새 업무 알림도 여기에 표시됩니다.".into(),
                json!([]),
            )
            .await
        }
        "notification-settings" => {
            open_url("x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.doohyun.nudge")?;
            Ok(Value::Null)
        }
        "notification-enable" => {
            let status = tauri::async_runtime::spawn_blocking(|| {
                #[cfg(target_os = "macos")]
                {
                    unsafe extern "C" {
                        fn nuuasify_notification_permission(request: bool) -> i32;
                    }
                    unsafe { nuuasify_notification_permission(true) }
                }
                #[cfg(not(target_os = "macos"))]
                {
                    -1
                }
            })
            .await
            .map_err(|_| "알림 권한을 확인하지 못했어요.")?;
            let status = match status {
                0 => "not-determined",
                1 => "denied",
                2 => "authorized",
                3 => "provisional",
                4 => "ephemeral",
                _ => "unknown",
            };
            let settings = matches!(status, "not-determined" | "denied");
            if settings {
                open_url("x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.doohyun.nudge")?;
            }
            Ok(json!({"status":status,"openedSettings":settings}))
        }
        "install-cli" => {
            let exe = std::env::current_exe().map_err(|_| "앱 실행 경로를 찾지 못했어요.")?;
            let app_path = exe
                .parent()
                .and_then(Path::parent)
                .and_then(Path::parent)
                .ok_or("앱 설치 경로를 찾지 못했어요.")?;
            if app_path.extension().is_none_or(|ext| ext != "app") {
                return Err("설치한 nuuasify 앱에서 CLI를 설치할 수 있어요.".into());
            }
            // The installer is a fixed bundled module, never a frontend-supplied path.
            desktop
                .service
                .request("install-cli", json!([app_path]))
                .await
        }
        "account-add"
        | "account-remove"
        | "account-retry"
        | "refresh"
        | "older-notifications"
        | "work"
        | "ticket-context"
        | "settings"
        | "comment-rules-preview"
        | "read"
        | "online"
        | "inbox-selected" => desktop.service.request(&method, json!(args)).await,
        _ => Err("허용하지 않은 요청이에요.".into()),
    }
}

pub(crate) fn menu_event(app: &tauri::AppHandle, event: MenuEvent) {
    match event.id.as_ref() {
        "open" => show(app, None),
        "hide" => hide(app),
        "quit" => app.exit(0),
        "refresh" | "keep" => {
            let service = app.state::<Desktop>().service.clone();
            let keep = app.state::<Desktop>().window.lock().unwrap().keep_open;
            let method = if event.id.as_ref() == "refresh" {
                "refresh"
            } else {
                "settings"
            };
            let args = if method == "refresh" {
                json!([])
            } else {
                json!([{"keepWindowOnBlur":!keep}])
            };
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                if service.request(method, args).await.is_err() && method == "settings" {
                    let app = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        let desktop = app.state::<Desktop>();
                        let keep = desktop.window.lock().unwrap().keep_open;
                        let _ = desktop.keep_menu.set_checked(keep);
                    });
                }
            });
        }
        "login" => {
            let _ = set_login_state(app, !login_state(app));
        }
        _ => {}
    }
}

pub(crate) fn tray_event(tray: &TrayIcon, event: TrayIconEvent) {
    if matches!(
        event,
        TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        }
    ) {
        let app = tray.app_handle();
        let visible = app
            .get_webview_window("main")
            .is_some_and(|window| window.is_visible().unwrap_or(false));
        if visible {
            hide(app)
        } else {
            show(app, None)
        }
    }
}

pub(crate) fn window_event(window: &tauri::Window, event: &WindowEvent) {
    let app = window.app_handle();
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            hide(app);
        }
        WindowEvent::Focused(false) => {
            let service = app.state::<Desktop>().service.clone();
            tauri::async_runtime::spawn(async move {
                let _ = service.request("window-active", json!([false])).await;
            });
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(250)).await;
                let app_main = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let desktop = app_main.state::<Desktop>();
                    let keep = {
                        let state = desktop.window.lock().unwrap();
                        state.keep_open
                            || state.dialog
                            || state
                                .grace
                                .is_some_and(|at| at.elapsed() < Duration::from_millis(250))
                    };
                    if !keep
                        && app_main
                            .get_webview_window("main")
                            .is_some_and(|window| !window.is_focused().unwrap_or(false))
                    {
                        hide(&app_main);
                    }
                });
            });
        }
        WindowEvent::Focused(true) => {
            let service = app.state::<Desktop>().service.clone();
            tauri::async_runtime::spawn(async move {
                let _ = service.request("window-active", json!([true])).await;
            });
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hidden_or_superseded_requests_cannot_reopen_the_window() {
        let mut state = WindowState {
            ready: true,
            ..Default::default()
        };
        state.request_show(None);
        let first = state.show_revision;
        assert!(state.accepts_show(first));
        state.cancel_show();
        assert!(!state.accepts_show(first));
        state.request_show(None);
        let second = state.show_revision;
        state.request_show(Some(json!({"unreadInbox":true})));
        assert!(!state.accepts_show(second));
        assert!(state.accepts_show(state.show_revision));
    }
    #[test]
    fn notification_navigation_survives_show_requests_before_renderer_ready() {
        let target = json!({"targets":[{"id":"synthetic","accountId":"fixture"}]});
        let mut state = WindowState::default();
        assert!(state.request_show(Some(target.clone())).is_none());
        assert!(state.request_show(None).is_none());
        assert_eq!(state.pending_navigation, Some(target.clone()));
        state.ready = true;
        assert_eq!(state.request_show(None), Some(Some(target)));
        assert_eq!(state.request_show(None), Some(None));
    }

    #[test]
    fn latest_explicit_notification_target_wins_before_renderer_ready() {
        let mut state = WindowState::default();
        state.request_show(Some(json!({"targets":[{"id":"first"}]})));
        let latest = json!({"targets":[{"id":"latest"}]});
        state.request_show(Some(latest.clone()));
        state.ready = true;
        assert_eq!(state.request_show(None), Some(Some(latest)));
    }

    #[test]
    fn external_links_reject_other_protocols_and_credentials_before_opening() {
        for value in [
            "file:///tmp/a",
            "javascript:alert(1)",
            "http://example.com",
            "https://u:p@example.com",
            "https://u@example.com",
            "invalid",
        ] {
            assert!(open_https(value).is_err());
        }
    }
}
