use super::*;
use std::{
    io::Cursor,
    sync::{mpsc, Condvar},
    time::Instant,
};

#[derive(Clone, Default)]
struct Output(Arc<(Mutex<Vec<Value>>, Condvar)>);
impl Write for Output {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0
             .0
            .lock()
            .unwrap()
            .push(serde_json::from_slice(bytes).unwrap());
        self.0 .1.notify_all();
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
impl Output {
    fn values(&self, count: usize) -> Vec<Value> {
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut values = self.0 .0.lock().unwrap();
        while values.len() < count {
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(
                !remaining.is_zero(),
                "Timed out waiting for {count} responses: {values:?}"
            );
            values = self.0 .1.wait_timeout(values, remaining).unwrap().0;
        }
        values.clone()
    }
}
fn session(execute: Executor) -> (Session<Output>, Output) {
    let output = Output::default();
    (
        Session {
            lifecycle: Lifecycle::New,
            modern_errors: false,
            active: Arc::default(),
            writer: Arc::new(Mutex::new(output.clone())),
            execute,
        },
        output,
    )
}
fn rpc(id: i64, method: &str, params: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
}
fn initialize(session: &mut Session<Output>, version: &str) {
    session.receive(rpc(0,"initialize",json!({"protocolVersion":version,"capabilities":{},"clientInfo":{"name":"test","version":"1"}})));
    session.receive(json!({"jsonrpc":"2.0","method":"notifications/initialized"}));
}
fn modern(mut params: Value) -> Value {
    params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion":MODERN,"io.modelcontextprotocol/clientCapabilities":{}});
    params
}

#[test]
fn catalog_exposes_only_bounded_named_use_cases() {
    let tools = catalog::tools();
    assert_eq!(tools.len(), 7);
    for definition in &tools {
        assert_eq!(definition["inputSchema"]["additionalProperties"], false);
        assert_eq!(
            definition["annotations"]["readOnlyHint"],
            definition["name"] != "report_orca_result"
        );
    }
    for (name, args, expected) in [
        (
            "get_status",
            json!({}),
            json!({"command":"status","params":{}}),
        ),
        (
            "list_notifications",
            json!({"product":"jira","grouped":true,"unread":true,"limit":50,"query":"QA","accountId":"a"}),
            json!({"command":"list","params":{"product":"jira","grouped":true,"unread":true,"limit":50,"query":"QA","accountId":"a"}}),
        ),
        (
            "get_work",
            json!({"view":"reviews","refresh":true}),
            json!({"command":"work","params":{"reviews":true,"refresh":true}}),
        ),
        (
            "get_work",
            json!({"view":"mine"}),
            json!({"command":"work","params":{}}),
        ),
        (
            "get_ticket_context",
            json!({"key":"OBT-42","full":true,"accountId":"a","site":"jira.test"}),
            json!({"command":"context","params":{"key":"OBT-42","full":true,"accountId":"a","site":"jira.test"}}),
        ),
        (
            "get_brief",
            json!({"limit":1}),
            json!({"command":"brief","params":{"limit":1}}),
        ),
        (
            "get_orca_status",
            json!({}),
            json!({"command":"orca","params":{"action":"status"}}),
        ),
        (
            "report_orca_result",
            json!({"jobId":"12345678-1234-1234-1234-123456789012","outcome":"completed"}),
            json!({"command":"orca","params":{"action":"report","jobId":"12345678-1234-1234-1234-123456789012","outcome":"completed"}}),
        ),
    ] {
        assert_eq!(catalog::request(name, &args).unwrap(), expected);
    }
}
#[test]
fn catalog_rejects_invalid_types_bounds_and_mutation_passthrough() {
    for value in ["1.0", "1e0"] {
        let args: Value = serde_json::from_str(&format!("{{\"limit\":{value}}}")).unwrap();
        assert_eq!(
            catalog::request("list_notifications", &args).unwrap()["params"]["limit"],
            1
        );
    }
    for (name, args) in [
        ("get_status", json!({"command":"read"})),
        ("get_status", Value::Null),
        ("list_notifications", json!({"limit":0})),
        ("list_notifications", json!({"limit":201})),
        ("list_notifications", json!({"limit":1.5})),
        ("list_notifications", json!({"unread":"true"})),
        ("list_notifications", json!({"eventType":"  "})),
        ("list_notifications", json!({"eventType":"a".repeat(121)})),
        ("list_notifications", json!({"product":"other"})),
        ("list_notifications", json!({"query":"a".repeat(501)})),
        ("list_notifications", json!({"accountId":"한".repeat(100)})),
        ("list_notifications", json!({"accountId":""})),
        ("get_work", json!({"view":"all","read":true})),
        ("get_work", json!({"view":"recent"})),
        ("get_ticket_context", json!({})),
        ("get_ticket_context", json!({"key":"../secret"})),
        (
            "get_ticket_context",
            json!({"key":"OBT-1","site":"https://jira.test"}),
        ),
        ("get_ticket_context", json!({"key":"OBT-1","accountId":"a"})),
        ("get_brief", json!({"refresh":1})),
        ("get_orca_status", json!({"action":"retry"})),
        (
            "report_orca_result",
            json!({"jobId":"bad","outcome":"completed"}),
        ),
        (
            "report_orca_result",
            json!({"jobId":"12345678-1234-1234-1234-123456789012","outcome":"unknown"}),
        ),
        (
            "report_orca_result",
            json!({"jobId":"12345678-1234-1234-1234-123456789012","outcome":"completed","message":"한".repeat(700)}),
        ),
        (
            "report_orca_result",
            json!({"jobId":"12345678-1234-1234-1234-123456789012","outcome":"completed","message":"\0"}),
        ),
    ] {
        assert!(catalog::request(name, &args).is_err(), "{name}: {args}");
    }
    for name in [
        "read",
        "start",
        "retry",
        "settings",
        "orca_discover",
        "create_worktree",
    ] {
        assert!(catalog::request(name, &json!({})).is_err());
    }
}
#[test]
fn legacy_lifecycle_and_version_negotiation() {
    for version in &VERSIONS[1..] {
        let (mut session, output) = session(Arc::new(|_| Ok(json!({}))));
        session.receive(rpc(1, "tools/list", json!({})));
        assert_eq!(output.values(1)[0]["error"]["code"], -32600);
        initialize(&mut session, version);
        session.receive(rpc(2, "tools/list", json!({})));
        let values = output.values(3);
        assert_eq!(values[1]["result"]["protocolVersion"], *version);
        assert!(values[1]["result"].get("resultType").is_none());
        assert_eq!(values[2]["result"]["tools"].as_array().unwrap().len(), 7);
        assert!(values[2]["result"].get("ttlMs").is_none());
        assert!(values[2]["result"].get("cacheScope").is_none());
    }
    let (mut session, output) = session(Arc::new(|_| Ok(json!({}))));
    initialize(&mut session, "2099-01-01");
    assert_eq!(output.values(1)[0]["result"]["protocolVersion"], LEGACY);
    initialize(&mut session, LEGACY);
    assert_eq!(output.values(2)[1]["error"]["code"], -32600);
}
#[test]
fn modern_discovery_and_tools_are_stateless_and_versioned() {
    let (mut session, output) = session(Arc::new(|_| Ok(json!({"unread":3}))));
    session.receive(rpc(1, "server/discover", modern(json!({}))));
    session.receive(rpc(2, "tools/list", modern(json!({}))));
    session.receive(rpc(3, "tools/call", modern(json!({"name":"get_status"}))));
    let values = output.values(3);
    assert_eq!(
        values[0]["result"]["_meta"]["io.modelcontextprotocol/serverInfo"]["name"],
        "nuuasify"
    );
    assert_eq!(values[0]["result"]["supportedVersions"][0], MODERN);
    assert!(values
        .iter()
        .all(|value| value["result"]["resultType"] == "complete"));
    for value in &values[..2] {
        assert_eq!(value["result"]["ttlMs"], 300000);
        assert_eq!(value["result"]["cacheScope"], "private");
    }
    assert!(values[2]["result"].get("ttlMs").is_none());
    assert_eq!(values[2]["result"]["structuredContent"]["unread"], 3);
}
#[test]
fn modern_requires_metadata_and_rejects_unknown_versions() {
    let (mut session, output) = session(Arc::new(|_| panic!("must not execute")));
    session.receive(rpc(1, "server/discover", json!({})));
    session.receive(rpc(
        2,
        "tools/list",
        json!({"_meta":{"io.modelcontextprotocol/protocolVersion":MODERN}}),
    ));
    let mut params = modern(json!({}));
    params["_meta"]["io.modelcontextprotocol/protocolVersion"] = json!("2099-01-01");
    session.receive(rpc(3, "tools/list", params));
    let values = output.values(3);
    assert_eq!(values[0]["error"]["code"], -32602);
    assert_eq!(values[1]["error"]["code"], -32602);
    assert_eq!(values[2]["error"]["code"], -32022);
    assert_eq!(values[2]["error"]["data"]["requested"], "2099-01-01");
}

#[test]
fn unidentified_errors_use_the_observed_protocol_wire_format() {
    let discover = rpc(1, "server/discover", modern(json!({}))).to_string() + "\n";
    let malformed = "bad\n{\"jsonrpc\":\"2.0\",\"id\":null,\"method\":\"ping\"}\n";
    for prefix in ["".to_owned(), discover] {
        let output = Output::default();
        let modern = !prefix.is_empty();
        let input = prefix + malformed + &"x".repeat(MAX_INPUT + 1);
        assert_eq!(
            serve(
                Cursor::new(input),
                output.clone(),
                Arc::new(|_| unreachable!())
            )
            .unwrap(),
            1
        );
        let values = output.values(if modern { 4 } else { 3 });
        for reply in &values[usize::from(modern)..] {
            if modern {
                assert!(reply.get("id").is_none());
            } else {
                assert_eq!(reply.get("id"), Some(&Value::Null));
            }
        }
    }
}
#[test]
fn protocol_errors_differ_from_tool_validation_and_execution_errors() {
    let (mut session, output) = session(Arc::new(|_| {
        Err("nuuasify app is not running. Open the desktop app and retry.".into())
    }));
    initialize(&mut session, LEGACY);
    session.receive(rpc(1, "unknown", json!({})));
    session.receive(rpc(2, "tools/call", json!({"name":"read"})));
    session.receive(rpc(
        3,
        "tools/call",
        json!({"name":"get_status","arguments":false}),
    ));
    session.receive(rpc(
        4,
        "tools/call",
        json!({"name":"get_status","extra":true}),
    ));
    session.receive(rpc(
        5,
        "tools/call",
        json!({"name":"list_notifications","arguments":{"limit":201}}),
    ));
    session.receive(rpc(6, "tools/call", json!({"name":"get_status"})));
    let values = output.values(7);
    assert_eq!(values[1]["error"]["code"], -32601);
    for value in &values[2..5] {
        assert_eq!(value["error"]["code"], -32602);
    }
    assert_eq!(values[5]["result"]["isError"], true);
    assert_eq!(values[6]["result"]["isError"], true);
    assert!(values[6]["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Open the desktop app"));
}
#[test]
fn valid_notifications_are_silent_and_invalid_requests_are_rejected() {
    let (mut session, output) = session(Arc::new(|_| panic!("notifications never execute")));
    for method in ["unknown", "ping", "tools/call", "notifications/cancelled"] {
        session.receive(json!({"jsonrpc":"2.0","method":method,"params":{}}));
    }
    assert!(output.0 .0.lock().unwrap().is_empty());
    for value in [
        json!([]),
        json!({"jsonrpc":"1.0","id":1,"method":"ping"}),
        json!({"jsonrpc":"2.0","id":null,"method":"ping"}),
    ] {
        session.receive(value);
    }
    assert!(output
        .values(3)
        .iter()
        .all(|value| value["error"]["code"] == -32600));
}
#[test]
fn cancellation_and_inflight_limit_preserve_responsive_ping() {
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = Arc::new(Mutex::new(release_rx));
    let (mut session, output) = session(Arc::new(move |_| {
        release_rx.lock().unwrap().recv().unwrap();
        Ok(json!({}))
    }));
    initialize(&mut session, LEGACY);
    for id in 1..=4 {
        session.receive(rpc(id, "tools/call", json!({"name":"get_status"})));
    }
    session.receive(rpc(1, "tools/call", json!({"name":"get_status"})));
    session.receive(rpc(5, "tools/call", json!({"name":"get_status"})));
    session.receive(
        json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}),
    );
    session.receive(rpc(6, "ping", json!({})));
    let values = output.values(4);
    assert_eq!(values[1]["error"]["code"], -32600);
    assert_eq!(values[2]["result"]["isError"], true);
    assert_eq!(values[3]["id"], 6);
    for _ in 0..4 {
        release_tx.send(()).unwrap();
    }
    let values = output.values(7);
    assert!(!values
        .iter()
        .any(|value| value["id"] == 1 && value.get("result").is_some()));
}
#[test]
fn input_and_output_are_bounded_and_parse_errors_are_jsonrpc() {
    let output = Output::default();
    assert_eq!(
        serve(
            Cursor::new(b"bad\n"),
            output.clone(),
            Arc::new(|_| unreachable!())
        )
        .unwrap(),
        0
    );
    assert_eq!(output.values(1)[0]["error"]["code"], -32700);
    let output = Output::default();
    assert_eq!(
        serve(
            Cursor::new(vec![b'x'; MAX_INPUT + 1]),
            output.clone(),
            Arc::new(|_| unreachable!())
        )
        .unwrap(),
        1
    );
    assert_eq!(output.values(1)[0]["error"]["code"], -32600);
    let (mut session, output) = session(Arc::new(|_| Ok(json!({"large":"x".repeat(MAX_OUTPUT)}))));
    initialize(&mut session, LEGACY);
    session.receive(rpc(1, "tools/call", json!({"name":"get_status"})));
    let values = output.values(2);
    assert_eq!(values[1]["result"]["isError"], true);
    assert!(values[1].to_string().len() < 1000);
}
#[test]
fn eof_does_not_wait_for_a_slow_app() {
    let (tx, rx) = mpsc::channel();
    let rx = Arc::new(Mutex::new(rx));
    let request = rpc(1, "tools/call", modern(json!({"name":"get_status"}))).to_string() + "\n";
    let started = Instant::now();
    assert_eq!(
        serve(
            Cursor::new(request),
            Output::default(),
            Arc::new(move |_| {
                let _ = rx.lock().unwrap().recv();
                Ok(json!({}))
            })
        )
        .unwrap(),
        0
    );
    assert!(started.elapsed() < Duration::from_secs(1));
    tx.send(()).unwrap();
}
#[test]
fn offline_socket_is_an_actionable_tool_error() {
    let path = std::env::temp_dir().join(format!("nuuasify-mcp-{}.sock", uuid::Uuid::new_v4()));
    let (mut session, output) = session(Arc::new(move |request| {
        crate::cli::send(request, &path, Duration::from_secs(1))
    }));
    initialize(&mut session, LEGACY);
    session.receive(rpc(1, "tools/call", json!({"name":"get_status"})));
    let values = output.values(2);
    assert_eq!(values[1]["result"]["isError"], true);
    assert!(values[1]["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("not running"));
}

#[test]
fn mcp_help_does_not_open_stdio_or_require_an_app() {
    assert_eq!(
        crate::cli::run(vec!["mcp".into(), "--help".into()]).unwrap(),
        0
    );
    assert!(crate::cli::run(vec!["mcp".into(), "--unknown".into()]).is_err());
}
