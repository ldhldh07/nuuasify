//! CLI projections consume service activity identities; they never infer new correlations.
use crate::workboard::{self as board, text};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

fn activity_key(item: &Value) -> Option<(&str, &str)> {
    let account = text(item, "accountId");
    let activity = &item["jiraActivity"];
    (item["product"] == "jira"
        && !account.is_empty()
        && !text(activity, "id").is_empty()
        && !text(activity, "title").is_empty())
    .then(|| (account, text(activity, "id")))
}

pub fn public_activity(item: &Value) -> Option<Value> {
    activity_key(item)?;
    let activity = &item["jiraActivity"];
    let mut result = Map::new();
    for key in ["id", "title", "correlation", "actorName"] {
        if let Some(value) = activity.get(key).filter(|v| v.is_string()) {
            result.insert(key.into(), value.clone());
        }
    }
    if let Some(summary) = activity["summary"].as_array() {
        result.insert(
            "summary".into(),
            Value::Array(summary.iter().filter(|v| v.is_string()).cloned().collect()),
        );
    }
    for key in ["changeCount", "attachmentCount"] {
        if activity[key].as_u64().is_some() {
            result.insert(key.into(), activity[key].clone());
        }
    }
    if activity["hasMention"].is_boolean() {
        result.insert("hasMention".into(), activity["hasMention"].clone());
    }
    Some(Value::Object(result))
}

pub fn groups(items: &[Value]) -> Vec<Vec<Value>> {
    let mut result: Vec<Vec<Value>> = vec![];
    let mut indices = HashMap::new();
    for item in items {
        if let Some(key) = activity_key(item) {
            let index = *indices.entry(key).or_insert_with(|| {
                result.push(vec![]);
                result.len() - 1
            });
            result[index].push(item.clone());
        } else {
            result.push(vec![item.clone()]);
        }
    }
    result
}

pub fn matches(item: &Value, params: &Value, query: &str) -> bool {
    (params["unread"] != true || item["read"] != true)
        && (params["product"].is_null() || params["product"] == item["product"])
        && (params["accountId"].is_null() || params["accountId"] == item["accountId"])
        && matches_event_type(item, params)
        && matches_query(item, query)
}
fn matches_event_type(item: &Value, params: &Value) -> bool {
    params["eventType"].is_null() || params["eventType"] == item["eventType"]
}
fn matches_query(item: &Value, query: &str) -> bool {
    query.is_empty()
        || format!(
            "{} {} {}",
            text(item, "title"),
            text(item, "description"),
            text(item, "url")
        )
        .to_lowercase()
        .contains(query)
}

fn matches_group_query(members: &[Value], query: &str) -> bool {
    members.iter().any(|item| matches_query(item, query))
        || public_activity(&members[0]).is_some_and(|activity| {
            text(&activity, "title").to_lowercase().contains(query)
                || activity["summary"].as_array().is_some_and(|summary| {
                    summary.iter().any(|line| {
                        line.as_str()
                            .is_some_and(|text| text.to_lowercase().contains(query))
                    })
                })
        })
}

pub fn grouped_list(items: &[Value], params: &Value, query: &str, limit: usize) -> Value {
    let matching: Vec<_> = groups(items)
        .into_iter()
        .filter(|members| {
            let first = &members[0];
            (params["product"].is_null() || params["product"] == first["product"])
                && (params["accountId"].is_null() || params["accountId"] == first["accountId"])
                && members.iter().any(|item| {
                    (params["unread"] != true || item["read"] != true)
                        && matches_event_type(item, params)
                })
                && matches_group_query(members, query)
        })
        .collect();
    let notification_total: usize = matching.iter().map(Vec::len).sum();
    let projected: Vec<_> = matching
        .iter()
        .take(limit)
        .map(|members| {
            let mut result = board::public_notification(&members[0], false);
            if members
                .iter()
                .any(|item| item["eventType"] != members[0]["eventType"])
            {
                if let Some(fields) = result.as_object_mut() {
                    fields.remove("eventType");
                }
            }
            result["notificationIds"] =
                json!(members.iter().map(|item| &item["id"]).collect::<Vec<_>>());
            result["count"] = json!(members.len());
            result["unreadCount"] =
                json!(members.iter().filter(|item| item["read"] != true).count());
            result["read"] = json!(members.iter().all(|item| item["read"] == true));
            if let Some(activity) = public_activity(&members[0]) {
                result["title"] = activity["title"].clone();
                result["summary"] = activity["summary"]
                    .as_array()
                    .map(|_| activity["summary"].clone())
                    .unwrap_or(json!([]));
            }
            result
        })
        .collect();
    json!({"total":matching.len(),"notificationTotal":notification_total,"items":projected})
}

