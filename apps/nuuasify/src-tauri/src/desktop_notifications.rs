//! Native delivery and privacy-safe diagnostics. OS acceptance is not proof of a banner.
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_LOG_BYTES: u64 = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Submission {
    #[cfg(any(target_os = "macos", test))]
    Accepted,
    #[cfg(any(target_os = "macos", test))]
    Rejected(i64),
    #[cfg(any(target_os = "macos", test))]
    TimedOut,
    Unavailable,
    #[cfg(not(target_os = "macos"))]
    Submitted,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum Stage {
    Requested,
    #[cfg(any(target_os = "macos", test))]
    Accepted,
    #[cfg(any(target_os = "macos", test))]
    Rejected,
    #[cfg(any(target_os = "macos", test))]
    Timeout,
    Unavailable,
    #[cfg(target_os = "macos")]
    ForegroundRequested,
    #[cfg(target_os = "macos")]
    Tapped,
    #[cfg(target_os = "macos")]
    ObserverUnavailable,
    #[cfg(not(target_os = "macos"))]
    Submitted,
}

pub(crate) struct Diagnostics {
    directory: Option<PathBuf>,
    writer: Mutex<()>,
}

impl Diagnostics {
    pub(crate) fn new(directory: Option<PathBuf>) -> Arc<Self> {
        Arc::new(Self {
            directory,
            writer: Mutex::new(()),
        })
    }

    fn record(&self, stage: Stage, code: Option<i64>) {
        // Call sites supply fixed stages and numeric codes only, never native error text.
        if self.write(stage, code).is_err() {
            eprintln!("nuuasify: notification diagnostic unavailable");
        }
    }

    fn write(&self, stage: Stage, code: Option<i64>) -> std::io::Result<()> {
        let _writer = self.writer.lock().unwrap();
        let directory = self
            .directory
            .as_ref()
            .ok_or_else(|| std::io::Error::other("notification log directory unavailable"))?;
        fs::create_dir_all(directory)?;
        let path = directory.join("desktop-notifications.log");
        let mut line = json!({
            "timeMs": SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis(),
            "stage": stage,
        });
        if let Some(code) = code {
            line["code"] = json!(code);
        }
        let line = format!("{line}\n");
        if fs::metadata(&path)
            .is_ok_and(|metadata| metadata.len() + line.len() as u64 > MAX_LOG_BYTES)
        {
            let previous = directory.join("desktop-notifications.previous.log");
            match fs::remove_file(&previous) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            fs::rename(&path, previous)?;
        }
        let mut options = OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(path)?.write_all(line.as_bytes())
    }
}

fn submit(diagnostics: &Diagnostics, send: impl FnOnce() -> Submission) -> Result<Value, String> {
    diagnostics.record(Stage::Requested, None);
    match send() {
        #[cfg(any(target_os = "macos", test))]
        Submission::Accepted => {
            diagnostics.record(Stage::Accepted, None);
            Ok(json!({"requested":true,"accepted":true}))
        }
        #[cfg(any(target_os = "macos", test))]
        Submission::Rejected(code) => {
            diagnostics.record(Stage::Rejected, Some(code));
            Err("macOS가 알림 요청을 거절했어요. 시스템 알림 설정을 확인해 주세요.".into())
        }
        #[cfg(any(target_os = "macos", test))]
        Submission::TimedOut => {
            diagnostics.record(Stage::Timeout, None);
            Err(
                "macOS 알림 요청의 처리 결과를 확인하지 못했어요. 알림 센터를 확인해 주세요."
                    .into(),
            )
        }
        Submission::Unavailable => {
            diagnostics.record(Stage::Unavailable, None);
            Err("macOS 알림을 보내지 못했어요.".into())
        }
        #[cfg(not(target_os = "macos"))]
        Submission::Submitted => {
            diagnostics.record(Stage::Submitted, None);
            Ok(json!({"requested":true}))
        }
    }
}

pub(crate) async fn send(
    app: tauri::AppHandle,
    diagnostics: Arc<Diagnostics>,
    body: String,
    targets: Value,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            let _ = app;
            submit(&diagnostics, || native::send(&body, &targets))
        }
        #[cfg(not(target_os = "macos"))]
        {
            use tauri_plugin_notification::NotificationExt;
            submit(&diagnostics, || {
                match app
                    .notification()
                    .builder()
                    .title("nuuasify")
                    .body(body)
                    .extra("targets", targets)
                    .show()
                {
                    Ok(()) => Submission::Submitted,
                    Err(_) => Submission::Unavailable,
                }
            })
        }
    })
    .await
    .map_err(|_| "알림 요청 결과를 확인하지 못했어요.".to_string())?
}

#[cfg(any(target_os = "macos", test))]
fn navigation(payload: &str) -> Option<Value> {
    let targets: Value = serde_json::from_str(payload).ok()?;
    let targets = targets.as_array()?;
    let targets: Vec<_> = targets
        .iter()
        .filter_map(|target| {
            let id = target["id"].as_str().filter(|id| !id.is_empty())?;
            let account = target["accountId"].as_str().filter(|id| !id.is_empty())?;
            Some(json!({"id":id,"accountId":account}))
        })
        .collect();
    Some(json!({"targets":targets}))
}

#[cfg(target_os = "macos")]
mod native {
    use super::*;
    use std::{
        ffi::{c_char, c_void, CStr, CString},
        ptr::NonNull,
    };

    struct Callback {
        navigate: Box<dyn Fn(Value) + Send + Sync>,
        diagnostics: Arc<Diagnostics>,
    }

