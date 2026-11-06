mod catalog;

use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, BufRead, Read, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

const MODERN: &str = "2026-07-28";
const LEGACY: &str = "2025-11-25";
const VERSIONS: &[&str] = &[MODERN, LEGACY, "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_INPUT: usize = 128 * 1024;
const MAX_OUTPUT: usize = 4 * 1024 * 1024;
const MAX_ACTIVE: usize = 4;
type Executor = Arc<dyn Fn(&Value) -> Result<Value, String> + Send + Sync>;
type Active = Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>;

fn info() -> Value {
    json!({"name":"nuuasify","version":env!("CARGO_PKG_VERSION")})
}
fn error(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}
fn response(id: Value, mut result: Value, modern: bool) -> Value {
    if modern {
        result["resultType"] = json!("complete");
    }
    json!({"jsonrpc":"2.0","id":id,"result":result})
}
fn tool_result(result: Result<Value, String>) -> Value {
    match result {
        Ok(value) => {
            let mut result =
                json!({"content":[{"type":"text","text":value.to_string()}],"isError":false});
            if value.is_object() {
                result["structuredContent"] = value;
            }
            result
        }
        Err(message) => json!({"content":[{"type":"text","text":message}],"isError":true}),
    }
}
fn emit<W: Write>(writer: &Mutex<W>, message: Value) {
    let mut bytes = serde_json::to_vec(&message).unwrap();
    if bytes.len() > MAX_OUTPUT {
        let modern = message["result"]["resultType"] == "complete";
        bytes = serde_json::to_vec(&response(
            message["id"].clone(),
            tool_result(Err(
                "Response is too large. Retry with a smaller limit or narrower query.".into(),
            )),
            modern,
        ))
        .unwrap();
    }
    bytes.push(b'\n');
    if let Ok(mut writer) = writer.lock() {
        let _ = writer.write_all(&bytes).and_then(|_| writer.flush());
    }
}

#[derive(Default)]
enum Lifecycle {
    #[default]
    New,
    Initializing,
    Ready,
}
struct Session<W> {
    lifecycle: Lifecycle,
    modern_errors: bool,
    active: Active,
    writer: Arc<Mutex<W>>,
    execute: Executor,
}
impl<W: Write + Send + 'static> Session<W> {
    fn unidentified_error(&self, code: i32, message: &str) -> Value {
        let mut reply = error(Value::Null, code, message);
        // Modern MCP omits an unreadable ID. Before its first versioned request,
        // preserve the legacy JSON-RPC null-ID format for malformed input.
        if self.modern_errors {
            reply.as_object_mut().unwrap().remove("id");
        }
        reply
    }
    fn receive(&mut self, message: Value) {
        let id = message.get("id").cloned();
        if !message.is_object()
            || message["jsonrpc"] != "2.0"
            || !message["method"].is_string()
            || id
                .as_ref()
                .is_some_and(|id| !id.is_string() && !id.is_i64() && !id.is_u64())
        {
            emit(
                &self.writer,
                self.unidentified_error(-32600, "Invalid JSON-RPC request."),
            );
            return;
        }
        let method = message["method"].as_str().unwrap();
        let params = message.get("params").cloned().unwrap_or_else(|| json!({}));
        if id.is_none() {
            match method {
                "notifications/initialized"
                    if params.is_object() && matches!(self.lifecycle, Lifecycle::Initializing) =>
                {
                    self.lifecycle = Lifecycle::Ready
                }
                "notifications/cancelled" => {
                    if let Some(id) = params.get("requestId") {
                        if let Some(cancelled) = self.active.lock().unwrap().get(&id.to_string()) {
                            // Abandon this response; an already-sent app operation is not rolled back.
                            cancelled.store(true, Ordering::Release);
                        }
                    }
                }
                _ => {}
            }
            return;
        }
        let id = id.unwrap();
        if !params.is_object() {
            emit(
                &self.writer,
                error(id, -32602, "Request params must be an object."),
            );
            return;
        }
        let metadata = &params["_meta"];
        let modern = method == "server/discover"
            || metadata
                .get("io.modelcontextprotocol/protocolVersion")
                .is_some();
        if modern {
            let Some(version) = metadata["io.modelcontextprotocol/protocolVersion"].as_str() else {
                emit(
                    &self.writer,
                    error(
                        id,
                        -32602,
                        "Modern requests require protocolVersion metadata.",
                    ),
                );
                return;
            };
            if !metadata["io.modelcontextprotocol/clientCapabilities"].is_object() {
                emit(
                    &self.writer,
                    error(
                        id,
                        -32602,
                        "Modern requests require clientCapabilities metadata.",
                    ),
                );
                return;
            }
            if version != MODERN {
                let mut reply = error(id, -32022, "Unsupported protocol version.");
                reply["error"]["data"] = json!({"supported":[MODERN],"requested":version});
                emit(&self.writer, reply);
                return;
            }
            self.modern_errors = true;
        }
        let result = match method {
            "initialize" if !modern => {
                if !matches!(self.lifecycle, Lifecycle::New) {
                    emit(&self.writer, error(id, -32600, "Already initialized."));
                    return;
                }
                let Some(version) = params["protocolVersion"].as_str() else {
                    emit(
                        &self.writer,
                        error(id, -32602, "protocolVersion is required."),
                    );
                    return;
                };
                if !params["capabilities"].is_object()
                    || !params["clientInfo"].is_object()
                    || !params["clientInfo"]["name"].is_string()
                    || !params["clientInfo"]["version"].is_string()
                {
                    emit(
                        &self.writer,
                        error(
                            id,
                            -32602,
                            "Valid clientInfo and capabilities are required.",
                        ),
                    );
                    return;
                }
                self.lifecycle = Lifecycle::Initializing;
                json!({"protocolVersion":if VERSIONS[1..].contains(&version) {version} else {LEGACY},"capabilities":{"tools":{}},"serverInfo":info()})
            }
            "server/discover" => {
                json!({"supportedVersions":VERSIONS,"capabilities":{"tools":{}},"ttlMs":300000,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":info()}})
            }
            "ping" => json!({}),
            "tools/list" | "tools/call"
                if !modern && !matches!(self.lifecycle, Lifecycle::Ready) =>
            {
                emit(
                    &self.writer,
                    error(id, -32600, "Initialize the MCP session first."),
                );
                return;
            }
            "tools/list" => {
                if params.as_object().unwrap().keys().any(|key| key != "_meta") {
                    emit(
                        &self.writer,
                        error(
                            id,
                            -32602,
                            "This server has one complete tool page; no cursor is accepted.",
                        ),
                    );
                    return;
                }
                let mut result = json!({"tools":catalog::tools()});
                if modern {
                    result["ttlMs"] = json!(300000);
                    result["cacheScope"] = json!("private");
                }
                result
            }
            "tools/call" => {
                if params
                    .as_object()
                    .unwrap()
                    .keys()
                    .any(|key| !["name", "arguments", "_meta"].contains(&key.as_str()))
                    || !params["name"].is_string()
                    || params
                        .get("arguments")
                        .is_some_and(|args| !args.is_object())
                {
                    emit(
                        &self.writer,
                        error(id, -32602, "tools/call requires name and object arguments."),
                    );
                    return;
                }
                let name = params["name"].as_str().unwrap();
                if !catalog::tools().iter().any(|tool| tool["name"] == name) {
                    emit(&self.writer, error(id, -32602, "Unknown tool."));
                    return;
                }
                match catalog::request(name, params.get("arguments").unwrap_or(&json!({}))) {
                    Err(message) => tool_result(Err(message)),
                    Ok(request) => {
                        self.start(id, request, modern);
                        return;
                    }
                }
            }
            _ => {
                emit(&self.writer, error(id, -32601, "Method not found."));
                return;
            }
        };
        emit(&self.writer, response(id, result, modern));
    }
    fn start(&self, id: Value, request: Value, modern: bool) {
        let key = id.to_string();
        let cancelled = Arc::new(AtomicBool::new(false));
        {
            let mut active = self.active.lock().unwrap();
            if active.contains_key(&key) {
                emit(
                    &self.writer,
                    error(id, -32600, "Request ID is already in flight."),
                );
                return;
            }
            if active.len() >= MAX_ACTIVE {
                emit(
                    &self.writer,
                    response(
                        id,
                        tool_result(Err(
                            "Too many requests are running. Wait for a result before retrying."
                                .into(),
                        )),
                        modern,
                    ),
                );
                return;
            }
            active.insert(key.clone(), cancelled.clone());
        }
        let (active, writer, execute) = (
            self.active.clone(),
            self.writer.clone(),
            self.execute.clone(),
        );
        std::thread::spawn(move || {
            let result =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| execute(&request)))
                    .unwrap_or_else(|_| Err("The local app request failed.".into()));
            let mut active = active.lock().unwrap();
            if !cancelled.load(Ordering::Acquire) {
                emit(&writer, response(id, tool_result(result), modern));
            }
            active.remove(&key);
        });
    }
}