pub fn resolve(items: &[Value], id: &Value, account: &Value) -> Result<Value, String> {
    let id = id
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 4096)
        .ok_or("알림 ID를 지정해 주세요.")?;
    let matches: Vec<_> = items
        .iter()
        .filter(|item| item["id"] == id && (account.is_null() || item["accountId"] == *account))
        .collect();
    if matches.len() != 1 {
        return Err("알림을 하나로 찾을 수 없어요. --account로 계정을 지정해 주세요.".into());
    }
    Ok(matches[0].clone())
}

fn members(items: &[Value], selected: &Value) -> Vec<Value> {
    match activity_key(selected) {
        Some(key) => items
            .iter()
            .filter(|item| activity_key(item) == Some(key))
            .cloned()
            .collect(),
        None => vec![selected.clone()],
    }
}

pub fn read_ids(
    items: &[Value],
    ids: &[Value],
    account: &Value,
    grouped: bool,
) -> Result<Vec<Value>, String> {
    if ids.is_empty() || ids.len() > 100 {
        return Err("알림 ID는 1~100개 지정해 주세요.".into());
    }
    // Resolve the entire request before constructing a mutation, from one snapshot.
    let selected: Vec<_> = ids
        .iter()
        .map(|id| resolve(items, id, account))
        .collect::<Result<_, _>>()?;
    let mut unique = vec![];
    for item in selected {
        let expanded = if grouped {
            members(items, &item)
        } else {
            vec![item]
        };
        for member in expanded {
            // Jira's mutation accepts String! IDs; never forward malformed cached members.
            member["id"]
                .as_str()
                .filter(|id| !id.is_empty() && id.len() <= 4096)
                .ok_or("묶음에 올바르지 않은 알림 ID가 있어요. 새로고침해 주세요.")?;
            if !unique.contains(&member["id"]) {
                unique.push(member["id"].clone());
            }
            if unique.len() > 100 {
                return Err("묶음을 펼친 알림 ID는 100개 이하여야 해요.".into());
            }
        }
    }
    Ok(unique)
}

fn comment_anchor(item: &Value) -> bool {
    if item["product"] != "jira" {
        return false;
    }
    let Ok(url) = url::Url::parse(text(item, "url")) else {
        return false;
    };
    let numeric = |value: &str| !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit());
    url.query_pairs().any(|(key, value)| {
        ["focusedCommentId", "commentId"].contains(&key.as_ref()) && numeric(&value)
    }) || url
        .fragment()
        .and_then(|f| f.strip_prefix("comment-"))
        .is_some_and(numeric)
}