    pub(crate) struct Observer {
        token: NonNull<c_void>,
        _callback: Box<Callback>,
    }

    // Native delivery and teardown are serialized on the main queue.
    unsafe impl Send for Observer {}
    unsafe impl Sync for Observer {}

    unsafe extern "C" {
        fn nuuasify_notification_observe(
            context: *mut c_void,
            callback: extern "C" fn(*mut c_void, i32, *const c_char),
        ) -> *mut c_void;
        fn nuuasify_notification_unobserve(token: *mut c_void);
        fn nuuasify_notification_send(
            body: *const c_char,
            targets: *const c_char,
            code: *mut i64,
        ) -> i32;
    }

    extern "C" fn dispatch(context: *mut c_void, event: i32, payload: *const c_char) {
        // unobserve drains/invalidates queued main-queue delivery before the Box drops.
        let callback = unsafe { &*context.cast::<Callback>() };
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match event {
            1 if !payload.is_null() => {
                callback.diagnostics.record(Stage::Tapped, None);
                if let Ok(payload) = unsafe { CStr::from_ptr(payload) }.to_str() {
                    if let Some(target) = navigation(payload) {
                        (callback.navigate)(target);
                    }
                }
            }
            2 => callback
                .diagnostics
                .record(Stage::ForegroundRequested, None),
            _ => {}
        }));
    }

    pub(crate) fn observe(
        diagnostics: Arc<Diagnostics>,
        navigate: impl Fn(Value) + Send + Sync + 'static,
    ) -> Result<Observer, String> {
        let mut callback = Box::new(Callback {
            navigate: Box::new(navigate),
            diagnostics: diagnostics.clone(),
        });
        let context = (&mut *callback as *mut Callback).cast::<c_void>();
        let token = NonNull::new(unsafe { nuuasify_notification_observe(context, dispatch) });
        match token {
            Some(token) => Ok(Observer {
                token,
                _callback: callback,
            }),
            None => {
                diagnostics.record(Stage::ObserverUnavailable, None);
                Err("macOS 알림 응답을 연결하지 못했어요.".into())
            }
        }
    }

    impl Drop for Observer {
        fn drop(&mut self) {
            unsafe { nuuasify_notification_unobserve(self.token.as_ptr()) };
        }
    }

    pub(super) fn send(body: &str, targets: &Value) -> Submission {
        let Ok(body) = CString::new(body) else {
            return Submission::Unavailable;
        };
        let Ok(targets) = CString::new(targets.to_string()) else {
            return Submission::Unavailable;
        };
        let mut code = 0;
        match unsafe { nuuasify_notification_send(body.as_ptr(), targets.as_ptr(), &mut code) } {
            0 => Submission::Accepted,
            1 => Submission::Rejected(code),
            2 => Submission::TimedOut,
            _ => Submission::Unavailable,
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) use native::{observe, Observer};

#[cfg(test)]
mod tests {
    use super::*;

    fn directory() -> PathBuf {
        let directory =
            std::env::temp_dir().join(format!("nuuasify-notification-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        directory
    }

    #[test]
    fn scheduling_acceptance_is_distinct_from_display_and_failures_propagate() {
        let directory = directory();
        let log = Diagnostics::new(Some(directory.clone()));
        assert_eq!(
            submit(&log, || Submission::Accepted).unwrap(),
            json!({"requested":true,"accepted":true})
        );
        assert!(submit(&log, || Submission::Rejected(42)).is_err());
        assert!(submit(&log, || Submission::TimedOut)
            .unwrap_err()
            .contains("결과를 확인하지 못"));
        assert!(submit(&log, || Submission::Unavailable).is_err());
        let entries: Vec<Value> = fs::read_to_string(directory.join("desktop-notifications.log"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(
            entries
                .iter()
                .map(|entry| entry["stage"].as_str().unwrap())
                .collect::<Vec<_>>(),
            [
                "requested",
                "accepted",
                "requested",
                "rejected",
                "requested",
                "timeout",
                "requested",
                "unavailable"
            ]
        );
        for entry in &entries {
            assert!(entry
                .as_object()
                .unwrap()
                .keys()
                .all(|key| ["timeMs", "stage", "code"].contains(&key.as_str())));
        }
        assert_eq!(entries[3]["code"], 42);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn diagnostics_rotation_retains_two_bounded_files() {
        let directory = directory();
        let log = Diagnostics::new(Some(directory.clone()));
        for _ in 0..2500 {
            log.record(Stage::Requested, None);
        }
        let files: Vec<_> = fs::read_dir(&directory).unwrap().collect();
        assert_eq!(files.len(), 2);
        for file in files {
            assert!(file.unwrap().metadata().unwrap().len() <= MAX_LOG_BYTES);
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn diagnostic_write_failure_does_not_change_submission_result() {
        let log = Diagnostics::new(None);
        assert!(submit(&log, || Submission::Accepted).is_ok());
        assert!(submit(&log, || Submission::Rejected(7)).is_err());
    }

    #[test]
    fn click_navigation_preserves_only_identifiers_and_ignores_malformed_payloads() {
        assert_eq!(
            navigation(
                r#"[{"id":"synthetic","accountId":"fixture","url":"https://private.invalid","token":"private-marker"},{"id":"invalid"}]"#
            ),
            Some(json!({"targets":[{"id":"synthetic","accountId":"fixture"}]}))
        );
        assert_eq!(navigation("[]"), Some(json!({"targets":[]})));
        assert_eq!(navigation("not json"), None);
        assert_eq!(navigation("{}"), None);
    }
}
