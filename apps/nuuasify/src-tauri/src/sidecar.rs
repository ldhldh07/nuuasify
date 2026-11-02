use serde_json::{json, Value};
use std::os::unix::process::CommandExt;
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc::{sync_channel, SyncSender},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::sync::{oneshot, watch};

type Reply = Result<Value, String>;
const MAX_REQUEST_BYTES: usize = 128 * 1024;
const MAX_ACTIVE_REQUESTS: usize = 64;

pub struct Sidecar {
    child: Mutex<Option<Child>>,
    input: Mutex<Option<SyncSender<Vec<u8>>>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Reply>>>,
    sequence: AtomicU64,
    ready: watch::Sender<Option<Result<(), String>>>,
}

impl Sidecar {
    pub fn spawn(
        node: &Path,
        root: &Path,
        host: &Path,
        callback: impl Fn(Value) + Send + 'static,
    ) -> Result<Arc<Self>, String> {
        let mut child = Command::new(node)
            .arg(root.join("runtime/service.cjs"))
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env("NUUASIFY_HOST_BINARY", host)
            .env("NUUASIFY_RUNTIME", "tauri")
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|_| "동기화 서비스를 시작하지 못했어요.".to_string())?;
        let mut input = child
            .stdin
            .take()
            .ok_or("동기화 서비스 연결을 만들지 못했어요.")?;
        let output = child
            .stdout
            .take()
            .ok_or("동기화 서비스 연결을 만들지 못했어요.")?;
        let (ready, _) = watch::channel(None);
        let (sender, frames) = sync_channel::<Vec<u8>>(MAX_ACTIVE_REQUESTS);
        // A service waiting for Keychain authorization must never block the UI
        // or hold the shutdown path while its stdin pipe is full.
        std::thread::spawn(move || {
            for frame in frames {
                if input.write_all(&frame).is_err() {
                    break;
                }
            }
        });
        let sidecar = Arc::new(Self {
            child: Mutex::new(Some(child)),
            input: Mutex::new(Some(sender)),
            pending: Mutex::new(HashMap::new()),
            sequence: AtomicU64::new(1),
            ready,
        });
        let reader = Arc::clone(&sidecar);
        std::thread::spawn(move || {
            let mut output = BufReader::new(output);
            loop {
                let mut line = Vec::new();
                // Bound a single service frame without retaining an unbounded stream.
                let read = (&mut output)
                    .take(16 * 1024 * 1024 + 1)
                    .read_until(b'\n', &mut line);
                if !matches!(read, Ok(n) if n > 0 && n <= 16 * 1024 * 1024) {
                    break;
                }
                let Ok(frame) = serde_json::from_slice::<Value>(&line) else {
                    break;
                };
                if let Some(id) = frame["id"].as_u64() {
                    if let Some(reply) = reader.pending.lock().unwrap().remove(&id) {
                        let result = if frame["ok"] == true {
                            Ok(frame["value"].clone())
                        } else {
                            Err(frame["error"]
                                .as_str()
                                .unwrap_or("요청에 실패했어요.")
                                .to_string())
                        };
                        let _ = reply.send(result);
                    }
                } else if frame.get("id").is_some() {
                    break;
                } else if frame["event"] == "service-ready" {
                    reader.ready.send_replace(Some(Ok(())));
                } else {
                    callback(frame);
                }
            }
            reader.ready.send_replace(Some(Err(
                "동기화 서비스가 종료됐어요. 앱을 다시 실행해 주세요.".into(),
            )));
            reader.pending.lock().unwrap().clear();
            callback(json!({"event":"service-stopped"}));
            reader.stop();
        });
        Ok(sidecar)
    }

    async fn wait_ready(&self) -> Result<(), String> {
        let mut receiver = self.ready.subscribe();
        let status = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                if let Some(status) = receiver.borrow().clone() {
                    return status;
                }
                receiver
                    .changed()
                    .await
                    .map_err(|_| "동기화 서비스 연결이 닫혔어요.".to_string())?;
            }
        })
        .await
        .map_err(|_| "동기화 서비스가 아직 준비되지 않았어요.".to_string())?;
        status
    }

    pub async fn request(&self, method: &str, args: Value) -> Reply {
        self.wait_ready().await?;
        let id = self.sequence.fetch_add(1, Ordering::Relaxed);
        let (send, receive) = oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            if pending.len() >= MAX_ACTIVE_REQUESTS {
                return Err("진행 중인 요청을 기다려 주세요.".into());
            }
            pending.insert(id, send);
        }
        let result = self.write(&json!({ "id": id, "method": method, "args": args }));
        if result.is_err() {
            self.pending.lock().unwrap().remove(&id);
            return result.map(|_| Value::Null);
        }
        let reply = tokio::time::timeout(Duration::from_secs(180), receive).await;
        self.pending.lock().unwrap().remove(&id);
        reply
            .map_err(|_| "요청 시간이 초과됐어요.".to_string())?
            .map_err(|_| "동기화 서비스 연결이 닫혔어요.".to_string())?
    }

    fn write(&self, value: &Value) -> Result<(), String> {
        let mut frame = serde_json::to_vec(value).map_err(|_| "요청을 만들지 못했어요.")?;
        // Match the Node protocol's whole-frame bound, including method and ID.
        if frame.len() > MAX_REQUEST_BYTES {
            return Err("서비스 요청이 너무 길어요.".into());
        }
        frame.push(b'\n');
        let input = self.input.lock().unwrap();
        input
            .as_ref()
            .ok_or("동기화 서비스가 종료됐어요.")?
            .try_send(frame)
            .map_err(|_| "진행 중인 요청을 기다려 주세요.".into())
    }

    pub fn native_result(&self, value: Value) {
        let id = self.sequence.fetch_add(1, Ordering::Relaxed);
        let _ = self.write(&json!({"id":id,"method":"native-result","args":[value]}));
    }

    pub fn stop(&self) {
        self.input.lock().unwrap().take();
        if let Some(mut child) = self.child.lock().unwrap().take() {
            // Keep the unreaped child PID reserved while terminating its private
            // group, including a Keychain helper blocked on user authorization.
            // EOF first allows Node to close the socket during normal shutdown.
            std::thread::sleep(Duration::from_millis(250));
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGTERM);
            }
            std::thread::sleep(Duration::from_millis(100));
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGKILL);
            }
            let _ = child.wait();
        }
    }
}