pub fn open_target(items: &[Value], selected: Value, grouped: bool) -> Value {
    if !grouped {
        return selected;
    }
    let members = members(items, &selected);
    members
        .iter()
        .find(|item| comment_anchor(item))
        .or_else(|| members.iter().find(|item| !text(item, "url").is_empty()))
        .cloned()
        .unwrap_or(selected)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn item(id: &str, account: &str, activity: &str) -> Value {
        json!({"id":id,"accountId":account,"product":"jira","title":id,"url":format!("https://jira.test/browse/{id}"),"read":false,"jiraActivity":{"id":activity,"title":"QA and comment","summary":["QA changed"],"token":"secret"}})
    }
    #[test]
    fn groups_require_valid_core_metadata_and_account_identity() {
        let a = item("1", "a", "same");
        let b = item("2", "a", "same");
        let c = item("3", "b", "same");
        let mut malformed = item("4", "a", "same");
        malformed["jiraActivity"]["title"] = json!(false);
        let mut foreign = item("5", "a", "same");
        foreign["product"] = json!("gitlab");
        assert_eq!(
            groups(&[a.clone(), b, c, malformed.clone(), foreign])
                .iter()
                .map(Vec::len)
                .collect::<Vec<_>>(),
            vec![2, 1, 1, 1]
        );
        assert!(public_activity(&malformed).is_none());
        assert!(public_activity(&a).unwrap().get("token").is_none());
        let mut invalid_types = a;
        invalid_types["jiraActivity"]["summary"] = json!(["safe", {"secret":true}]);
        invalid_types["jiraActivity"]["changeCount"] = json!("secret");
        let safe = public_activity(&invalid_types).unwrap();
        assert_eq!(safe["summary"], json!(["safe"]));
        assert!(safe.get("changeCount").is_none());
    }
    #[test]
    fn filtering_and_limit_keep_complete_groups_and_explicit_totals() {
        let mut a = item("1", "a", "one");
        a["read"] = json!(true);
        let mut b = item("2", "a", "one");
        b["title"] = json!("needle");
        let c = item("3", "a", "two");
        let d = item("4", "a", "two");
        let items = [a, b, c, d];
        let result = grouped_list(&items, &json!({"unread":true}), "needle", 1);
        assert_eq!(result["total"], 1);
        assert_eq!(result["notificationTotal"], 2);
        assert_eq!(result["items"][0]["notificationIds"], json!(["1", "2"]));
        assert_eq!(result["items"][0]["unreadCount"], 1);
        assert_eq!(result["items"][0]["title"], "QA and comment");
        let limited = grouped_list(&items, &json!({}), "", 1);
        assert_eq!(limited["total"], 2);
        assert_eq!(limited["notificationTotal"], 4);
        assert_eq!(limited["items"].as_array().unwrap().len(), 1);
    }
    #[test]
    fn grouped_event_and_unread_filters_require_the_same_member() {
        let mut comment = item("1", "a", "one");
        comment["read"] = json!(true);
        comment["eventType"] = json!("mentioned");
        let mut change = item("2", "a", "one");
        change["eventType"] = json!("updated");
        let items = [comment, change];

        let unread_mentions = json!({"unread":true, "eventType":"mentioned"});
        assert_eq!(grouped_list(&items, &unread_mentions, "", 20)["total"], 0);

        let mentions = json!({"eventType":"mentioned"});
        let result = grouped_list(&items, &mentions, "", 20);
        assert_eq!(result["items"][0]["notificationIds"], json!(["1", "2"]));
        assert!(result["items"][0].get("eventType").is_none());
    }

    #[test]
    fn grouped_query_matches_visible_activity_and_independent_unread_members() {
        let mut read = item("1", "a", "one");
        read["read"] = json!(true);
        read["title"] = json!("needle");
        let unread = item("2", "a", "one");
        let params = json!({"unread":true});
        let items = [read, unread];
        for query in ["needle", "qa and comment", "qa changed"] {
            let result = grouped_list(&items, &params, query, 20);
            assert_eq!(result["total"], 1, "group query: {query}");
            assert_eq!(result["items"][0]["notificationIds"], json!(["1", "2"]));
        }
        assert!(!matches(&items[0], &params, "needle"));
        assert!(!matches(&items[1], &params, "needle"));
        assert!(!matches(&items[1], &json!({}), "qa changed"));
        assert_eq!(grouped_list(&items, &params, "missing", 20)["total"], 0);
    }
    #[test]
    fn read_expansion_rejects_malformed_members_before_dispatch() {
        let selected = item("1", "a", "one");
        for invalid in [
            Value::Null,
            json!({"id":"unsafe"}),
            json!([]),
            json!(42),
            json!(""),
            json!("x".repeat(4097)),
        ] {
            let mut member = item("2", "a", "one");
            member["id"] = invalid;
            let items = [selected.clone(), member];
            assert!(read_ids(&items, &[json!("1")], &json!("a"), true).is_err());
            assert_eq!(
                read_ids(&items, &[json!("1")], &json!("a"), false).unwrap(),
                vec![json!("1")]
            );
        }
    }
    #[test]
    fn read_expansion_validates_deduplicates_and_bounds_the_whole_request() {
        let items = vec![
            item("1", "a", "x"),
            item("2", "a", "x"),
            item("1", "b", "x"),
        ];
        assert_eq!(
            read_ids(&items, &[json!("1"), json!("2")], &json!("a"), true).unwrap(),
            json!(["1", "2"]).as_array().unwrap().clone()
        );
        assert_eq!(
            read_ids(&items, &[json!("1")], &json!("a"), false).unwrap(),
            vec![json!("1")]
        );
        assert!(read_ids(&items, &[json!("1"), json!("missing")], &json!("a"), true).is_err());
        assert!(resolve(&items, &json!("1"), &Value::Null).is_err());
        let many: Vec<_> = (0..101).map(|n| item(&n.to_string(), "a", "x")).collect();
        assert!(read_ids(&many, &[json!("0")], &json!("a"), true).is_err());
    }
    #[test]
    fn grouped_open_prefers_numeric_comment_while_default_open_is_unchanged() {
        let a = item("1", "a", "x");
        let mut b = item("2", "a", "x");
        b["url"] = json!("https://jira.test/browse/X?focusedCommentId=42");
        let mut c = item("3", "b", "x");
        c["url"] = json!("https://jira.test/browse/X#comment-99");
        assert_eq!(
            open_target(&[a.clone(), b.clone(), c], a.clone(), true)["id"],
            "2"
        );
        assert_eq!(open_target(&[a.clone(), b.clone()], a.clone(), false), a);
        b["url"] = json!("https://jira.test/browse/X?commentId=invalid");
        assert_eq!(open_target(&[a.clone(), b], a, true)["id"], "1");
    }
}
