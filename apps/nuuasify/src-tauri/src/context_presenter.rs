//! Shared context projections. Data fetching and cache ownership stay in the services.
use crate::workboard::{self as board, list, pick, text};
use serde_json::{json, Value};

pub fn full_context(raw: &Value, notifications: &Value) -> Result<Value, String> {
    let issue = list(&raw["work"]["accounts"])
        .iter()
        .find(|account| account["provider"] == "atlassian")
        .and_then(|account| list(&account["issues"]).first().cloned())
        .ok_or("상세 티켓을 구성하지 못했어요.")?;
    let issue_notifications: Vec<_> = list(notifications)
        .into_iter()
        .filter(|notification| {
            let urls = (
                url::Url::parse(text(notification, "url")),
                url::Url::parse(text(&issue, "url")),
            );
            match urls {
                (Ok(notification_url), Ok(issue_url)) => {
                    notification["product"] == "jira"
                        && notification_url.origin() == issue_url.origin()
                        && notification_url.path() == issue_url.path()
                }
                _ => false,
            }
        })
        .collect();
    let workboard = board::build(&raw["work"], &issue_notifications, "tickets", "");
    let card = list(&workboard["cards"])
        .into_iter()
        .find(|card| card["url"] == issue["url"])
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
    for field in ["fetchedAt", "stale", "error", "nextRetryAt"] {
        result[field] = raw[field].clone();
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
        let mut changes = pick(
            &raw["changes"],
            &["total", "truncated", "unavailable", "error"],
        );
        changes["items"] = json!(list(&raw["changes"]["items"])
            .iter()
            .map(|change| pick(change, &["id", "timestamp", "authorName", "from", "to"]))
            .collect::<Vec<_>>());
        changes
    };
    result["comments"] = pick(
        &raw["comments"],
        &["total", "truncated", "unavailable", "error"],
    );
    result["comments"]["items"] = json!(list(&raw["comments"]["items"])
        .iter()
        .map(|comment| pick(
            comment,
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
// Activity completeness concerns the timeline and sources, not truncated body text.
pub fn activity_response(full: &Value) -> Value {
    let mut result = pick(
        full,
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
                .any(|source| source["lastSyncAt"].is_null()
                    || !source["error"].is_null()
                    || ["truncated", "detailLimited", "linksUnavailable"]
                        .iter()
                        .any(|field| source[*field] == true))
    );
    result["changes"] = if full["changes"].is_null() {
        Value::Null
    } else {
        pick(&full["changes"], &["unavailable", "truncated"])
    };
    result
}
