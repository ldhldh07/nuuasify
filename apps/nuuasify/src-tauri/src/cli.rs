//! Native CLI client and managed launcher: no interpreter or runtime dependency.
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    os::unix::{
        fs::{OpenOptionsExt, PermissionsExt},
        net::UnixStream,
    },
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
pub const HELP: &str = include_str!("../cli-help.txt");
pub fn app_path(exe: &Path) -> Option<PathBuf> {
    let app = exe.parent()?.parent()?.parent()?;
    if app.extension()? == "app" {
        Some(app.to_path_buf())
    } else {
        None
    }
}
pub fn parse(args: &[String]) -> Result<Value, String> {
    let command = args.first().map(String::as_str).unwrap_or("status");
    if ["--help", "-h", "help"].contains(&command) || args.iter().any(|a| a == "--help") {
        return Ok(json!({"help":true}));
    }
    if command == "orca" {
        return parse_orca(&args[1..]);
    }
    if ![
        "status", "doctor", "start", "list", "refresh", "work", "context", "brief", "open", "read",
        "unread", "show", "hide", "retry",
    ]
    .contains(&command)
    {
        return Err("Unknown command. Run nuuasify --help.".into());
    }
    let mut p = json!({});
    let mut ids = vec![];
    let mut i = 1;
    while i < args.len() {
        let value = args[i].as_str();
        i += 1;
        if value == "--json" {
            continue;
        }
        if (["--all", "--reviews", "--attention"].contains(&value) && command == "work")
            || (value == "--refresh" && ["work", "context", "brief"].contains(&command))
            || (value == "--full" && command == "context")
            || (["--unread", "--grouped"].contains(&value) && command == "list")
            || (value == "--group" && ["open", "read", "unread"].contains(&command))
        {
            p[&value[2..]] = json!(true);
            continue;
        }
        let key = match value {
            "--product" => Some("product"),
            "--query" => Some("query"),
            "--account" => Some("accountId"),
            "--limit" => Some("limit"),
            "--site" => Some("site"),
            _ => None,
        };
        if let Some(k) = key {
            let allowed = (command == "list" && k != "site")
                || (command == "work" && ["query", "limit"].contains(&k))
                || (command == "context" && ["site", "accountId"].contains(&k))
                || (command == "brief" && k == "limit")
                || (k == "accountId" && ["open", "read", "unread", "retry"].contains(&command));
            if !allowed {
                return Err(format!("Option {value} is not supported for {command}."));
            }
            let next = args
                .get(i)
                .filter(|v| !v.is_empty() && !v.starts_with("--"))
                .ok_or(format!("Missing value for {value}."))?;
            i += 1;
            if p.get(k).is_some() {
                return Err(format!("Duplicate option: {value}."));
            }
            p[k] = if k == "limit" {
                let n = next.parse::<f64>().map_err(|_| "--limit must be 1..200.")?;
                if !n.is_finite() || n.fract() != 0.0 || !(1.0..=200.0).contains(&n) {
                    return Err("--limit must be 1..200.".into());
                }
                json!(n as u64)
            } else {
                json!(next)
            };
        } else if value.starts_with('-') {
            return Err(format!("Unknown option: {value}."));
        } else {
            ids.push(value.to_owned());
        }
    }
    match command {
        "context" => {
            if ids.len() != 1
                || !regex::Regex::new(r"(?i)^[a-z][a-z0-9_]{0,49}-\d{1,15}$")
                    .unwrap()
                    .is_match(&ids[0])
            {
                return Err("context requires one Jira issue key.".into());
            }
            p["key"] = json!(ids[0].to_uppercase());
        }
        "open" => {
            if ids.len() != 1 {
                return Err("open requires one notification ID.".into());
            }
            p["id"] = json!(ids[0]);
        }
        "read" | "unread" => {
            if ids.is_empty() || p["accountId"].is_null() {
                return Err("read/unread requires notification IDs and --account ID.".into());
            }
            p["ids"] = json!(ids);
        }
        _ => {
            if !ids.is_empty() {
                return Err(format!("Unexpected arguments for {command}."));
            }
        }
    }
    if ["all", "reviews", "attention"]
        .iter()
        .filter(|k| p[**k] == true)
        .count()
        > 1
    {
        return Err("--all, --reviews and --attention cannot be combined.".into());
    }
    if command == "retry" && p["accountId"].is_null() {
        return Err("retry requires --account ID.".into());
    }
    if command == "context" && !p["accountId"].is_null() && p["full"] != true {
        return Err("context --account requires --full.".into());
    }
    Ok(json!({"command":command,"params":p}))
}
fn parse_orca(args: &[String]) -> Result<Value, String> {
    let args: Vec<&str> = args
        .iter()
        .map(String::as_str)
        .filter(|arg| *arg != "--json")
        .collect();
    let action = args.first().copied().unwrap_or("status");
    if !["status", "discover", "retry", "report"].contains(&action) {
        return Err("Unknown Orca action. Use status, discover, retry or report.".into());
    }
    let mut params = json!({"action":action});
    let mut index = 1;
    if ["retry", "report"].contains(&action) {
        let job = args
            .get(index)
            .ok_or("Orca retry/report requires one job UUID.")?;
        if uuid::Uuid::parse_str(job).is_err() || job.len() != 36 {
            return Err("Orca retry/report requires one job UUID.".into());
        }
        params["jobId"] = json!(job);
        index += 1;
    }
    while index < args.len() {
        let option = args[index];
        index += 1;
        let key = match option {
            "--outcome" if action == "report" => "outcome",
            "--message" if action == "report" => "message",
            _ => return Err(format!("Unsupported argument for orca {action}: {option}.")),
        };
        if params.get(key).is_some() {
            return Err(format!("Duplicate option: {option}."));
        }
        let value = args
            .get(index)
            .filter(|value| !value.is_empty() && !value.starts_with("--"))
            .ok_or(format!("Missing value for {option}."))?;
        index += 1;
        if value.contains('\0') || value.len() > 2000 {
            return Err("Orca report text must be at most 2000 UTF-8 bytes without NUL.".into());
        }
        params[key] = json!(value);
    }
    if action == "report" {
        if !["completed", "failed", "needs-input"]
            .contains(&params["outcome"].as_str().unwrap_or(""))
        {
            return Err("Orca report requires --outcome completed|failed|needs-input.".into());
        }
        if params.get("message").is_none() {
            params["message"] = json!("");
        }
    }
    Ok(json!({"command":"orca","params":params}))
}
fn socket_path() -> Result<PathBuf, String> {
    if let Some(p) = std::env::var_os("NUUASIFY_SOCKET_PATH") {
        return Ok(PathBuf::from(p));
    }
    Ok(home()?.join("Library/Application Support/nuuasify/agent/control.sock"))
}
fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or("사용자 폴더를 찾지 못했어요.".into())
}
pub fn send(request: &Value, path: &Path, timeout: Duration) -> Result<Value, String> {
    let mut socket = UnixStream::connect(path).map_err(|e| {
        if [Some(libc::ENOENT), Some(libc::ECONNREFUSED)].contains(&e.raw_os_error()) {
            "nuuasify app is not running. Open the desktop app and retry."
        } else {
            "Cannot connect to the local nuuasify app."
        }
    })?;
    socket
        .set_read_timeout(Some(timeout))
        .map_err(|_| "Cannot configure local connection.")?;
    socket
        .set_write_timeout(Some(timeout))
        .map_err(|_| "Cannot configure local connection.")?;
    let mut bytes = serde_json::to_vec(request).map_err(|_| "Invalid command.")?;
    if bytes.len() > 128 * 1024 {
        return Err("명령이 너무 길어요.".into());
    }
    bytes.push(b'\n');
    socket
        .write_all(&bytes)
        .map_err(|_| "Cannot send command to nuuasify.")?;
    let mut response = vec![];
    BufReader::new(socket)
        .take(4 * 1024 * 1024 + 1)
        .read_until(b'\n', &mut response)
        .map_err(|_| {
            "Request timed out. The operation may still be running; check status before retrying."
        })?;
    if response.len() > 4 * 1024 * 1024 {
        return Err("Response is too large; use a smaller --limit.".into());
    }
    if response.is_empty() {
        return Err(
            "nuuasify closed the connection before replying. Check status before retrying.".into(),
        );
    }
    let v: Value =
        serde_json::from_slice(&response).map_err(|_| "Invalid response from nuuasify.")?;
    match v["ok"].as_bool() {
        Some(true) => Ok(v["result"].clone()),
        Some(false) => Err(v["error"].as_str().unwrap_or("Command failed.").to_owned()),
        None => Err("Invalid response from nuuasify.".into()),
    }
}
fn connection(path: &Path) -> Value {
    match send(
        &json!({"command":"status","params":{}}),
        path,
        Duration::from_secs(2),
    ) {
        Ok(s) => json!({"appRunning":true,"appVersion":s["version"]}),
        Err(_) => json!({"appRunning":false,"appVersion":null}),
    }
}
pub fn run(args: Vec<String>) -> Result<i32, String> {
    if args.first().is_some_and(|arg| arg == "mcp") {
        if args.len() == 2 && args[1] == "--help" {
            print!("{HELP}");
            return Ok(0);
        }
        if args.len() != 1 {
            return Err("Usage: nuuasify mcp (MCP JSON-RPC over stdin/stdout)".into());
        }
        return crate::mcp::run(socket_path()?);
    }
    let result = (|| {
        let request = parse(&args)?;
        if request["help"] == true {
            print!("{HELP}");
            return Ok(None);
        }
        let socket = socket_path()?;
        let app = std::env::current_exe().ok().and_then(|p| app_path(&p));
        let installed = app
            .as_ref()
            .is_some_and(|p| p.join("Contents/MacOS/nuuasify").is_file());
        let result = match request["command"].as_str().unwrap_or("") {
            "doctor" => {
                let mut c = connection(&socket);
                c["platform"] = json!(if cfg!(target_os = "macos") {
                    "darwin"
                } else {
                    std::env::consts::OS
                });
                c["appInstalled"] = json!(installed);
                c["standaloneRuntime"] = json!(true);
                c
            }
            "start" => {
                if connection(&socket)["appRunning"] == true {
                    json!({"appRunning":true,"started":false})
                } else {
                    let app = app
                        .filter(|_| installed)
                        .ok_or("Install the desktop app and its CLI first.")?;
                    let ok = std::process::Command::new("/usr/bin/open")
                        .args(["-g", "-a"])
                        .arg(app)
                        .args(["--args", "--background"])
                        .env_remove("NODE_OPTIONS")
                        .env_remove("ELECTRON_RUN_AS_NODE")
                        .env_remove("NUUASIFY_RUNTIME")
                        .env_remove("NUUASIFY_APP_PATH")
                        .status()
                        .map_err(|_| "Cannot launch nuuasify.")?
                        .success();
                    if !ok {
                        return Err("Cannot launch nuuasify.".to_owned());
                    }
                    let deadline = Instant::now() + Duration::from_secs(15);
                    loop {
                        if connection(&socket)["appRunning"] == true {
                            break json!({"appRunning":true,"started":true});
                        }
                        if Instant::now() > deadline {
                            return Err("App did not become ready. Open nuuasify to check macOS permissions and account setup.".to_owned());
                        }
                        std::thread::sleep(Duration::from_millis(150));
                    }
                }
            }
            _ => send(&request, &socket, Duration::from_secs(180))?,
        };
        Ok(Some(result))
    })();
    match result {
        Ok(Some(v)) => {
            println!("{}", json!({"ok":true,"result":v}));
            Ok(0)
        }
        Ok(None) => Ok(0),
        Err(e) => {
            println!("{}", json!({"ok":false,"error":e}));
            Ok(1)
        }
    }
}
fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}
pub fn install(app: &Path, test_bin: Option<PathBuf>) -> Result<Value, String> {
    let update_profile = test_bin.is_none();
    install_options(app, test_bin, update_profile)
}
pub fn install_options(
    app: &Path,
    test_bin: Option<PathBuf>,
    update_profile: bool,
) -> Result<Value, String> {
    let bin = match test_bin.clone() {
        Some(p) => p,
        None => home()?.join(".local/bin"),
    };
    if [app, &bin]
        .iter()
        .any(|p| p.to_string_lossy().contains(['\r', '\n', '\0']))
    {
        return Err("지원하지 않는 설치 경로예요.".into());
    }
    let exe = app.join("Contents/MacOS/nuuasify");
    if !exe.is_file()
        || fs::metadata(&exe)
            .map_err(|_| "앱 실행 파일을 확인하지 못했어요.")?
            .permissions()
            .mode()
            & 0o111
            == 0
    {
        return Err("설치한 nuuasify 앱에서 CLI를 설치할 수 있어요.".into());
    }
    fs::create_dir_all(&bin).map_err(|_| "CLI 폴더를 만들지 못했어요.")?;
    let destination = bin.join("nuuasify");
    let marker = "# nuuasify-managed-cli-v1";
    if let Ok(m) = fs::symlink_metadata(&destination) {
        let managed = if m.file_type().is_symlink() {
            let target =
                fs::read_link(&destination).map_err(|_| "기존 CLI를 확인하지 못했어요.")?;
            let resolved = if target.is_absolute() {
                target
            } else {
                bin.join(target)
            };
            [
                app.join("Contents/Resources/service/cli/nuuasify.mjs"),
                app.join("Contents/Resources/cli/nuuasify.mjs"),
            ]
            .contains(&resolved)
        } else {
            m.is_file()
                && fs::read_to_string(&destination)
                    .is_ok_and(|s| s.starts_with(&format!("#!/bin/sh\n{marker}\n")))
        };
        if !managed {
            return Err("다른 nuuasify 명령이 이미 있어요. 기존 명령을 덮어쓰지 않습니다.".into());
        }
    }
    let launcher = format!(
        "#!/bin/sh\n{marker}\nexec {} --cli \"$@\"\n",
        quote(&exe.to_string_lossy())
    );
    let temp = bin.join(format!(".nuuasify-{}.tmp", uuid::Uuid::new_v4()));
    let write = (|| {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o755)
            .open(&temp)
            .map_err(|_| "CLI를 설치하지 못했어요.")?;
        f.write_all(launcher.as_bytes())
            .map_err(|_| "CLI를 설치하지 못했어요.")?;
        fs::rename(&temp, &destination).map_err(|_| "CLI를 설치하지 못했어요.")
    })();
    let _ = fs::remove_file(temp);
    write?;
    let mut updated = false;
    if update_profile {
        let shell = std::env::var("SHELL").unwrap_or("/bin/zsh".into());
        let name = Path::new(&shell)
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("");
        if ["zsh", "bash"].contains(&name) {
            let profile = home()?.join(if name == "zsh" {
                ".zprofile"
            } else {
                ".bash_profile"
            });
            let existing = match fs::read_to_string(&profile) {
                Ok(v) => v,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
                Err(_) => return Err("셸 설정을 읽지 못했어요.".into()),
            };
            let line = format!("export PATH={}:\"$PATH\"", quote(&bin.to_string_lossy()));
            let on_path = std::env::var_os("PATH")
                .is_some_and(|v| std::env::split_paths(&v).any(|p| p == bin));
            if !existing.contains(&line) && !on_path {
                let mut f = OpenOptions::new()
                    .create(true)
                    .append(true)
                    .mode(0o600)
                    .open(profile)
                    .map_err(|_| "셸 경로를 설정하지 못했어요.")?;
                writeln!(f, "\n# nuuasify CLI\n{line}")
                    .map_err(|_| "셸 경로를 설정하지 못했어요.")?;
                updated = true;
            }
        }
    }
    Ok(json!({"path":destination,"appPath":app,"profileUpdated":updated,"requiresNode":false}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn orca_report_contract_is_explicit_and_bounded() {
        let parse_args =
            |args: &[&str]| parse(&args.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        let job = "12345678-1234-4234-8234-123456789abc";
        assert_eq!(
            parse_args(&["orca"]).unwrap(),
            json!({"command":"orca","params":{"action":"status"}})
        );
        assert_eq!(
            parse_args(&["orca", "--json", "discover"]).unwrap()["params"],
            json!({"action":"discover"})
        );
        assert_eq!(
            parse_args(&["orca", "retry", job]).unwrap()["params"],
            json!({"action":"retry","jobId":job})
        );
        for outcome in ["completed", "failed", "needs-input"] {
            assert_eq!(
                parse_args(&[
                    "orca",
                    "report",
                    job,
                    "--outcome",
                    outcome,
                    "--message",
                    "확인\n완료"
                ])
                .unwrap()["params"],
                json!({"action":"report","jobId":job,"outcome":outcome,"message":"확인\n완료"})
            );
        }
        assert_eq!(
            parse_args(&["orca", "report", job, "--outcome", "completed"]).unwrap()["params"]
                ["message"],
            ""
        );
        for args in [
            vec!["orca", "delete"],
            vec!["orca", "status", "extra"],
            vec!["orca", "discover", "--account", "a"],
            vec!["orca", "retry"],
            vec!["orca", "retry", "bad"],
            vec!["orca", "retry", job, "--message", "x"],
            vec!["orca", "report", job],
            vec!["orca", "report", job, "--outcome", "running"],
            vec![
                "orca",
                "report",
                job,
                "--outcome",
                "completed",
                "--outcome",
                "failed",
            ],
            vec!["orca", "report", job, "--outcome", "completed", "--message"],
            vec![
                "orca",
                "report",
                job,
                "--outcome",
                "completed",
                "--message",
                "bad\0text",
            ],
        ] {
            assert!(parse_args(&args).is_err(), "{args:?}");
        }
        assert!(parse_args(&[
            "orca",
            "report",
            job,
            "--outcome",
            "completed",
            "--message",
            &"한".repeat(667)
        ])
        .is_err());
    }
    #[test]
    fn parser_contract() {
        for args in [
            vec!["work", "--all", "--reviews"],
            vec!["context", "DEMO-1", "--account", "a"],
            vec!["read", "1"],
            vec!["list", "--limit", "0"],
            vec!["status", "--query", "x"],
        ] {
            assert!(parse(&args.into_iter().map(str::to_owned).collect::<Vec<_>>()).is_err());
        }
        let p =
            parse(&["context", "demo-1", "--full", "--account", "a"].map(str::to_owned)).unwrap();
        assert_eq!(p["params"]["key"], "DEMO-1");
    }
    #[test]
    fn activity_options_are_explicit_and_account_retry_requires_a_target() {
        let parse_args =
            |args: &[&str]| parse(&args.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert_eq!(
            parse_args(&["list", "--grouped", "--unread"]).unwrap()["params"],
            json!({"grouped":true,"unread":true})
        );
        for command in ["read", "unread"] {
            assert_eq!(
                parse_args(&[command, "one", "two", "--account", "a", "--group"]).unwrap()
                    ["params"],
                json!({"ids":["one","two"],"accountId":"a","group":true})
            );
        }
        assert_eq!(
            parse_args(&["open", "one", "--group"]).unwrap()["params"],
            json!({"id":"one","group":true})
        );
        assert_eq!(
            parse_args(&["retry", "--account", "a"]).unwrap(),
            json!({"command":"retry","params":{"accountId":"a"}})
        );
        for args in [
            vec!["retry"],
            vec!["retry", "a", "--account", "a"],
            vec!["retry", "--account"],
            vec!["retry", "--account", "a", "--account", "b"],
            vec!["retry", "--group"],
            vec!["list", "--group"],
            vec!["read", "one", "--account", "a", "--grouped"],
            vec!["open", "one", "--read"],
            vec!["status", "--grouped"],
        ] {
            assert!(parse_args(&args).is_err(), "{args:?}");
        }
    }
    #[test]
    fn launcher_handles_quotes_without_replacing_unmanaged_files() {
        let d = std::env::temp_dir().join(format!("nuuasify-cli-{}", uuid::Uuid::new_v4()));
        let app = d.join("it's app.app");
        let exe = app.join("Contents/MacOS/nuuasify");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, "#!/bin/sh\nprintf '%s\\n' \"$*\"\n").unwrap();
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
        let bin = d.join("bin");
        install(&app, Some(bin.clone())).unwrap();
        let out = std::process::Command::new(bin.join("nuuasify"))
            .args(["doctor"])
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8(out.stdout).unwrap().trim(),
            "--cli doctor"
        );
        // Upgrades must replace the old managed launcher that always opened the window.
        fs::write(
            bin.join("nuuasify"),
            "#!/bin/sh\n# nuuasify-managed-cli-v1\nexit 99\n",
        )
        .unwrap();
        install(&app, Some(bin.clone())).unwrap();
        let upgraded = std::process::Command::new(bin.join("nuuasify"))
            .args(["list", "--grouped"])
            .output()
            .unwrap();
        assert!(upgraded.status.success());
        assert_eq!(
            String::from_utf8(upgraded.stdout).unwrap().trim(),
            "--cli list --grouped"
        );
        fs::write(bin.join("nuuasify"), "unmanaged").unwrap();
        assert!(install(&app, Some(bin)).is_err());
        fs::remove_dir_all(d).unwrap();
    }
}