fn serve<R: BufRead, W: Write + Send + 'static>(
    mut input: R,
    output: W,
    execute: Executor,
) -> Result<i32, String> {
    let active: Active = Arc::default();
    let mut session = Session {
        lifecycle: Lifecycle::New,
        modern_errors: false,
        active: active.clone(),
        writer: Arc::new(Mutex::new(output)),
        execute,
    };
    let result = (|| loop {
        let mut line = Vec::new();
        let read = input
            .by_ref()
            .take((MAX_INPUT + 1) as u64)
            .read_until(b'\n', &mut line)
            .map_err(|_| "Cannot read MCP stdin.".to_owned())?;
        if read == 0 {
            return Ok(0);
        }
        if line.len() > MAX_INPUT {
            emit(
                &session.writer,
                session.unidentified_error(-32600, "MCP message exceeds 128 KiB."),
            );
            return Ok(1);
        }
        match serde_json::from_slice::<Value>(&line) {
            Ok(message) => session.receive(message),
            Err(_) => emit(
                &session.writer,
                session.unidentified_error(-32700, "Parse error."),
            ),
        }
    })();
    // Never wait for provider/socket timeouts after the client closes stdin.
    for cancelled in active.lock().unwrap().values() {
        cancelled.store(true, Ordering::Release);
    }
    result
}

pub(crate) fn run(socket: PathBuf) -> Result<i32, String> {
    serve(
        io::stdin().lock(),
        io::stdout(),
        Arc::new(move |request| crate::cli::send(request, &socket, Duration::from_secs(180))),
    )
}

#[cfg(test)]
mod tests;
