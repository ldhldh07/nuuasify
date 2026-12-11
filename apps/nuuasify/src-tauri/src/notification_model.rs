use chrono::DateTime;
use regex::Regex;
use serde_json::{json, Value};
use std::{collections::HashSet, sync::OnceLock};
use url::Url;

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("static notification pattern")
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
fn text(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::String(value) => value.clone(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => value.to_string(),
        Value::Array(values) => values
            .iter()
            .map(|value| {
                if value.is_null() {
                    String::new()
                } else {
                    text(value)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}
fn or<'a>(first: &'a Value, second: &'a Value) -> &'a Value {
    if truthy(first) {
        first
    } else {
        second
    }
}
fn string(value: &Value) -> String {
    if truthy(value) {
        text(value)
    } else {
        String::new()
    }
}
fn limit(value: &str, maximum: usize) -> String {
    let mut units = 0;
    value
        .chars()
        .take_while(|character| {
            units += character.len_utf16();
            units <= maximum
        })
        .collect()
}
pub(crate) fn plain_text(value: &Value) -> String {
    static TAGS: OnceLock<Regex> = OnceLock::new();
    TAGS.get_or_init(|| regex(r"<[^>]*>"))
        .replace_all(&string(value), "")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}
fn is_first_page_view(event_type: &str, message: &str) -> bool {
    static FIRST_VIEW_TYPE: OnceLock<Regex> = OnceLock::new();
    FIRST_VIEW_TYPE
        .get_or_init(|| {
            regex(r"(?i)(?:^|[-_:])(?:page[-_:]first[-_:]view(?:ed)?|first[-_:]page[-_:]view(?:ed)?)(?:$|[-_:])")
        })
        .is_match(event_type)
        || matches!(
            message.trim().trim_end_matches(['🎉', '.', ' ']).to_ascii_lowercase().as_str(),
            "페이지가 처음으로 조회되었습니다"
                | "page was viewed for the first time"
                | "your page was viewed for the first time"
        )
}

fn same_tenant_url(value: &str, hostname: &str) -> Option<Url> {
    let url = if value.starts_with("/wiki/") {
        Url::parse(&format!("https://{hostname}{value}")).ok()?
    } else {
        Url::parse(value).ok()?
    };
    if url.scheme() != "https"
        || url.host_str() != Some(hostname)
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    Some(url)
}

fn is_confluence_page_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit())
}

fn confluence_page_url(value: &Value, hostname: &str) -> Option<(Url, String)> {
    let mut url = same_tenant_url(value.as_str()?.trim(), hostname)?;
    let is_view_page = url.path() == "/wiki/pages/viewpage.action";
    let page_id = if is_view_page {
        let mut ids = url.query_pairs().filter(|(name, _)| name == "pageId");
        let id = ids.next()?.1.into_owned();
        if ids.next().is_some() {
            return None;
        }
        id
    } else {
        let mut parts = url.path_segments()?;
        match (parts.next(), parts.next(), parts.next(), parts.next()) {
            (Some("wiki"), Some("spaces"), Some(space), Some("pages")) if !space.is_empty() => {
                parts.next()?.to_owned()
            }
            _ => return None,
        }
    };
    if !is_confluence_page_id(&page_id) {
        return None;
    }
    url.set_query(None);
    url.set_fragment(None);
    if is_view_page {
        url.query_pairs_mut().append_pair("pageId", &page_id);
    }
    Some((url, page_id))
}

fn first_page_view_entity_url(model: &Value, hostname: &str, cloud_id: &str) -> Option<Url> {
    if cloud_id.is_empty() || model["cloudId"].as_str() != Some(cloud_id) {
        return None;
    }
    let (ari_cloud_id, resource) = model["objectId"]
        .as_str()?
        .strip_prefix("ari:cloud:confluence:")?
        .split_once(':')?;
    let (kind, page_id) = resource.split_once('/')?;
    if ari_cloud_id != cloud_id
        || !matches!(kind, "page" | "content")
        || !is_confluence_page_id(page_id)
    {
        return None;
    }
    let mut url = same_tenant_url("/wiki/pages/viewpage.action", hostname)?;
    url.query_pairs_mut().append_pair("pageId", page_id);
    Some(url)
}

fn first_page_view_url(item: &Value, hostname: &str, cloud_id: &str, subject: &str) -> Option<Url> {
    let content = &item["content"];
    if let Some(url) = confluence_page_url(&content["entity"]["url"], hostname)
        .map(|(url, _)| url)
        .or_else(|| first_page_view_entity_url(&item["entityModel"], hostname, cloud_id))
        .or_else(|| confluence_page_url(&content["url"], hostname).map(|(url, _)| url))
    {
        return Some(url);
    }
    // A breadcrumb usually points at the containing space or parent page.
    let matching_breadcrumb = content["path"]
        .as_array()
        .and_then(|path| path.last())
        .filter(|entry| !subject.is_empty() && plain_text(&entry["title"]) == subject);
    let mut candidates = content["actions"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(matching_breadcrumb)
        .filter_map(|entry| confluence_page_url(&entry["url"], hostname));
    let (url, page_id) = candidates.next()?;
    if candidates.any(|(_, other_page_id)| other_page_id != page_id) {
        return None;
    }
    Some(url)
}

fn confluence_search_url(hostname: &str, subject: &str) -> Option<Url> {
    if subject.trim().is_empty() {
        return None;
    }
    let mut url = same_tenant_url("/wiki/search", hostname)?;
    url.query_pairs_mut().append_pair("text", subject);
    Some(url)
}

pub(crate) fn normalize_atlassian(
    account_id: &str,
    item: &Value,
    hostname: &str,
    cloud_id: &str,
) -> Option<Value> {
    if !truthy(&item["notificationId"]) {
        return None;
    }
    let content = &item["content"];
    let mut title = plain_text(or(
        &content["message"],
        or(&content["entity"]["title"], &json!("새 알림")),
    ));
    let event_type = string(&content["type"]);
    let message = if truthy(&content["message"]) {
        &title
    } else {
        ""
    };
    let first_page_view = is_first_page_view(&event_type, message);
    let subject = plain_text(&content["entity"]["title"]);
    let url = if first_page_view {
        first_page_view_url(item, hostname, cloud_id, &subject)
            .map(String::from)
            .unwrap_or_default()
    } else {
        string(or(&content["entity"]["url"], &content["url"]))
    };
    let source = format!("{event_type} {url}").to_lowercase();
    let product = if first_page_view || source.contains("confluence") || source.contains("wiki") {
        "confluence"
    } else if source.contains("bitbucket") {
        "bitbucket"
    } else {
        "jira"
    };
    let actor_name = plain_text(&content["actor"]["displayName"]);
    if truthy(&content["message"]) && !actor_name.is_empty() && title.starts_with(&actor_name) {
        let suffix = &title[actor_name.len()..];
        let trimmed = suffix.trim_start_matches([' ', '\t']);
        if trimmed.starts_with('님') {
            title = format!("{actor_name}{trimmed}");
        }
    }
    let actor_ari = string(&content["actor"]["ari"]);
    let actor_id = actor_ari
        .strip_prefix("ari:cloud:identity::user/")
        .unwrap_or("");
    let description = [
        &content["actor"]["displayName"],
        &content["path"]["title"],
        &content["entity"]["title"],
    ]
    .into_iter()
    .filter(|value| truthy(value))
    .map(text)
    .collect::<Vec<_>>()
    .join(", ");
    let mut output = json!({"id":text(&item["notificationId"]),"accountId":account_id,"product":product,"actorName":actor_name,"actorId":actor_id,
        "eventType":event_type,"category":string(&item["category"]),"subjectTitle":subject,
        "title":title,"description":plain_text(&json!(description)),"url":url,"read":string(&item["readState"]).to_lowercase()=="read"});
    if let Some(timestamp) = item.get("timestamp") {
        output["timestamp"] = timestamp.clone();
    }
    if first_page_view && url.is_empty() {
        if let Some(search_url) = confluence_search_url(hostname, &subject) {
            output["searchUrl"] = json!(search_url.as_str());
        }
    }
    Some(output)
}
pub(crate) fn normalize_gitlab(account_id: &str, row: &Value) -> Value {
    let description = [
        &row["project"]["name_with_namespace"],
        &row["author"]["name"],
    ]
    .into_iter()
    .filter(|value| truthy(value))
    .map(text)
    .collect::<Vec<_>>()
    .join(", ");
    let mut output = json!({"id":row.get("id").map(text).unwrap_or("undefined".into()),"accountId":account_id,"product":"gitlab",
        "eventType":string(&row["action_name"]),"actorName":string(&row["author"]["name"]),"actorId":if row["author"]["id"].is_null() { String::new() } else { text(&row["author"]["id"]) },
        "title":plain_text(or(&row["target"]["title"],or(&row["body"],&json!("새 할 일")))),"description":plain_text(&json!(description)),
        "url":string(&row["target_url"]),"read":row["state"]=="done"});
    if let Some(timestamp) = row.get("created_at") {
        output["timestamp"] = timestamp.clone();
    }
    output
}

pub(crate) fn document_text(body: &Value, maximum: usize) -> Value {
    enum Node<'a> {
        Value(&'a Value),
        Break,
    }
    let mut stack = vec![Node::Value(body)];
    let mut output = String::new();
    let mut units = 0;
    let mut visited = 0;
    fn append(output: &mut String, units: &mut usize, value: &str, maximum: usize) {
        let value = limit(value, maximum.saturating_add(1).saturating_sub(*units));
        *units += value.encode_utf16().count();
        output.push_str(&value);
    }
    while !stack.is_empty() && units <= maximum && visited < 10000 {
        visited += 1;
        let value = match stack.pop().unwrap() {
            Node::Break => {
                append(&mut output, &mut units, "\n", maximum);
                continue;
            }
            Node::Value(value) => value,
        };
        if let Some(value) = value.as_str() {
            append(&mut output, &mut units, value, maximum);
            continue;
        }
        if !value.is_object() && !value.is_array() {
            continue;
        }
        if truthy(&value["text"]) {
            append(&mut output, &mut units, &string(&value["text"]), maximum);
        }
        let kind = value["type"].as_str().unwrap_or("");
        match kind {
            "hardBreak" => append(&mut output, &mut units, "\n", maximum),
            "mention" => append(
                &mut output,
                &mut units,
                &text(or(&value["attrs"]["text"], &json!("@사용자"))),
                maximum,
            ),
            "inlineCard" | "blockCard" => append(
                &mut output,
                &mut units,
                &string(&value["attrs"]["url"]),
                maximum,
            ),
            _ => {}
        }
        if let Some(marks) = value["marks"].as_array() {
            for mark in marks {
                if mark["type"] == "link" && truthy(&mark["attrs"]["href"]) {
                    append(
                        &mut output,
                        &mut units,
                        &format!(" ({})", text(&mark["attrs"]["href"])),
                        maximum,
                    );
                }
            }
        }
        if [
            "paragraph",
            "heading",
            "listItem",
            "codeBlock",
            "blockquote",
        ]
        .contains(&kind)
        {
            stack.push(Node::Break);
        }
        if let Some(children) = value["content"].as_array() {
            stack.extend(children.iter().rev().map(Node::Value));
        }
    }
    json!({"text":limit(&output,maximum).trim(),"truncated":units>maximum || !stack.is_empty()})
}

pub(crate) fn browse_url(item: &Value, hostname: &str) -> Option<(Url, String)> {
    let url = Url::parse(item["url"].as_str()?).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.host_str() != Some(hostname)
    {
        return None;
    }
    static ISSUE: OnceLock<Regex> = OnceLock::new();
    let issue = ISSUE
        .get_or_init(|| regex(r"^/browse/([A-Z][A-Z0-9_]*-[0-9]+)/?$"))
        .captures(url.path())?
        .get(1)?
        .as_str()
        .to_string();
    Some((url, issue))
}
pub(crate) fn timestamp(value: &Value) -> Option<i64> {
    let value = value.as_str()?;
    DateTime::parse_from_rfc3339(value)
        .or_else(|_| DateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f%z"))
        .ok()
        .map(|value| value.timestamp_millis())
}
pub(crate) fn update_issue_key(item: &Value, hostname: &str) -> Option<String> {
    static UPDATE: OnceLock<Regex> = OnceLock::new();
    static COMMENT: OnceLock<Regex> = OnceLock::new();
    let title = item["title"].as_str().unwrap_or("");
    if item["product"]!="jira" || string(&item["actorName"]).is_empty()
        || !UPDATE.get_or_init(||regex(r"(?i)(?:을|를) 업데이트했습니다$|updated (?:a |the )?(?:issue|work item|story|task|bug|epic)$")).is_match(title)
        || COMMENT.get_or_init(||regex(r"(?i)(?:댓글|코멘트)(?:을|를) 업데이트했습니다$|updated (?:a |the )?comment$")).is_match(title)
        || timestamp(&item["timestamp"]).is_none() {return None;}
    browse_url(item, hostname).map(|(_, issue)| issue)
}
pub(crate) fn comment_reference(item: &Value, hostname: &str) -> Option<(String, String)> {
    if item["product"] != "jira" {
        return None;
    }
    let (url, issue) = browse_url(item, hostname)?;
    static COMMENT: OnceLock<Regex> = OnceLock::new();
    static ID: OnceLock<Regex> = OnceLock::new();
    let query = url
        .query_pairs()
        .find(|(key, _)| key == "focusedCommentId")
        .map(|(_, value)| value.into_owned())
        .filter(|value| !value.is_empty());
    let comment = query.or_else(|| {
        COMMENT
            .get_or_init(|| regex(r"^comment-([0-9]+)$"))
            .captures(url.fragment()?)
            .map(|capture| capture[1].to_string())
    })?;
    ID.get_or_init(|| regex(r"^[0-9]{1,20}$"))
        .is_match(&comment)
        .then_some((issue, comment))
}
fn field_key(change: &Value) -> String {
    string(or(
        &change["fieldId"],
        &json!(string(&change["field"]).to_lowercase()),
    ))
}
fn body_change(change: &Value) -> bool {
    ["description", "summary"].contains(&field_key(change).as_str())
}
fn field_label(change: &Value) -> String {
    match field_key(change).as_str() {
        "status" => "상태".into(),
        "assignee" => "담당자".into(),
        "reporter" => "보고자".into(),
        "summary" => "제목".into(),
        "description" => "설명".into(),
        "attachment" => "첨부파일".into(),
        "priority" => "우선순위".into(),
        "resolution" => "해결 상태".into(),
        "labels" => "레이블".into(),
        _ => limit(&plain_text(&change["field"]), 80),
    }
}
pub(crate) fn normalize_histories(histories: &[Value]) -> Vec<Value> {
    histories.iter().take(100)
        .filter(|history| history.is_object() || history.is_array())
        .map(|history| {
            let source_items = history["items"].as_array();
            let items: Vec<Value> = source_items.into_iter().flatten().take(20)
                .filter(|change| change["field"].is_string())
                .map(|change| {
                    let mut value = json!({"field":limit(&plain_text(&change["field"]),80)});
                    if let Some(id) = change.get("fieldId") { value["fieldId"] = id.clone(); }
                    if !body_change(change) {
                        value["fromString"] = json!(limit(&plain_text(&change["fromString"]),120));
                        value["toString"] = json!(limit(&plain_text(&change["toString"]),120));
                    }
                    if field_key(change) == "attachment" {
                        for key in ["from", "to"] {
                            if let Some(id) = change.get(key) { value[key] = id.clone(); }
                        }
                    }
                    value
                }).collect();
            // Display truncation must never turn a deletion/replacement into addition evidence.
            let incomplete = history["itemsIncomplete"] == true || source_items.is_some_and(|source| {
                source.len() != items.len() || source.iter().zip(&items)
                    .any(|(original, normalized)| attachment_addition(original) != attachment_addition(normalized))
            });
            let mut value = json!({"author":{"displayName":plain_text(&history["author"]["displayName"])},"items":items});
            for key in ["id", "created"] {
                if let Some(data) = history.get(key) { value[key] = data.clone(); }
            }
            if let Some(id) = history["author"].get("accountId") { value["author"]["accountId"] = id.clone(); }
            if incomplete { value["itemsIncomplete"] = json!(true); }
            value
        }).collect()
}

fn attachment_addition(change: &Value) -> bool {
    field_key(change) == "attachment"
        && string(&change["from"]).trim().is_empty()
        && string(&change["fromString"]).trim().is_empty()
        && (!string(&change["to"]).trim().is_empty()
            || !string(&change["toString"]).trim().is_empty())
}

pub(crate) fn describe_update(item: &Value, histories: &[Value]) -> Value {
    let mut output = item.clone();
    if let Some(object) = output.as_object_mut() {
        object.remove("jiraAttachmentChange");
        object.remove("jiraChanges");
    }
    let event = timestamp(&item["timestamp"]);
    let matches: Vec<&Value> = histories
        .iter()
        .filter(|history| {
            let delay = event
                .zip(timestamp(&history["created"]))
                .map(|(event, created)| event - created);
            delay.is_some_and(|delay| (0..=1000).contains(&delay))
                && plain_text(&history["author"]["displayName"]) == string(&item["actorName"])
        })
        .collect();
    if matches.len() != 1 {
        return output;
    }
    let Some(items) = matches[0]["items"].as_array() else {
        return output;
    };
    let changes: Vec<&Value> = items
        .iter()
        .filter(|change| {
            change["field"]
                .as_str()
                .is_some_and(|field| !field.is_empty())
        })
        .take(20)
        .collect();
    if changes.is_empty() {
        return output;
    }
    let mut seen = HashSet::new();
    let fields: Vec<String> = changes
        .iter()
        .map(|change| field_label(change))
        .filter(|field| seen.insert(field.clone()))
        .collect();
    let summary = changes
        .iter()
        .take(3)
        .map(|change| {
            let label = field_label(change);
            if body_change(change) {
                return format!("{label} 수정");
            }
            let before = limit(&plain_text(&change["fromString"]), 120);
            let after = limit(&plain_text(&change["toString"]), 120);
            format!(
                "{label}: {} → {}",
                if before.is_empty() { "없음" } else { &before },
                if after.is_empty() { "없음" } else { &after }
            )
        })
        .collect::<Vec<_>>()
        .join(" / ");
    let extra = |count: usize| {
        if count > 3 {
            format!(" 외 {}개", count - 3)
        } else {
            String::new()
        }
    };
    let same_actor = matches[0]["author"]["accountId"]
        .as_str()
        .zip(item["actorId"].as_str())
        .is_some_and(|(history_actor, notification_actor)| {
            !history_actor.trim().is_empty() && history_actor == notification_actor
        });
    if same_actor && matches[0]["itemsIncomplete"] != true && items.len() == changes.len() {
        output["jiraChanges"] = json!(changes.iter().map(|change| {
            let (before, after) = if body_change(change) {
                (String::new(), String::new())
            } else {
                (
                    limit(&plain_text(&change["fromString"]), 120),
                    limit(&plain_text(&change["toString"]), 120),
                )
            };
            json!({"fieldId":field_key(change),"field":field_label(change),"from":before,"to":after})
        }).collect::<Vec<_>>());
        if changes.iter().all(|change| attachment_addition(change)) {
            output["jiraAttachmentChange"] = json!({"addedCount":changes.len()});
        }
    }
    output["title"] = json!(format!(
        "{}님이 {}{} 항목을 변경했습니다",
        string(&item["actorName"]),
        fields
            .iter()
            .take(3)
            .cloned()
            .collect::<Vec<_>>()
            .join(", "),
        extra(fields.len())
    ));
    output["description"] = json!(format!(
        "{}{}{}",
        summary,
        extra(changes.len()),
        if truthy(&item["subjectTitle"]) {
            format!(" / {}", text(&item["subjectTitle"]))
        } else {
            String::new()
        }
    ));
    output
}
pub(crate) fn valid_issue_key(key: &str) -> bool {
    static KEY: OnceLock<Regex> = OnceLock::new();
    KEY.get_or_init(|| regex(r"^[A-Z][A-Z0-9_]{0,49}-[0-9]{1,15}$"))
        .is_match(key)
}
pub(crate) fn child_summary(row: &Value, hostname: &str) -> Value {
    json!({"key":row["key"],"title":limit(&text(or(&row["fields"]["summary"],&row["key"])),1000),"url":format!("https://{hostname}/browse/{}",string(&row["key"])),
        "status":text(or(&row["fields"]["status"]["name"],&json!("상태 미확인"))),"statusCategory":or(&row["fields"]["status"]["statusCategory"]["key"],&json!("unknown")),
        "assignee":or(&row["fields"]["assignee"]["displayName"],&json!("담당자 없음"))})
}

#[cfg(test)]
mod tests {
    use super::*;
    fn attachment_event() -> Value {
        json!({"actorName":"Writer","actorId":"writer-id","timestamp":"2026-11-03T00:00:01Z","title":"Writer updated an issue"})
    }
    fn attachment_history(changes: Vec<Value>) -> Value {
        json!({"id":"history-1","created":"2026-11-03T00:00:00Z","author":{"displayName":"Writer","accountId":"writer-id"},"items":changes})
    }
    #[test]
    fn structured_changes_preserve_qa_status_and_attachment_values_without_claiming_additions() {
        let histories = normalize_histories(&[attachment_history(vec![
            json!({"field":"<b>QA 상태</b>","fieldId":"customfield_123","fromString":"확인 중","toString":"검증 완료"}),
            json!({"field":"Status","fieldId":"status","fromString":"To do","toString":"Done"}),
            json!({"field":"Attachment","fieldId":"attachment","from":"100","to":"101","fromString":"old.png","toString":"new.png"}),
        ])]);
        let result = describe_update(&attachment_event(), &histories);
        assert_eq!(
            result["jiraChanges"],
            json!([
                {"fieldId":"customfield_123","field":"QA 상태","from":"확인 중","to":"검증 완료"},
                {"fieldId":"status","field":"상태","from":"To do","to":"Done"},
                {"fieldId":"attachment","field":"첨부파일","from":"old.png","to":"new.png"},
            ])
        );
        assert!(result.get("jiraAttachmentChange").is_none());
    }
    #[test]
    fn structured_changes_require_complete_unique_same_actor_history_and_clear_stale_values() {
        let mut item = attachment_event();
        item["jiraChanges"] = json!([{"field":"stale"}]);
        let history = attachment_history(vec![
            json!({"field":"status","fromString":"To do","toString":"Done"}),
        ]);
        let normalized = normalize_histories(std::slice::from_ref(&history));
        assert!(describe_update(&item, &[]).get("jiraChanges").is_none());
        assert!(
            describe_update(&item, &[normalized[0].clone(), normalized[0].clone()])
                .get("jiraChanges")
                .is_none()
        );
        for id in [
            Value::Null,
            json!(""),
            json!(" "),
            json!("another-writer"),
            json!(123),
        ] {
            let mut wrong = normalized[0].clone();
            wrong["author"]["accountId"] = id;
            assert!(describe_update(&item, &[wrong])
                .get("jiraChanges")
                .is_none());
        }
        for changes in [
            vec![json!({"field":"status"}), json!({"field":null})],
            vec![json!({"field":"status"}); 21],
        ] {
            let normalized = normalize_histories(&[attachment_history(changes)]);
            assert!(describe_update(&item, &normalized)
                .get("jiraChanges")
                .is_none());
        }
        let mut incomplete = history;
        incomplete["itemsIncomplete"] = json!(true);
        assert!(describe_update(&item, &normalize_histories(&[incomplete]))
            .get("jiraChanges")
            .is_none());
    }
    #[test]
    fn structured_change_values_are_bounded_and_body_changes_never_expose_content() {
        let histories = normalize_histories(&[attachment_history(vec![
            json!({"field":"Description","fieldId":"description","fromString":"private original body","toString":"private replacement body"}),
            json!({"field":"Summary","fieldId":"summary","fromString":"private original title","toString":"private replacement title"}),
            json!({"field":"Status","fieldId":"status","fromString":"<b>QA</b>","toString":"x".repeat(200)}),
            json!({"field":"Attachment","fieldId":"attachment","from":"100","to":null,"fromString":"removed.png","toString":null}),
        ])]);
        let result = describe_update(&attachment_event(), &histories);
        let changes = result["jiraChanges"].as_array().unwrap();
        assert_eq!(
            changes[0],
            json!({"fieldId":"description","field":"설명","from":"","to":""})
        );
        assert_eq!(
            changes[1],
            json!({"fieldId":"summary","field":"제목","from":"","to":""})
        );
        assert_eq!(changes[2]["from"], "QA");
        assert_eq!(changes[2]["to"].as_str().unwrap().chars().count(), 120);
        assert_eq!(changes[3]["from"], "removed.png");
        assert_eq!(changes[3]["to"], "");
        assert!(result.get("jiraAttachmentChange").is_none());
        assert!(!result.to_string().contains("private"));
    }
    #[test]
    fn attachment_evidence_requires_unique_complete_additions_by_the_same_actor() {
        let addition = json!({"field":"Attachment","fieldId":"attachment","from":null,"to":"100","fromString":null,"toString":"sample.png"});
        let history = attachment_history(vec![addition.clone(), addition.clone()]);
        let normalized = normalize_histories(&[history]);
        assert_eq!(normalized[0]["author"]["accountId"], "writer-id");
        assert_eq!(normalized[0]["id"], "history-1");
        assert_eq!(normalized[0]["items"][0]["to"], "100");
        let item = attachment_event();
        let enriched = describe_update(&item, &normalized);
        assert_eq!(enriched["jiraAttachmentChange"], json!({"addedCount":2}));
        assert_eq!(enriched["title"], "Writer님이 첨부파일 항목을 변경했습니다");
        assert!(
            describe_update(&item, &[normalized[0].clone(), normalized[0].clone()])
                .get("jiraAttachmentChange")
                .is_none()
        );
        let invalid = [
            vec![
                json!({"field":"attachment","from":"100","to":"101","toString":"replacement.png"}),
            ],
            vec![json!({"field":"attachment","fromString":"deleted.png"})],
            vec![
                addition.clone(),
                json!({"field":"status","toString":"Done"}),
            ],
            vec![addition.clone(), json!({"field":null})],
            vec![addition.clone(); 21],
            vec![
                json!({"field":"attachment","fromString":format!("{}deleted.png", " ".repeat(120)),"toString":"new.png"}),
            ],
        ];
        for changes in invalid {
            let normalized = normalize_histories(&[attachment_history(changes)]);
            assert!(
                describe_update(&item, &normalized)
                    .get("jiraAttachmentChange")
                    .is_none(),
                "{normalized:?}"
            );
        }
        let mut wrong_actor = normalized[0].clone();
        wrong_actor["author"]["accountId"] = json!("another-writer");
        let mismatch = describe_update(&item, &[wrong_actor]);
        assert!(mismatch.get("jiraAttachmentChange").is_none());
        assert_eq!(mismatch["title"], enriched["title"]);
        assert_eq!(mismatch["description"], enriched["description"]);
    }
    #[test]
    fn attachment_metadata_needs_both_actor_ids_but_display_enrichment_keeps_its_fallback() {
        let item = attachment_event();
        let histories = normalize_histories(&[attachment_history(vec![
            json!({"field":"attachment","toString":"file.png"}),
        ])]);
        let mut display = describe_update(&item, &histories);
        display
            .as_object_mut()
            .unwrap()
            .remove("jiraAttachmentChange");
        display.as_object_mut().unwrap().remove("jiraChanges");
        for actor_id in [Value::Null, json!(""), json!(" "), json!(123)] {
            let mut missing_history_actor = histories[0].clone();
            missing_history_actor["author"]["accountId"] = actor_id.clone();
            assert_eq!(describe_update(&item, &[missing_history_actor]), display);
            let mut missing_event_actor = item.clone();
            missing_event_actor["actorId"] = actor_id.clone();
            let mut expected = display.clone();
            expected["actorId"] = actor_id;
            assert_eq!(describe_update(&missing_event_actor, &histories), expected);
        }
    }
    #[test]
    fn recomputes_stale_attachment_metadata_and_preserves_incomplete_history_evidence() {
        let mut item = attachment_event();
        item["jiraAttachmentChange"] = json!({"addedCount":9});
        assert!(describe_update(&item, &[])
            .get("jiraAttachmentChange")
            .is_none());
        let mut history =
            attachment_history(vec![json!({"field":"attachment","toString":"file.png"})]);
        history["itemsIncomplete"] = json!(true);
        let normalized = normalize_histories(&[history]);
        assert!(describe_update(&item, &normalized)
            .get("jiraAttachmentChange")
            .is_none());
    }
    #[test]
    fn matches_javascript_normalization_adf_and_changelog_oracle() {
        let fixture: Value =
            serde_json::from_str(include_str!("../tests/fixtures/notification-policy.json"))
                .unwrap();
        for case in fixture["atlassian"].as_array().unwrap() {
            assert_eq!(
                normalize_atlassian("fixture", &case["input"], "team.example", "cloud")
                    .unwrap_or(Value::Null),
                case["expected"]
            );
        }
        for case in fixture["gitlab"].as_array().unwrap() {
            assert_eq!(
                normalize_gitlab("fixture", &case["input"]),
                case["expected"]
            );
        }
        for case in fixture["documents"].as_array().unwrap() {
            assert_eq!(
                document_text(&case["body"], case["maximum"].as_u64().unwrap() as usize),
                case["expected"]
            );
        }
        for case in fixture["histories"].as_array().unwrap() {
            assert_eq!(
                json!(normalize_histories(case["input"].as_array().unwrap())),
                case["expected"]
            );
        }
        for case in fixture["updates"].as_array().unwrap() {
            assert_eq!(
                describe_update(&case["item"], case["histories"].as_array().unwrap()),
                case["expected"]
            );
        }
    }
    #[test]
    fn normalizes_transport_without_modifying_subject_or_leaking_extra_fields() {
        let row = json!({"notificationId":"1","readState":"READ","timestamp":"2026-10-30T00:00:00Z","token":"secret","content":{"type":"jira-issue-comment","actor":{"displayName":"Writer","ari":"ari:cloud:identity::user/u"},"message":"<b>Writer</b>  님이 댓글을 추가했습니다","entity":{"title":"Writer 님의 &amp; Ticket","url":"https://team.example/browse/DEMO-1"}}});
        let result = normalize_atlassian("a", &row, "team.example", "cloud").unwrap();
        assert_eq!(result["title"], "Writer님이 댓글을 추가했습니다");
        assert_eq!(result["subjectTitle"], "Writer 님의 & Ticket");
        assert_eq!(result["actorId"], "u");
        assert_eq!(result["read"], true);
        assert!(result.get("token").is_none());
        assert!(result.get("searchUrl").is_none());
        assert!(normalize_atlassian("a", &json!({}), "team.example", "cloud").is_none());
    }

    #[test]
    fn first_page_view_ignores_an_unrelated_breadcrumb_and_uses_the_page_action() {
        let item = json!({
            "notificationId":"first-view",
            "content":{
                "message":"페이지가 처음으로 조회되었습니다 🎉",
                "entity":{"title":"합성 페이지","url":null},
                "path":[{"title":"상위 페이지","url":"/wiki/spaces/DEMO/pages/11/Parent"}],
                "actions":[{"url":"/wiki/spaces/DEMO/pages/22/Page#section"}]
            }
        });
        let result = normalize_atlassian("account", &item, "team.atlassian.net", "cloud").unwrap();
        assert_eq!(result["product"], "confluence");
        assert_eq!(
            result["url"],
            "https://team.atlassian.net/wiki/spaces/DEMO/pages/22/Page"
        );
        assert!(result.get("searchUrl").is_none());
    }

    #[test]
    fn first_page_view_can_use_a_confirming_breadcrumb_or_a_standalone_page_id_link() {
        let item = |content| json!({"notificationId":"first-view","content":content});
        let urls = [
            item(json!({
                "type":"confluence:page-first-viewed",
                "entity":{"title":"합성 페이지"},
                "path":[{"title":"합성 페이지","url":"/wiki/spaces/DEMO/pages/22/Page"}]
            })),
            item(json!({
                "message":"Your page was viewed for the first time.",
                "url":"https://team.atlassian.net/wiki/pages/viewpage.action?pageId=22&src=notification"
            })),
        ];
        let expected = [
            "https://team.atlassian.net/wiki/spaces/DEMO/pages/22/Page",
            "https://team.atlassian.net/wiki/pages/viewpage.action?pageId=22",
        ];
        for (item, expected) in urls.iter().zip(expected) {
            assert_eq!(
                normalize_atlassian("account", item, "team.atlassian.net", "cloud").unwrap()["url"],
                expected
            );
        }
    }

    #[test]
    fn first_page_view_never_guesses_an_untrusted_or_ambiguous_destination() {
        let mut item = json!({
            "notificationId":"first-view",
            "content":{
                "message":"페이지가 처음으로 조회되었습니다 🎉",
                "entity":{"title":"합성 페이지","url":"https://other.atlassian.net/wiki/spaces/DEMO/pages/22"},
                "url":"https://team.atlassian.net/wiki/pages/viewpage.action?pageId=22&pageId=23",
                "path":[{"title":"상위 페이지","url":"/wiki/spaces/DEMO/pages/11"}],
                "actions":[{"url":"/wiki/spaces/DEMO/pages/22"},{"url":"/wiki/spaces/DEMO/pages/23"}]
            }
        });
        let result = normalize_atlassian("account", &item, "team.atlassian.net", "cloud").unwrap();
        assert_eq!(result["product"], "confluence");
        assert_eq!(result["url"], "");

        item["content"]["actions"] =
            json!([{"url":"https://team.atlassian.net:8443/wiki/spaces/DEMO/pages/22"}]);
        assert_eq!(
            normalize_atlassian("account", &item, "team.atlassian.net", "cloud").unwrap()["url"],
            ""
        );
    }

    #[test]
    fn first_page_view_without_a_same_tenant_page_id_offers_search_by_full_subject() {
        let mut item = json!({
            "notificationId":"first-view",
            "entityModel":{"cloudId":"cloud","objectId":"ari:cloud:confluence:other:content/22"},
            "content":{
                "type":"viewed",
                "message":"페이지가 처음으로 조회되었습니다 🎉",
                "entity":{"title":"합성 &amp; 페이지 + 업데이트 #3"}
            }
        });
        let result = normalize_atlassian("account", &item, "team.atlassian.net", "cloud").unwrap();
        assert_eq!(result["product"], "confluence");
        assert_eq!(result["url"], "");
        let search = Url::parse(result["searchUrl"].as_str().unwrap()).unwrap();
        assert_eq!(search.host_str(), Some("team.atlassian.net"));
        assert_eq!(search.path(), "/wiki/search");
        assert_eq!(
            search.query_pairs().collect::<Vec<_>>(),
            [("text".into(), "합성 & 페이지 + 업데이트 #3".into())]
        );

        item["entityModel"] =
            json!({"cloudId":"cloud","objectId":"ari:cloud:confluence:cloud:content/22/23"});
        item["content"]["entity"]["title"] = json!(" ");
        let result = normalize_atlassian("account", &item, "team.atlassian.net", "cloud").unwrap();
        assert_eq!(result["url"], "");
        assert!(result.get("searchUrl").is_none());
    }
    #[test]
    fn document_order_links_mentions_and_limits_match_adf_contract() {
        let doc = json!({"type":"doc","content":[{"type":"paragraph","content":[{"text":"Hello "},{"type":"mention","attrs":{"text":"@Test"}}]},{"type":"paragraph","content":[{"text":"<script>data</script>","marks":[{"type":"link","attrs":{"href":"https://example.com"}}]}]}]});
        assert_eq!(
            document_text(&doc, 20000),
            json!({"text":"Hello @Test\n<script>data</script> (https://example.com)","truncated":false})
        );
        assert_eq!(
            document_text(&json!({"text":"x".repeat(30)}), 10),
            json!({"text":"x".repeat(10),"truncated":true})
        );
    }
    #[test]
    fn enrichment_requires_unique_actor_and_timestamp_and_rejects_foreign_urls() {
        let item = json!({"product":"jira","actorName":"Writer","title":"Writer updated a story","timestamp":"2026-10-30T00:00:01Z","url":"https://team.example/browse/DEMO-1","subjectTitle":"Ticket"});
        assert_eq!(
            update_issue_key(&item, "team.example"),
            Some("DEMO-1".into())
        );
        assert!(update_issue_key(&item, "evil.example").is_none());
        let histories = normalize_histories(&[
            json!({"created":"2026-10-30T00:00:00Z","author":{"displayName":"Writer"},"items":[{"field":"status","fromString":"To do","toString":"Done"},{"field":"description","fromString":"secret body","toString":"new secret"}]}),
        ]);
        let result = describe_update(&item, &histories);
        assert_eq!(
            result["description"],
            "상태: To do → Done / 설명 수정 / Ticket"
        );
        assert!(!histories[0].to_string().contains("secret body"));
        assert_eq!(
            describe_update(&item, &[histories[0].clone(), histories[0].clone()]),
            item
        );
        assert_eq!(
            comment_reference(
                &json!({"product":"jira","url":"https://team.example/browse/DEMO-1?focusedCommentId=10"}),
                "team.example"
            ),
            Some(("DEMO-1".into(), "10".into()))
        );
        assert!(comment_reference(
            &json!({"product":"jira","url":"https://u:p@team.example/browse/DEMO-1#comment-1"}),
            "team.example"
        )
        .is_none());
    }
}
