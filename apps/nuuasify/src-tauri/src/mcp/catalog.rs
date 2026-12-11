use serde_json::{json, Map, Value};

fn text(max: usize) -> Value {
    json!({"type":"string","maxLength":max})
}
fn choice(values: &[&str]) -> Value {
    json!({"type":"string","enum":values})
}
fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({
        "name":name,"description":description,
        "inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false},
        "annotations":{"readOnlyHint":name!="report_orca_result","destructiveHint":false,
            "idempotentHint":true,"openWorldHint":(["get_work","get_ticket_context","get_brief"].contains(&name))}
    })
}
pub(super) fn tools() -> Vec<Value> {
    let limit = json!({"type":"integer","minimum":1,"maximum":200,"default":20});
    let boolean = json!({"type":"boolean"});
    let mut account = text(200);
    account["minLength"] = json!(1);
    account["description"] = json!("Connected account ID, at most 200 UTF-8 bytes.");
    vec![
        tool("get_status", "Read app connection, account sync, cached unread counts and stored macOS banner preferences. Figma file issues identify the list position. Does not check macOS permissions or return credentials.", json!({}), &[]),
        tool("list_notifications", "Read cached notifications regardless of macOS banner preferences. Filter Figma by eventType name_match, reply, comment or reaction. Grouped Jira activity preserves all member IDs; does not mark anything read.", json!({
            "product":choice(&["jira","confluence","gitlab","bitbucket","figma"]), "unread":boolean,"grouped":boolean,
            "eventType":{"type":"string","minLength":1,"maxLength":120,"pattern":"\\S","description":"Exact event type from the notification. Figma uses name_match, reply, comment or reaction."},
            "query":text(500),"accountId":account,"limit":limit
        }), &[]),
        tool("get_work", "Read collected work cards. Optional refresh respects existing cooldowns and server retry deadlines.", json!({
            "view":choice(&["mine","all","reviews","attention"]),"query":text(500),"limit":limit,"refresh":boolean
        }), &[]),
        tool("get_ticket_context", "Read a Jira ticket. full fetches bounded description/comments; accountId requires full=true. Refresh does not change notification read state.", json!({
            "key":{"type":"string","maxLength":66,"pattern":"^[A-Za-z][A-Za-z0-9_]{0,49}-[0-9]{1,15}$"},
            "site":{"type":"string","minLength":1,"maxLength":253,"pattern":"^[A-Za-z0-9.-]+$"},
            "accountId":account,"full":boolean,"refresh":boolean
        }), &["key"]),
        tool("get_brief", "Read work, reviews, mentions and attention groups. Optional refresh uses existing bounded app queries.", json!({"limit":limit,"refresh":boolean}), &[]),
        tool("get_orca_status", "Read automation settings, repository routes and tracked Orca jobs without launching worktrees or agents.", json!({}), &[]),
        tool("report_orca_result", "Report a result for an existing tracked Orca job. A macOS banner depends on the master and Orca result banner preferences. The app validates job identity/state and does not mark source notifications read or launch jobs.", json!({
            "jobId":{"type":"string","minLength":36,"maxLength":36,"pattern":"^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$"},
            "outcome":choice(&["completed","failed","needs-input"]),
            "message":{"type":"string","maxLength":2000,"description":"Result summary, at most 2000 UTF-8 bytes, without NUL."}
        }), &["jobId","outcome"]),
    ]
}

// Validate the small, closed schema vocabulary above before reaching the socket.
// Business-policy validation remains in control::handle and the Orca coordinator.
fn validate(schema: &Value, args: &Value) -> Result<Map<String, Value>, String> {
    let values = args
        .as_object()
        .ok_or("Tool arguments must be an object.")?;
    let properties = schema["properties"].as_object().unwrap();
    for required in schema["required"].as_array().unwrap() {
        if !values.contains_key(required.as_str().unwrap()) {
            return Err(format!("Missing required argument: {required}."));
        }
    }
    for (key, value) in values {
        let field = properties
            .get(key)
            .ok_or_else(|| format!("Unknown argument: {key}."))?;
        let valid = match field["type"].as_str().unwrap() {
            "boolean" => value.is_boolean(),
            "integer" => value.as_f64().is_some_and(|number| {
                number.fract() == 0.0
                    && number >= field["minimum"].as_f64().unwrap()
                    && number <= field["maximum"].as_f64().unwrap()
            }),
            "string" => value.as_str().is_some_and(|string| {
                let length = string.chars().count() as u64;
                !string.contains('\0')
                    && length >= field["minLength"].as_u64().unwrap_or(0)
                    && length <= field["maxLength"].as_u64().unwrap_or(u64::MAX)
                    && field
                        .get("enum")
                        .is_none_or(|options| options.as_array().unwrap().contains(value))
                    && field["pattern"]
                        .as_str()
                        .is_none_or(|pattern| regex::Regex::new(pattern).unwrap().is_match(string))
            }),
            _ => false,
        };
        if !valid {
            return Err(format!("Invalid or out-of-range argument: {key}."));
        }
    }
    for (key, maximum) in [("accountId", 200), ("message", 2000)] {
        if values
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|value| value.len() > maximum)
        {
            return Err(format!("{key} exceeds its UTF-8 byte limit ({maximum})."));
        }
    }
    Ok(values.clone())
}

pub(super) fn request(name: &str, args: &Value) -> Result<Value, String> {
    let definition = tools()
        .into_iter()
        .find(|tool| tool["name"] == name)
        .ok_or("Unknown tool.")?;
    let mut params = validate(&definition["inputSchema"], args)?;
    if let Some(limit) = params.get("limit") {
        // JSON Schema integer includes 1.0/1e0; the app socket uses integer JSON.
        params.insert("limit".into(), json!(limit.as_f64().unwrap() as u64));
    }
    let command = match name {
        "get_status" => "status",
        "list_notifications" => "list",
        "get_work" => {
            if let Some(view) = params.remove("view") {
                if view != "mine" {
                    params.insert(view.as_str().unwrap().into(), json!(true));
                }
            }
            "work"
        }
        "get_ticket_context" => {
            if params.contains_key("accountId") && params.get("full") != Some(&json!(true)) {
                return Err("accountId requires full=true.".into());
            }
            "context"
        }
        "get_brief" => "brief",
        "get_orca_status" | "report_orca_result" => {
            params.insert(
                "action".into(),
                json!(if name == "get_orca_status" {
                    "status"
                } else {
                    "report"
                }),
            );
            "orca"
        }
        _ => unreachable!(),
    };
    Ok(json!({"command":command,"params":params}))
}
