use crate::{
    notification_banners, notification_groups as groups,
    runtime::Runtime,
    workboard::{self as board, list, pick, text},
};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    os::unix::{
        fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
        io::AsRawFd,
        net::{UnixListener, UnixStream},
    },
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex, Weak,
    },
    time::Duration,
};

pub fn status(runtime: &Runtime) -> Value {
    let s = runtime.service.snapshot();
    let accounts: Vec<_> = list(&s["accounts"])
        .iter()
        .map(|account| {
            let mut status = pick(
                account,
                &[
                    "id",
                    "provider",
                    "name",
                    "syncing",
                    "lastSyncAt",
                    "error",
                    "nextRetryAt",
                    "unreadComplete",
                    "loadingUnread",
                    "unreadError",
                    "unreadScanComplete",
                    "unreadPendingComments",
                    "unreadFailedComments",
                    "unreadUnavailableComments",
                ],
            );
            if account["provider"] == "figma" {
                let issues: Vec<_> = list(&account["figmaFiles"])
                    .iter()
                    .enumerate()
                    .filter_map(|(index, key)| {
                        let issue = account["figmaFileIssues"].get(key.as_str()?)?;
                        Some(json!({"position":index + 1,"reason":issue}))
                    })
                    .collect();
                status["figmaFileIssues"] = json!(issues);
            }
            status
        })
        .collect();
    let notifications = list(&s["notifications"]);
    let preferences = &s["settings"];
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "online": s["online"],
        "accounts": accounts,
        "notifications": notifications.len(),
        "unread": notifications.iter().filter(|n| n["read"] != true).count(),
        "desktopBanners": {
            "enabled": preferences["desktopNotifications"],
            "kinds": preferences[notification_banners::SETTING]
        }
    })
}
fn limit(params: &Value) -> Result<usize, String> {
    params
        .get("limit")
        .unwrap_or(&json!(20))
        .as_u64()
        .filter(|n| (1..=200).contains(n))
        .map(|n| n as usize)
        .ok_or("limit은 1~200이어야 해요.".into())
}
fn orca_command(params: &Value) -> Result<(&'static str, Value), String> {
    let object = params.as_object().ok_or("잘못된 Orca 명령 인수예요.")?;
    let action = match object.get("action") {
        None => "status",
        Some(value) => value.as_str().ok_or("Orca action을 확인해 주세요.")?,
    };
    let (method, allowed) = match action {
        "status" => ("orca-state", &["action"][..]),
        "discover" => ("orca-discover", &["action"][..]),
        "retry" => ("orca-retry", &["action", "jobId"][..]),
        "report" => (
            "orca-report",
            &["action", "jobId", "outcome", "message"][..],
        ),
        _ => return Err("지원하지 않는 Orca 명령이에요.".into()),
    };
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err("지원하지 않는 Orca 명령 인수예요.".into());
    }
    if ["retry", "report"].contains(&action) {
        let job = params["jobId"]
            .as_str()
            .filter(|job| job.len() == 36)
            .ok_or("Orca 작업 UUID를 지정해 주세요.")?;
        uuid::Uuid::parse_str(job).map_err(|_| "Orca 작업 UUID를 확인해 주세요.")?;
    }
    let mut payload = object.clone();
    payload.remove("action");
    if action == "report" {
        if !["completed", "failed", "needs-input"]
            .contains(&params["outcome"].as_str().unwrap_or(""))
        {
            return Err("Orca 결과는 completed, failed, needs-input 중 하나여야 해요.".into());
        }
        let message = match object.get("message") {
            None => "",
            Some(value) => value
                .as_str()
                .ok_or("Orca 결과 메시지는 문자열이어야 해요.")?,
        };
        if message.len() > 2000 || message.contains('\0') {
            return Err("Orca 결과 메시지는 NUL 없이 2000바이트 이내여야 해요.".into());
        }
        payload.insert("message".into(), json!(message));
    }
    Ok((method, Value::Object(payload)))
}
pub fn handle(runtime: &Runtime, request: &Value) -> Result<Value, String> {
    if runtime.is_closed() {
        return Err("앱이 종료 중이에요.".into());
    }
    if !request.is_object() {
        return Err("잘못된 명령이에요.".into());
    }
    let default = json!({});
    let p = request.get("params").unwrap_or(&default);
    if !p.is_object() {
        return Err("잘못된 명령 인수예요.".into());
    }
    let command = text(request, "command");
    for key in ["grouped", "group"] {
        if p.get(key).is_some_and(|value| !value.is_boolean()) {
            return Err(format!("{key}는 boolean이어야 해요."));
        }
    }
    if (p.get("grouped").is_some() && command != "list")
        || (p.get("group").is_some() && !["open", "read", "unread"].contains(&command))
    {
        return Err("이 명령에서 지원하지 않는 묶음 옵션이에요.".into());
    }
    match command {
        "status" => Ok(status(runtime)),
        "orca" => {
            let (method, payload) = orca_command(p)?;
            runtime.orca_request(method, payload)
        }
        "refresh" => {
            runtime.service.dispatch("refresh", Value::Null)?;
            Ok(status(runtime))
        }
        "retry" => {
            let account = p["accountId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or("--account로 계정을 지정해 주세요.")?;
            runtime.service.dispatch("account-retry", json!(account))?;
            Ok(status(runtime))
        }
        "show" | "hide" => {
            runtime.emit(command, Value::Null);
            Ok(json!({"visible":command=="show"}))
        }
        "open" => {
            let items = list(&runtime.service.snapshot()["notifications"]);
            let selected = groups::resolve(&items, &p["id"], &p["accountId"])?;
            let item = groups::open_target(&items, selected, p["group"] == true);
            let direct = text(&item, "url");
            let target = if direct.is_empty() && item["product"] == "confluence" {
                text(&item, "searchUrl")
            } else {
                direct
            };
            if target.is_empty() {
                return Err("이 알림에는 열 수 있는 링크가 없어요.".into());
            }
            runtime.open_external(target)?;
            Ok(json!({"opened":true,"id":item["id"],"accountId":item["accountId"],"url":target}))
        }
        "read" | "unread" => {
            let account = p["accountId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("--account로 계정을 지정해 주세요.")?;
            let ids = p["ids"]
                .as_array()
                .filter(|a| !a.is_empty() && a.len() <= 100)
                .ok_or("알림 ID는 1~100개 지정해 주세요.")?;
            let items = list(&runtime.service.snapshot()["notifications"]);
            let unique = groups::read_ids(&items, ids, &p["accountId"], p["group"] == true)?;
            runtime.service.dispatch(
                "read",
                json!({"accountId":account,"ids":unique,"read":command=="read"}),
            )?;
            Ok(json!({"accountId":account,"updated":unique.len(),"read":command=="read"}))
        }
        "list" => {
            let n = limit(p)?;
            if p.get("eventType").is_some_and(|value| {
                value.as_str().is_none_or(|text| {
                    text.trim().is_empty() || text.contains('\0') || text.chars().count() > 120
                })
            }) {
                return Err("eventType은 비어 있지 않은 120자 이내 문자열이어야 해요.".into());
            }
            if let Some(v) = p.get("product") {
                if !["jira", "confluence", "gitlab", "bitbucket", "figma"]
                    .contains(&v.as_str().unwrap_or(""))
                {
                    return Err("지원하지 않는 제품이에요.".into());
                }
            }
            let q = p
                .get("query")
                .map(|v| {
                    v.as_str()
                        .filter(|s| s.chars().count() <= 500)
                        .ok_or("검색어는 500자 이내여야 해요.")
                })
                .transpose()?
                .unwrap_or("")
                .to_lowercase();
            let notifications = list(&runtime.service.snapshot()["notifications"]);
            if p["grouped"] == true {
                return Ok(groups::grouped_list(&notifications, p, &q, n));
            }
            let items: Vec<_> = notifications
                .into_iter()
                .filter(|item| groups::matches(item, p, &q))
                .collect();
            Ok(
                json!({"total":items.len(),"items":items.iter().take(n).map(|n|board::public_notification(n,false)).collect::<Vec<_>>()}),
            )
        }
        "work" | "context" | "brief" => {
            for k in ["refresh", "all", "reviews", "attention", "full"] {
                if p.get(k).is_some_and(|v| !v.is_boolean()) {
                    return Err(format!("{k}는 boolean이어야 해요."));
                }
            }
            if ["all", "reviews", "attention"]
                .iter()
                .filter(|k| p[**k] == true)
                .count()
                > 1
            {
                return Err("all, reviews, attention은 함께 사용할 수 없어요.".into());
            }
            if p["full"] == true && command != "context" {
                return Err("full은 context에서만 사용할 수 있어요.".into());
            }
            if let Some(id) = p.get("accountId") {
                if id.as_str().is_none_or(|s| s.is_empty() || s.len() > 200)
                    || p["full"] != true
                    || command != "context"
                {
                    return Err("account는 context --full에서 지정해 주세요.".into());
                }
            }
            let n = limit(p)?;
            if p.get("query")
                .is_some_and(|v| v.as_str().is_none_or(|s| s.chars().count() > 500))
            {
                return Err("검색어는 500자 이내여야 해요.".into());
            }
            let key = text(p, "key").to_uppercase();
            let mut params = p.clone();
            if command == "context" {
                if !regex::Regex::new(r"^[A-Z][A-Z0-9_]{0,49}-\d{1,15}$")
                    .unwrap()
                    .is_match(&key)
                {
                    return Err("올바른 티켓 키를 지정해 주세요.".into());
                }
                params["key"] = json!(key);
                if let Some(site) = p.get("site") {
                    let s = site
                        .as_str()
                        .filter(|s| {
                            s.len() <= 253
                                && regex::Regex::new(r"(?i)^[a-z0-9.-]+$").unwrap().is_match(s)
                        })
                        .ok_or("site에는 Jira 호스트 이름을 지정해 주세요.")?;
                    params["site"] = json!(s.to_lowercase());
                }
                if p["full"] == true {
                    return runtime.full_context(&params);
                }
            }
            let work = runtime
                .service
                .dispatch("work", json!(p["refresh"] == true))?;
            let ns = list(&runtime.service.snapshot()["notifications"]);
            let mode = if command == "context"
                || command == "brief"
                || p["all"] == true
                || p["attention"] == true
            {
                "tickets"
            } else if p["reviews"] == true {
                "reviews"
            } else {
                "mine"
            };
            let board = board::build(
                &work,
                &ns,
                mode,
                if command == "work" {
                    text(p, "query")
                } else {
                    ""
                },
            );
            let mut result = board::metadata(&work);
            let cards = list(&board["cards"]);
            if command == "context" {
                let matches: Vec<_> = cards
                    .iter()
                    .filter(|c| {
                        c["key"] == key
                            && (params["site"].is_null()
                                || url::Url::parse(text(c, "url"))
                                    .ok()
                                    .and_then(|u| u.host_str().map(str::to_owned))
                                    .as_deref()
                                    == params["site"].as_str())
                    })
                    .collect();
                if matches.len() > 1 {
                    return Err(
                        "같은 티켓 키가 여러 사이트에 있어요. --site HOST로 지정해 주세요.".into(),
                    );
                }
                let card=matches.first().ok_or("현재 업무 목록에서 티켓을 찾지 못했어요. work --all로 목록과 연결 상태를 확인해 주세요.")?;
                result["card"] = board::public_card(card, true);
                return Ok(result);
            }
            if command == "brief" {
                let mine = list(&board::build(&work, &ns, "mine", "")["cards"]);
                let reviews = list(&board::build(&work, &ns, "reviews", "")["cards"]);
                let attention: Vec<_> = cards
                    .iter()
                    .filter(|c| !board::attention(c).is_empty())
                    .cloned()
                    .collect();
                let mut mentions: Vec<_> = ns.into_iter().filter(board::unread_mention).collect();
                mentions.sort_by(|a, b| text(b, "timestamp").cmp(text(a, "timestamp")));
                let section = |cs: &[Value]| json!({"total":cs.len(),"items":cs.iter().take(n).map(|c|board::public_card(c,false)).collect::<Vec<_>>(),"truncated":cs.len()>n});
                result["generatedAt"] =
                    json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
                result["scope"] = json!("current");
                result["summary"] = json!({"work":mine.len(),"reviews":reviews.len(),"unreadMentions":mentions.len(),"attention":attention.len()});
                result["sections"] = json!({"work":section(&mine),"reviews":section(&reviews),"attention":section(&attention),"mentions":{"total":mentions.len(),"truncated":mentions.len()>n,"items":mentions.iter().take(n).map(|v|board::public_notification(v,true)).collect::<Vec<_>>()}});
                return Ok(result);
            }
            let visible: Vec<_> = cards
                .into_iter()
                .filter(|c| p["attention"] != true || !board::attention(c).is_empty())
                .collect();
            result["view"] = json!(if p["attention"] == true {
                "attention"
            } else {
                mode
            });
            result["total"] = json!(visible.len());
            result["totalTickets"] = board["total"].clone();
            result["totalMine"] = board["mine"].clone();
            result["totalReviews"] = board["reviews"].clone();
            result["items"] = json!(visible
                .iter()
                .take(n)
                .map(|c| board::public_card(c, false))
                .collect::<Vec<_>>());
            Ok(result)
        }
        _ => Err("지원하지 않는 명령이에요.".into()),
    }
}

pub struct Server {
    // This persistent file must never be unlinked: all process generations must
    // contend on the same inode, including concurrent stale-socket recovery.
    _lease: fs::File,
    stopped: Arc<AtomicBool>,
    socket: PathBuf,
    inode: u64,
    clients: Arc<Mutex<std::collections::HashMap<usize, UnixStream>>>,
}
impl Server {
    pub fn start(socket: PathBuf, runtime: Weak<Runtime>) -> Result<Self, String> {
        let parent = socket.parent().ok_or("CLI 소켓 경로를 확인해 주세요.")?;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)
            .map_err(|_| "CLI 소켓 폴더를 만들지 못했어요.")?;
        let m = fs::symlink_metadata(parent).map_err(|_| "CLI 소켓 폴더를 확인하지 못했어요.")?;
        if !m.is_dir() || m.uid() != unsafe { libc::getuid() } || m.mode() & 0o077 != 0 {
            return Err("CLI 소켓 폴더는 현재 사용자만 접근할 수 있어야 해요.".into());
        }
        let lease_path = socket.with_extension("lock");
        let lease = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&lease_path)
            .map_err(|_| "CLI 실행 잠금 파일을 확인하지 못했어요.")?;
        let metadata = lease
            .metadata()
            .map_err(|_| "CLI 실행 잠금을 확인하지 못했어요.")?;
        if !metadata.is_file()
            || metadata.uid() != unsafe { libc::getuid() }
            || metadata.mode() & 0o077 != 0
            || metadata.nlink() != 1
            || !fs::symlink_metadata(&lease_path).is_ok_and(|path| {
                path.is_file() && path.ino() == metadata.ino() && path.dev() == metadata.dev()
            })
        {
            return Err("CLI 실행 잠금은 현재 사용자 전용 파일이어야 해요.".into());
        }
        if unsafe { libc::flock(lease.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err("CLI 서버가 이미 실행 중이거나 실행 잠금을 얻지 못했어요.".into());
        }
        if let Ok(m) = fs::symlink_metadata(&socket) {
            if !m.file_type().is_socket() || m.uid() != unsafe { libc::getuid() } {
                return Err("기존 파일을 CLI 소켓으로 덮어쓰지 않아요.".into());
            }
            match UnixStream::connect(&socket) {
                Ok(_) => return Err("CLI 서버가 이미 실행 중이에요.".into()),
                Err(e)
                    if [Some(libc::ECONNREFUSED), Some(libc::ENOENT)]
                        .contains(&e.raw_os_error()) => {}
                Err(_) => return Err("기존 CLI 연결 상태를 확인하지 못했어요.".into()),
            }
            fs::remove_file(&socket).map_err(|_| "기존 CLI 소켓을 정리하지 못했어요.")?;
        }
        let listener = UnixListener::bind(&socket).map_err(|_| "CLI 서버를 시작하지 못했어요.")?;
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o600))
            .map_err(|_| "CLI 소켓 권한을 설정하지 못했어요.")?;
        let inode = fs::metadata(&socket)
            .map_err(|_| "CLI 소켓을 확인하지 못했어요.")?
            .ino();
        listener
            .set_nonblocking(true)
            .map_err(|_| "CLI 서버를 시작하지 못했어요.")?;
        let stopped = Arc::new(AtomicBool::new(false));
        let flag = stopped.clone();
        let clients = Arc::new(Mutex::new(
            std::collections::HashMap::<usize, UnixStream>::new(),
        ));
        let copies = clients.clone();
        let count = Arc::new(AtomicUsize::new(0));
        let next = AtomicUsize::new(1);
        std::thread::spawn(move || {
            while !flag.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        // macOS accepted sockets inherit the listener's nonblocking flag.
                        if stream.set_nonblocking(false).is_err() {
                            continue;
                        }
                        if count.fetch_add(1, Ordering::AcqRel) >= 32 {
                            count.fetch_sub(1, Ordering::AcqRel);
                            continue;
                        }
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(180)));
                        let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
                        let client_id = next.fetch_add(1, Ordering::Relaxed);
                        if let Ok(copy) = stream.try_clone() {
                            copies.lock().unwrap().insert(client_id, copy);
                        }
                        let runtime = runtime.clone();
                        let count = count.clone();
                        let copies = copies.clone();
                        std::thread::spawn(move || {
                            serve(stream, runtime);
                            count.fetch_sub(1, Ordering::AcqRel);
                            copies.lock().unwrap().remove(&client_id);
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(30))
                    }
                    Err(_) => break,
                }
            }
        });
        Ok(Self {
            _lease: lease,
            stopped,
            socket,
            inode,
            clients,
        })
    }
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        for (_, c) in self.clients.lock().unwrap().drain() {
            let _ = c.shutdown(std::net::Shutdown::Both);
        }
        if fs::symlink_metadata(&self.socket)
            .is_ok_and(|m| m.ino() == self.inode && m.file_type().is_socket())
        {
            let _ = fs::remove_file(&self.socket);
        }
    }
}
impl Drop for Server {
    fn drop(&mut self) {
        self.stop();
    }
}
fn serve(mut stream: UnixStream, runtime: Weak<Runtime>) {
    let result = (|| {
        let mut bytes = vec![];
        (&mut BufReader::new(&mut stream))
            .take(128 * 1024 + 1)
            .read_until(b'\n', &mut bytes)
            .map_err(|_| "CLI 명령을 읽지 못했어요.")?;
        if bytes.len() > 128 * 1024 {
            return Err("명령이 너무 길어요.".to_owned());
        }
        let req: Value =
            serde_json::from_slice(&bytes).map_err(|_| "올바른 JSON 명령이 필요해요.")?;
        let runtime = runtime.upgrade().ok_or("앱이 종료 중이에요.")?;
        handle(&runtime, &req)
    })();
    let envelope = match result {
        Ok(v) => json!({"ok":true,"result":v}),
        Err(e) => json!({"ok":false,"error":e}),
    };
    if let Ok(mut bytes) = serde_json::to_vec(&envelope) {
        bytes.push(b'\n');
        let _ = stream.write_all(&bytes);
    }
}