use std::io::Read;

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        path::PathBuf,
        time::{Instant, SystemTime, UNIX_EPOCH},
    };

    #[test]
    fn native_replies_have_distinct_transport_ids_and_enforce_whole_frame_limit() {
        let (sender, frames) = sync_channel(4);
        let (ready, _) = watch::channel(Some(Ok(())));
        let sidecar = Sidecar {
            child: Mutex::new(None),
            input: Mutex::new(Some(sender)),
            pending: Mutex::new(HashMap::new()),
            sequence: AtomicU64::new(1),
            ready,
        };
        sidecar.native_result(json!({"id":4,"ok":true}));
        sidecar.native_result(json!({"id":5,"ok":true}));
        let first: Value = serde_json::from_slice(&frames.recv().unwrap()).unwrap();
        let second: Value = serde_json::from_slice(&frames.recv().unwrap()).unwrap();
        assert_ne!(first["id"], second["id"]);
        assert_eq!(first["args"][0]["id"], 4);
        assert_eq!(second["args"][0]["id"], 5);
        assert!(sidecar
            .write(&json!({"id":3,"method":"settings","args":["x".repeat(MAX_REQUEST_BYTES)]}))
            .is_err());
        assert!(frames.try_recv().is_err());
    }

    struct Fixture {
        service: Arc<Sidecar>,
        root: PathBuf,
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            self.service.stop();
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn full_stdin_pipe_does_not_block_requests_or_owned_process_group_shutdown() {
        let root = std::env::temp_dir().join(format!(
            "nuuasify-blocked-sidecar-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&root).unwrap();
        fs::create_dir(root.join("runtime")).unwrap();
        fs::write(
            root.join("runtime/service.cjs"),
            "printf '%s\\n' '{\"event\":\"service-ready\"}'\n/bin/sleep 30\n",
        )
        .unwrap();
        let service = Sidecar::spawn(
            Path::new("/bin/sh"),
            &root,
            Path::new("/usr/bin/true"),
            |_| {},
        )
        .unwrap();
        let fixture = Fixture { service, root };
        let frame = json!({"id":1,"method":"settings","args":["x".repeat(64*1024)]});
        let started = Instant::now();
        let mut busy = 0;
        for _ in 0..100 {
            if fixture.service.write(&frame).is_err() {
                busy += 1;
            }
        }
        assert!(busy > 0, "bounded writer must apply backpressure");
        fixture.service.stop();
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "blocked child prevented shutdown"
        );
    }
}
