//! CLI and activity responses share the same work policies as the web renderer.
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;
pub fn list(v: &Value) -> Vec<Value> {
    v.as_array().cloned().unwrap_or_default()
}
pub fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}
fn parsed_date(value: &Value) -> Option<i64> {
    let value = value.as_str()?;
    chrono::DateTime::parse_from_rfc3339(value)
        .or_else(|_| chrono::DateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f%z"))
        .ok()
        .map(|date| date.timestamp_millis())
}
fn date(value: &Value) -> i64 {
    parsed_date(value).unwrap_or(0)
}
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        _ => true,
    }
}
fn display(value: &Value, key: &str) -> String {
    value
        .get(key)
        .map(|value| {
            value
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| value.to_string())
        })
        .unwrap_or("undefined".into())
}
fn copy_field(target: &mut Value, source: &Value, key: &str) {
    if let Some(value) = source.get(key) {
        target[key] = value.clone();
    } else {
        target.as_object_mut().unwrap().remove(key);
    }
}
fn yes(v: &Value, key: &str) -> bool {
    v[key] == true
}
fn contains(v: &Value, s: &str) -> bool {
    v.as_array().is_some_and(|a| a.iter().any(|v| v == s))
}
pub fn pick(v: &Value, keys: &[&str]) -> Value {
    let mut r = json!({});
    for k in keys {
        if let Some(x) = v.get(k) {
            r[*k] = x.clone();
        }
    }
    r
}
pub fn review(mr: &Value) -> Option<Value> {
    if ["merged", "closed"].contains(&text(mr, "state"))
        || !yes(mr, "reviewerAssigned")
        || yes(mr, "draft")
        || ["reviewed", "approved", "requested_changes"].contains(&text(mr, "reviewState"))
    {
        None
    } else {
        Some(
            json!({"kind":"review","label":if mr["reviewState"]=="unreviewed"{"리뷰 대기"}else{"리뷰 지정, 상태 미확인"}}),
        )
    }
}
fn relationship(mr: &Value, key: &str) -> &'static str {
    if key.is_empty() {
        "unlinked"
    } else if contains(
        mr.get("primaryKeys")
            .filter(|value| truthy(value))
            .unwrap_or(&mr["linkedKeys"]),
        key,
    ) {
        "work"
    } else if mr["source"] == "comment" {
        "comment-mention"
    } else if mr["source"] == "description" {
        "description-link"
    } else if contains(&mr["linkedKeys"], key) {
        "body-mention"
    } else {
        "reference"
    }
}
fn awaiting(issue: &Value) -> bool {
    static PATTERN: OnceLock<regex::Regex> = OnceLock::new();
    PATTERN
        .get_or_init(|| {
            regex::Regex::new(r"(?i)^ready[\s_-]+for[\s_-]+(?:merge|release)$").unwrap()
        })
        .is_match(text(issue, "status").trim())
}
fn deployed(issue: &Value) -> bool {
    static PATTERN: OnceLock<regex::Regex> = OnceLock::new();
    PATTERN
        .get_or_init(|| regex::Regex::new(r"(?i)^dev\s+배포$").unwrap())
        .is_match(text(issue, "deploymentStatus").trim())
}
pub fn assigned_implementation_pending(issue: &Value) -> bool {
    yes(issue, "assignedToMe")
        && !awaiting(issue)
        && !deployed(issue)
        && ["new", "indeterminate"].contains(&text(issue, "statusCategory"))
}
fn follow_up(issue: &Value, mrs: &[Value], url: &Value) -> Value {
    let active: Vec<_> = mrs
        .iter()
        .filter(|m| m["relationship"] == "work" && m["state"] != "closed")
        .collect();
    if assigned_implementation_pending(issue)
        && !active.is_empty()
        && active.iter().all(|m| m["state"] == "merged")
    {
        json!({"kind":"jira-status-check","label":"병합 후 배포 및 검증 확인","url":url})
    } else {
        Value::Null
    }
}
fn add_action(card: &mut Value, action: Option<Value>) {
    if let Some(a) = action {
        if !list(&card["actions"])
            .iter()
            .any(|v| v["kind"] == a["kind"])
        {
            card["actions"].as_array_mut().unwrap().push(a);
        }
    }
}
fn merge_mr(card: &mut Value, mut mr: Value) {
    let entries = card["mergeRequests"].as_array_mut().unwrap();
    let same = |v: &Value| {
        if mr["url"].as_str().is_some_and(|s| !s.is_empty()) {
            v["url"] == mr["url"]
        } else {
            v["accountId"] == mr["accountId"] && v["id"] == mr["id"]
        }
    };
    if let Some(old) = entries.iter_mut().find(|v| same(v)) {
        let source = old
            .get("source")
            .filter(|value| truthy(value))
            .cloned()
            .or_else(|| mr.get("source").filter(|value| truthy(value)).cloned())
            .unwrap_or(json!("ticket-key"));
        if let Some(m) = mr.as_object() {
            for (k, v) in m {
                old[k] = v.clone();
            }
        }
        old["source"] = source;
    } else {
        if !truthy(&mr["source"]) {
            mr["source"] = json!("ticket-key");
        }
        entries.push(mr);
    }
}
fn reference(url: &str) -> Option<Value> {
    let u = url::Url::parse(url).ok()?;
    static PATTERN: OnceLock<regex::Regex> = OnceLock::new();
    let re = PATTERN
        .get_or_init(|| regex::Regex::new(r"(?i)^/browse/([A-Z][A-Z0-9_]*-[0-9]+)/?$").unwrap());
    let key = re.captures(u.path())?.get(1)?.as_str().to_uppercase();
    if u.scheme() != "https" || !u.username().is_empty() || u.password().is_some() {
        return None;
    }
    let origin = u.origin().ascii_serialization();
    Some(
        json!({"id":format!("{origin}:{key}"),"key":key,"url":format!("{origin}/browse/{key}"),"origin":origin,"title":key,"issue":null,"notifications":[],"mergeRequests":[],"actions":[],"relationships":[],"updatedAt":""}),
    )
}
fn has_action(card: &Value, review_only: bool) -> bool {
    list(&card["actions"])
        .iter()
        .any(|a| (a["kind"] == "review") == review_only)
}
fn group(card: &Value) -> u8 {
    let i = &card["issue"];
    if awaiting(i) {
        5
    } else if i["statusCategory"] == "indeterminate" && deployed(i) {
        2
    } else if !card["followUp"].is_null() {
        0
    } else if i["statusCategory"] == "indeterminate" {
        1
    } else if i["statusCategory"] == "new" {
        3
    } else {
        4
    }
}
fn priority(card: &Value) -> u8 {
    match text(&card["issue"], "priority")
        .trim()
        .to_lowercase()
        .as_str()
    {
        "highest" | "blocker" | "critical" | "최고" | "긴급" => 0,
        "high" | "높음" | "major" => 1,
        "medium" | "보통" | "normal" => 2,
        "low" | "낮음" | "minor" => 3,
        "lowest" | "최저" | "trivial" => 4,
        _ => 5,
    }
}
pub fn build(work: &Value, notifications: &[Value], mode: &str, query: &str) -> Value {
    let mut cards: BTreeMap<String, Value> = BTreeMap::new();
    let mut order = Vec::new();
    for account in list(&work["accounts"]) {
        for issue in list(&account["issues"]) {
            if let Some(base) = reference(text(&issue, "url")) {
                let id = text(&base, "id").to_owned();
                if !cards.contains_key(&id) {
                    order.push(id.clone());
                }
                let card = cards.entry(id).or_insert(base);
                card["issue"] = issue.clone();
                copy_field(card, &issue, "title");
                copy_field(card, &issue, "updatedAt");
                for (role, key) in [
                    ("assignee", "assignedToMe"),
                    ("reporter", "reportedByMe"),
                    ("reference", "referencedByMe"),
                    ("watcher", "watching"),
                ] {
                    if yes(&issue, key) && !contains(&card["relationships"], role) {
                        card["relationships"]
                            .as_array_mut()
                            .unwrap()
                            .push(json!(role));
                    }
                }
                for mut mr in list(&issue["mergeRequestLinks"]) {
                    mr["id"] = mr["url"].clone();
                    mr["title"] = json!(format!(
                        "MR !{}",
                        mr["iid"]
                            .as_i64()
                            .map(|v| v.to_string())
                            .unwrap_or_else(|| text(&mr, "iid").to_owned())
                    ));
                    mr["state"] = json!("unknown");
                    mr["metadataKnown"] = json!(false);
                    merge_mr(card, mr);
                }
                if yes(&issue, "assignedToMe") && issue["statusCategory"] != "done" {
                    add_action(
                        card,
                        Some(json!({"kind":"assigned","label":"내 담당 업무"})),
                    );
                }
            }
        }
    }
    for n in notifications {
        if n["product"] != "jira" {
            continue;
        }
        if let Some(base) = reference(text(n, "url")) {
            let id = text(&base, "id").to_owned();
            if !cards.contains_key(&id) {
                order.push(id.clone());
            }
            let card = cards.entry(id).or_insert(base);
            card["notifications"]
                .as_array_mut()
                .unwrap()
                .push(n.clone());
            if !yes(n, "read")
                && format!("{} {}", text(n, "eventType"), text(n, "category"))
                    .to_lowercase()
                    .contains("mention")
            {
                add_action(card, Some(json!({"kind":"mention","label":"미읽은 멘션"})));
            }
            if card["issue"].is_null() {
                card["title"] = n
                    .get("subjectTitle")
                    .filter(|value| truthy(value))
                    .or_else(|| n.get("title").filter(|value| truthy(value)))
                    .unwrap_or(&card["key"])
                    .clone();
            }
            if date(&n["timestamp"]) > date(&card["updatedAt"]) {
                card["updatedAt"] = n["timestamp"].clone();
            }
        }
    }
    let single = cards
        .values()
        .map(|c| text(c, "origin"))
        .collect::<HashSet<_>>()
        .len()
        == 1;
    for account in list(&work["accounts"]) {
        for mr in list(&account["mergeRequests"]) {
            let ids: Vec<String> = cards
                .iter()
                .filter(|(_, c)| {
                    contains(&mr["linkedIssues"], text(c, "url"))
                        || list(&c["mergeRequests"])
                            .iter()
                            .any(|m| !text(m, "url").is_empty() && m["url"] == mr["url"])
                        || (single && contains(&mr["linkedKeys"], text(c, "key")))
                })
                .map(|(id, _)| id.clone())
                .collect();
            if ids.is_empty() {
                let id = format!(
                    "mr:{}:{}",
                    text(&mr, "accountId"),
                    mr["id"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| mr["id"].to_string())
                );
                let actions = review(&mr).into_iter().collect::<Vec<_>>();
                if !cards.contains_key(&id) {
                    order.push(id.clone());
                }
                let mut card = json!({"id":id,"key":"","issue":null,"notifications":[],"mergeRequests":[mr],"actions":actions,"relationships":[]});
                copy_field(&mut card, &mr, "title");
                copy_field(&mut card, &mr, "updatedAt");
                cards.insert(id, card);
            } else {
                for id in ids {
                    let c = cards.get_mut(&id).unwrap();
                    merge_mr(c, mr.clone());
                    add_action(c, review(&mr));
                    if date(&mr["updatedAt"]) > date(&c["updatedAt"]) {
                        c["updatedAt"] = mr["updatedAt"].clone();
                    }
                }
            }
        }
    }
    let mut all: Vec<Value> = order
        .into_iter()
        .filter_map(|id| cards.remove(&id))
        .map(|mut c| {
            let mut mrs = list(&c["mergeRequests"]);
            for m in &mut mrs {
                m["relationship"] = json!(relationship(m, text(&c, "key")));
            }
            mrs.sort_by_key(|m| m["relationship"] != "work");
            c["followUp"] = follow_up(&c["issue"], &mrs, &c["url"]);
            c["mergeRequests"] = json!(mrs);
            let mut ns = list(&c["notifications"]);
            c["unread"] = json!(ns.iter().filter(|n| !yes(n, "read")).count());
            ns.sort_by(|a, b| {
                parsed_date(&a["timestamp"])
                    .zip(parsed_date(&b["timestamp"]))
                    .map_or(std::cmp::Ordering::Equal, |(a, b)| b.cmp(&a))
            });
            c["notifications"] = json!(ns);
            c
        })
        .collect();
    all.sort_by(|a, b| {
        (!list(&a["actions"]).is_empty())
            .cmp(&(!list(&b["actions"]).is_empty()))
            .reverse()
            .then(date(&b["updatedAt"]).cmp(&date(&a["updatedAt"])))
    });
    let total = all.len();
    let mine = all.iter().filter(|c| has_action(c, false)).count();
    let reviews = all.iter().filter(|c| has_action(c, true)).count();
    let mut visible: Vec<_> = all
        .into_iter()
        .filter(|c| match mode {
            "mine" => has_action(c, false),
            "reviews" => has_action(c, true),
            _ => true,
        })
        .collect();
    if mode == "reviews" {
        for c in &mut visible {
            c["mergeRequests"] = json!(list(&c["mergeRequests"])
                .into_iter()
                .filter(|m| review(m).is_some())
                .collect::<Vec<_>>());
            c["actions"] = json!(list(&c["actions"])
                .into_iter()
                .filter(|a| a["kind"] == "review")
                .collect::<Vec<_>>());
        }
    }
    if mode == "mine" {
        visible.sort_by(|a, b| {
            group(a)
                .cmp(&group(b))
                .then(priority(a).cmp(&priority(b)))
                .then(
                    date(
                        a["issue"]
                            .get("updatedAt")
                            .filter(|value| truthy(value))
                            .unwrap_or(&a["updatedAt"]),
                    )
                    .cmp(&date(
                        b["issue"]
                            .get("updatedAt")
                            .filter(|value| truthy(value))
                            .unwrap_or(&b["updatedAt"]),
                    ))
                    .reverse(),
                )
                .then(text(a, "id").cmp(text(b, "id")))
        });
    }
    let q = query.trim().to_lowercase();
    visible.retain(|c| {
        if q.is_empty() {
            return true;
        }
        let mut terms = vec![
            text(c, "key").to_owned(),
            text(c, "title").to_owned(),
            text(&c["issue"]["parent"], "key").to_owned(),
            text(&c["issue"]["parent"], "title").to_owned(),
            text(&c["issue"], "assignee").to_owned(),
        ];
        for r in list(&c["relationships"]) {
            terms.push(
                match r.as_str().unwrap_or("") {
                    "assignee" => "담당자",
                    "reporter" => "보고자",
                    "reference" => "참조자",
                    "watcher" => "지켜보는 중",
                    _ => "",
                }
                .into(),
            );
        }
        for m in list(&c["mergeRequests"]) {
            terms.push(text(&m, "title").into());
            terms.push(text(&m, "project").into());
        }
        terms.join(" ").to_lowercase().contains(&q)
    });
    json!({"total":total,"mine":mine,"reviews":reviews,"cards":visible})
}
pub fn unread_mention(n: &Value) -> bool {
    static PATTERN: OnceLock<regex::Regex> = OnceLock::new();
    !yes(n, "read")
        && PATTERN
            .get_or_init(|| regex::Regex::new("(?i)mention|directly_addressed").unwrap())
            .is_match(&format!("{} {}", text(n, "eventType"), text(n, "category")))
}
pub fn attention(c: &Value) -> Vec<Value> {
    let mut r = vec![];
    if !c["followUp"].is_null() {
        r.push(json!({"kind":"jira-status-check","label":c["followUp"]["label"],"urls":[c["followUp"]["url"]]}));
    }
    let reviews: Vec<_> = list(&c["mergeRequests"])
        .into_iter()
        .filter(|m| review(m).is_some())
        .collect();
    if !reviews.is_empty() {
        r.push(json!({"kind":"review-request","label":if reviews.iter().all(|m|m["reviewState"]=="unknown"){"리뷰 지정, 상태 미확인"}else{"검토가 필요한 리뷰 요청"},"urls":reviews.iter().filter_map(|m|m.get("url")).filter(|v|truthy(v)).take(100).collect::<Vec<_>>()}));
    }
    let mine = yes(&c["issue"], "assignedToMe") && c["issue"]["statusCategory"] != "done";
    let failed: Vec<_> = list(&c["mergeRequests"])
        .into_iter()
        .filter(|m| {
            m["state"] == "opened"
                && m["pipelineStatus"] == "failed"
                && ((mine && (!truthy(&m["relationship"]) || m["relationship"] == "work"))
                    || yes(m, "authoredByMe")
                    || yes(m, "reviewerAssigned"))
        })
        .collect();
    if !failed.is_empty() {
        r.push(json!({"kind":"pipeline-failed","label":"열린 MR 파이프라인 실패","urls":failed.iter().filter_map(|m|m.get("pipelineUrl").filter(|v|truthy(v)).or_else(||m.get("url")).filter(|v|truthy(v))).take(100).collect::<Vec<_>>()}));
    }
    r
}
pub fn public_card(c: &Value, details: bool) -> Value {
    let mut r = pick(c, &["id", "key", "title", "url", "updatedAt", "unread"]);
    r["issue"] = if c["issue"].is_null() {
        Value::Null
    } else {
        let i = &c["issue"];
        let mut v = pick(
            i,
            &[
                "key",
                "title",
                "url",
                "status",
                "statusCategory",
                "deploymentStatus",
                "assignee",
                "assignedToMe",
                "reportedByMe",
                "referencedByMe",
                "watching",
                "referenceKnown",
                "priority",
                "updatedAt",
            ],
        );
        v["parent"] = if i["parent"].is_null() {
            Value::Null
        } else {
            pick(&i["parent"], &["key", "title", "url"])
        };
        v["children"] = if i["children"].is_null() {
            Value::Null
        } else {
            let mut ch = pick(&i["children"], &["truncated", "unavailable"]);
            ch["items"] = json!(list(&i["children"]["items"])
                .iter()
                .map(|a| pick(
                    a,
                    &[
                        "key",
                        "title",
                        "url",
                        "status",
                        "statusCategory",
                        "assignee"
                    ]
                ))
                .collect::<Vec<_>>());
            ch
        };
        v
    };
    r["relationships"] = c["relationships"].clone();
    r["followUp"] = if c["followUp"].is_null() {
        Value::Null
    } else {
        pick(&c["followUp"], &["kind", "label", "url"])
    };
    r["links"] = json!(list(&c["issue"]["links"])
        .iter()
        .map(|v| pick(v, &["kind", "url"]))
        .collect::<Vec<_>>());
    r["actions"] = json!(list(&c["actions"])
        .iter()
        .map(|v| pick(v, &["kind", "label"]))
        .collect::<Vec<_>>());
    r["mergeRequests"] = json!(list(&c["mergeRequests"])
        .iter()
        .take(100)
        .map(|m| pick(
            m,
            &[
                "id",
                "iid",
                "accountId",
                "project",
                "title",
                "url",
                "state",
                "source",
                "commentUrl",
                "metadataKnown",
                "relationship",
                "authoredByMe",
                "draft",
                "reviewerAssigned",
                "reviewState",
                "pipelineStatus",
                "pipelineUrl"
            ]
        ))
        .collect::<Vec<_>>());
    r["mergeRequestsTruncated"] = json!(list(&c["mergeRequests"]).len() > 100);
    r["notificationCount"] = json!(list(&c["notifications"]).len());
    if details {
        r["notifications"] = json!(list(&c["notifications"])
            .iter()
            .take(50)
            .map(|n| public_notification(n, true))
            .collect::<Vec<_>>());
        r["notificationsTruncated"] = json!(list(&c["notifications"]).len() > 50);
    }
    r["attention"] = json!(attention(c));
    r
}
pub fn public_notification(n: &Value, details: bool) -> Value {
    let mut keys = vec![
        "id",
        "accountId",
        "product",
        "eventType",
        "title",
        "description",
        "url",
        "timestamp",
        "read",
    ];
    if details {
        keys.push("actorName");
    }
    let mut result = pick(n, &keys);
    if let Some(activity) = crate::notification_groups::public_activity(n) {
        result["jiraActivity"] = activity;
    }
    result
}
pub fn metadata(work: &Value) -> Value {
    let fields = [
        "accountId",
        "provider",
        "name",
        "loading",
        "lastSyncAt",
        "error",
        "nextRetryAt",
        "truncated",
        "detailLimited",
        "commentsLimited",
        "commentsUnavailable",
        "linksUnavailable",
    ];
    let partial = work["online"] == false
        || list(&work["accounts"]).iter().any(|a| {
            !truthy(&a["lastSyncAt"])
                || truthy(&a["error"])
                || [
                    "truncated",
                    "detailLimited",
                    "commentsLimited",
                    "commentsUnavailable",
                    "linksUnavailable",
                ]
                .iter()
                .any(|k| yes(a, k))
        });
    json!({"readOnly":true,"online":work["online"]!=false,"sources":list(&work["accounts"]).iter().map(|a|pick(a,&fields)).collect::<Vec<_>>(),"partial":partial})
}
pub fn timeline(card: &Value, changes: &Value) -> Value {
    let mut events = Vec::new();
    for change in list(&changes["items"]) {
        let mut event = json!({"id":format!("status:{}:{}",display(card,"id"),display(&change,"id")),
            "kind":"status","product":"jira","label":"상태 변경",
            "title":format!("{} → {}",if truthy(&change["from"]) {display(&change,"from")} else {"상태 미지정".into()},if truthy(&change["to"]) {display(&change,"to")} else {"상태 미지정".into()}),
            "actorName":text(&change,"authorName")});
        copy_field(&mut event, &change, "timestamp");
        copy_field(&mut event, card, "url");
        events.push(event);
    }
    for mr in list(&card["mergeRequests"]) {
        if mr["metadataKnown"] == false || (truthy(&card["key"]) && mr["relationship"] != "work") {
            continue;
        }
        for (kind, label, timestamp, actor) in [
            ("mr-created", "MR 생성", "createdAt", "authorName"),
            ("mr-merged", "MR 병합", "mergedAt", "mergedByName"),
            ("mr-closed", "MR 닫힘", "closedAt", "closedByName"),
        ] {
            if !truthy(&mr[timestamp]) {
                continue;
            }
            let identity = if truthy(&mr["url"]) {
                display(&mr, "url")
            } else {
                format!("{}:{}", display(&mr, "accountId"), display(&mr, "id"))
            };
            let mut event = json!({"id":format!("{kind}:{identity}"),"kind":kind,"product":"gitlab","label":label,
                "title":format!("{} !{}, {}",if truthy(&mr["project"]) {display(&mr,"project")}else{"GitLab".into()},display(&mr,"iid"),display(&mr,"title")),
                "actorName":text(&mr,actor),"timestamp":mr[timestamp]});
            copy_field(&mut event, &mr, "relationship");
            copy_field(&mut event, &mr, "url");
            events.push(event);
        }
    }
    let has_timestamp =
        |event: &Value| truthy(&event["timestamp"]) && parsed_date(&event["timestamp"]).is_some();
    let undated = events.iter().filter(|event| !has_timestamp(event)).count();
    let mut seen = HashSet::new();
    events.retain(|event| has_timestamp(event) && seen.insert(text(event, "id").to_string()));
    events.sort_by(|a, b| {
        date(&b["timestamp"])
            .cmp(&date(&a["timestamp"]))
            .then(text(a, "id").cmp(text(b, "id")))
    });
    let total = events.len();
    events.truncate(200);
    json!({"items":events,"total":total,"truncated":total>200,"undated":undated})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn matches_javascript_workboard_public_card_metadata_and_timeline_oracle() {
        let fixture: Value =
            serde_json::from_str(include_str!("../tests/fixtures/workboard-policy.json")).unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let board = build(
                &case["work"],
                case["notifications"].as_array().unwrap(),
                text(case, "mode"),
                text(case, "query"),
            );
            assert_eq!(
                board,
                case["expected"],
                "{} mode={} query={}",
                text(case, "name"),
                text(case, "mode"),
                text(case, "query")
            );
            let cards: Vec<Value> = board["cards"]
                .as_array()
                .unwrap()
                .iter()
                .map(|card| public_card(card, true))
                .collect();
            assert_eq!(
                json!(cards),
                case["publicCards"],
                "public {}",
                text(case, "name")
            );
            assert_eq!(
                metadata(&case["work"]),
                case["metadata"],
                "metadata {}",
                text(case, "name")
            );
        }
        for case in fixture["timelines"].as_array().unwrap() {
            assert_eq!(timeline(&case["card"], &case["changes"]), case["expected"]);
        }
    }
    #[test]
    fn timeline_truncation_deduplicates_source_events_before_limiting() {
        let changes = json!({"items":(0..205).map(|id|json!({"id":id.to_string(),"timestamp":"2026-10-30T00:00:00Z"})).chain(std::iter::once(json!({"id":"0","timestamp":"2026-10-30T00:00:00Z"}))).collect::<Vec<_>>()});
        let result = timeline(&json!({"id":"fixture","mergeRequests":[]}), &changes);
        assert_eq!(result["total"], 205);
        assert_eq!(result["truncated"], true);
        assert_eq!(result["items"].as_array().unwrap().len(), 200);
    }
}
