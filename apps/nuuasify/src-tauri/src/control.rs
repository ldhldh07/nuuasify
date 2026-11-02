use crate::{
    runtime::Runtime,
    workboard::{self as board, list, pick, text},
};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    os::unix::{
        fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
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
    json!({"version":env!("CARGO_PKG_VERSION"),"online":s["online"],"accounts":list(&s["accounts"]).iter().map(|a|pick(a,&["id","provider","name","syncing","lastSyncAt","error","nextRetryAt"])).collect::<Vec<_>>(),"notifications":list(&s["notifications"]).len(),"unread":list(&s["notifications"]).iter().filter(|n|n["read"]!=true).count()})
}
fn resolve(runtime: &Runtime, id: &Value, account: &Value) -> Result<Value, String> {
    let id = id
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 4096)
        .ok_or("알림 ID를 지정해 주세요.")?;
    let matches: Vec<_> = list(&runtime.service.snapshot()["notifications"])
        .into_iter()
        .filter(|n| n["id"] == id && (account.is_null() || n["accountId"] == *account))
        .collect();
    if matches.len() != 1 {
        return Err("알림을 하나로 찾을 수 없어요. --account로 계정을 지정해 주세요.".into());
    }
    Ok(matches[0].clone())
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
pub fn full_context(runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let key = text(params, "key").to_uppercase();
    let raw=runtime.service.dispatch("ticket-context",json!({"key":key,"site":params["site"],"accountId":params["accountId"],"refresh":params["refresh"]}))?;
    let issue = list(&raw["work"]["accounts"])
        .iter()
        .find(|a| a["provider"] == "atlassian")
        .and_then(|a| list(&a["issues"]).first().cloned())
        .ok_or("상세 티켓을 구성하지 못했어요.")?;
    let ns: Vec<_> = list(&runtime.service.snapshot()["notifications"])
        .into_iter()
        .filter(|n| {
            let urls = (
                url::Url::parse(text(n, "url")),
                url::Url::parse(text(&issue, "url")),
            );
            match urls {
                (Ok(a), Ok(b)) => {
                    n["product"] == "jira" && a.origin() == b.origin() && a.path() == b.path()
                }
                _ => false,
            }
        })
        .collect();
    let cards = board::build(&raw["work"], &ns, "tickets", "");
    let card = list(&cards["cards"])
        .into_iter()
        .find(|c| c["url"] == issue["url"])
        .ok_or("상세 티켓을 구성하지 못했어요.")?;
    let timeline = board::timeline(&card, &raw["changes"]);
    let mut result = board::metadata(&raw["work"]);
    result["partial"] = json!(
        result["partial"] == true
            || !raw["error"].is_null()
            || raw["comments"]["unavailable"] == true
            || raw["comments"]["truncated"] == true
            || raw["description"]["truncated"] == true
            || raw["changes"]["unavailable"] == true
            || raw["changes"]["truncated"] == true
            || timeline["truncated"] == true
            || timeline["undated"].as_u64().unwrap_or(0) > 0
    );
    for k in ["fetchedAt", "stale", "error", "nextRetryAt"] {
        result[k] = raw[k].clone();
    }
    result["full"] = json!(true);
    result["externalContent"] = json!(true);
    result["timeline"] = timeline;
    result["card"] = board::public_card(&card, true);
    result["description"] = pick(&raw["description"], &["text", "truncated"]);
    result["description"]["format"] = json!("plain-text");
    result["changes"] = if raw["changes"].is_null() {
        Value::Null
    } else {
        let mut c = pick(
            &raw["changes"],
            &["total", "truncated", "unavailable", "error"],
        );
        c["items"] = json!(list(&raw["changes"]["items"])
            .iter()
            .map(|c| pick(c, &["id", "timestamp", "authorName", "from", "to"]))
            .collect::<Vec<_>>());
        c
    };
    result["comments"] = pick(
        &raw["comments"],
        &["total", "truncated", "unavailable", "error"],
    );
    result["comments"]["items"] = json!(list(&raw["comments"]["items"])
        .iter()
        .map(|c| pick(
            c,
            &[
                "id",
                "url",
                "authorName",
                "createdAt",
                "updatedAt",
                "text",
                "truncated"
            ]
        ))
        .collect::<Vec<_>>());
    Ok(result)
}
pub fn activity_response(runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let full = full_context(runtime, params)?;
    let mut result = pick(
        &full,
        &["timeline", "fetchedAt", "stale", "error", "nextRetryAt"],
    );
    result["partial"] = json!(
        full["stale"] == true
            || full["timeline"]["truncated"] == true
            || full["timeline"]["undated"].as_u64().unwrap_or(0) > 0
            || full["changes"]["unavailable"] == true
            || full["changes"]["truncated"] == true
            || full["online"] == false
            || list(&full["sources"])
                .iter()
                .any(|s| s["lastSyncAt"].is_null()
                    || !s["error"].is_null()
                    || ["truncated", "detailLimited", "linksUnavailable"]
                        .iter()
                        .any(|k| s[*k] == true))
    );
    result["changes"] = if full["changes"].is_null() {
        Value::Null
    } else {
        pick(&full["changes"], &["unavailable", "truncated"])
    };
    Ok(result)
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
    match command {
        "status" => Ok(status(runtime)),
        "refresh" => {
            runtime.service.dispatch("refresh", Value::Null)?;
            Ok(status(runtime))
        }
        "show" | "hide" => {
            runtime.emit(command, Value::Null);
            Ok(json!({"visible":command=="show"}))
        }
        "open" => {
            let item = resolve(runtime, &p["id"], &p["accountId"])?;
            if text(&item, "url").is_empty() {
                return Err("이 알림에는 열 수 있는 링크가 없어요.".into());
            }
            runtime.open_external(text(&item, "url"))?;
            Ok(
                json!({"opened":true,"id":item["id"],"accountId":item["accountId"],"url":item["url"]}),
            )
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
            let mut unique = vec![];
            for id in ids {
                resolve(runtime, id, &p["accountId"])?;
                if !unique.contains(id) {
                    unique.push(id.clone());
                }
            }
            runtime.service.dispatch(
                "read",
                json!({"accountId":account,"ids":unique,"read":command=="read"}),
            )?;
            Ok(json!({"accountId":account,"updated":unique.len(),"read":command=="read"}))
        }
        "list" => {
            let n = limit(p)?;
            if let Some(v) = p.get("product") {
                if !["jira", "confluence", "gitlab", "bitbucket"]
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
            let items: Vec<_> = list(&runtime.service.snapshot()["notifications"])
                .into_iter()
                .filter(|n| {
                    (p["unread"] != true || n["read"] != true)
                        && (p["product"].is_null() || p["product"] == n["product"])
                        && (p["accountId"].is_null() || p["accountId"] == n["accountId"])
                        && (q.is_empty()
                            || format!(
                                "{} {} {}",
                                text(n, "title"),
                                text(n, "description"),
                                text(n, "url")
                            )
                            .to_lowercase()
                            .contains(&q))
                })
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
                    return full_context(runtime, &params);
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