#[cfg(test)]
mod orca_tests {
    use super::*;
    #[test]
    fn orca_socket_whitelist_rejects_extra_fields_and_invalid_reports() {
        let job = "12345678-1234-4234-8234-123456789abc";
        assert_eq!(orca_command(&json!({})).unwrap(), ("orca-state", json!({})));
        assert_eq!(
            orca_command(&json!({"action":"discover"})).unwrap(),
            ("orca-discover", json!({}))
        );
        assert_eq!(
            orca_command(&json!({"action":"retry","jobId":job})).unwrap(),
            ("orca-retry", json!({"jobId":job}))
        );
        assert_eq!(
            orca_command(&json!({"action":"report","jobId":job,"outcome":"completed"})).unwrap(),
            (
                "orca-report",
                json!({"jobId":job,"outcome":"completed","message":""})
            )
        );
        for params in [
            json!({"action":"orca-configure"}),
            json!({"action":"status","method":"settings"}),
            json!({"action":"discover","jobId":job}),
            json!({"action":"retry","jobId":"bad"}),
            json!({"action":"report","jobId":job,"outcome":"running"}),
            json!({"action":"report","jobId":job,"outcome":"completed","message":false}),
            json!({"action":"report","jobId":job,"outcome":"completed","message":"a\0b"}),
            json!({"action":"report","jobId":job,"outcome":"completed","message":"한".repeat(667)}),
        ] {
            assert!(orca_command(&params).is_err(), "{params}");
        }
    }
}
