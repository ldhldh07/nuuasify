//! Pure feed reconciliation; request ownership and locking stay in NativeService.
use super::COMMENT_FIELDS;
use crate::notification_model::comment_reference;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

type CommentReference = (String, String);

pub(super) fn merge_feed_items(
    items: &mut Vec<Value>,
    previous: &[Value],
    preserve_previous: bool,
) {
    let mut first_by_id = HashMap::new();
    for (index, item) in items.iter().enumerate() {
        first_by_id.entry(item["id"].clone()).or_insert(index);
    }
    for item in previous {
        if let Some(index) = first_by_id.get(&item["id"]).copied() {
            if preserve_previous {
                items[index] = item.clone();
            }
        } else {
            first_by_id.insert(item["id"].clone(), items.len());
            items.push(item.clone());
        }
    }
}

fn first_by_comment<'a>(
    items: &'a [Value],
    hostname: &str,
    selected_ids: &HashSet<&Value>,
) -> HashMap<(Value, CommentReference), &'a Value> {
    let mut index = HashMap::new();
    for item in items {
        if !selected_ids.contains(&item["id"]) {
            continue;
        }
        if let Some(reference) = comment_reference(item, hostname) {
            index.entry((item["id"].clone(), reference)).or_insert(item);
        }
    }
    index
}

pub(super) fn preserve_comment_bodies(account: &Value, previous: &[Value], items: &mut [Value]) {
    let hostname = account["siteHostname"].as_str().unwrap_or("");
    let pending: Vec<_> = items
        .iter()
        .enumerate()
        .filter(|(_, item)| !item["commentText"].is_string())
        .filter_map(|(index, item)| {
            comment_reference(item, hostname).map(|reference| (index, reference))
        })
        .collect();
    if pending.is_empty() {
        return;
    }
    let selected_ids = pending
        .iter()
        .map(|(index, _)| &items[*index]["id"])
        .collect();
    let previous_by_comment = first_by_comment(previous, hostname, &selected_ids);
    for (index, reference) in pending {
        let item = &mut items[index];
        if let Some(old) = previous_by_comment.get(&(item["id"].clone(), reference)) {
            for field in COMMENT_FIELDS {
                if let Some(value) = old.get(field) {
                    item[field] = value.clone();
                }
            }
        }
    }
}

pub(super) fn merge_older_items(
    account: &Value,
    previous: &[Value],
    current: &[Value],
    items: &mut [Value],
) {
    let hostname = account["siteHostname"].as_str().unwrap_or("");
    let mut current_by_id = HashMap::new();
    for item in current {
        current_by_id.entry(&item["id"]).or_insert(item);
    }
    let selected_ids = items.iter().map(|item| &item["id"]).collect();
    let previous_by_comment = first_by_comment(previous, hostname, &selected_ids);
    for item in items {
        let Some(latest) = current_by_id.get(&item["id"]) else {
            continue;
        };
        item["read"] = latest["read"].clone();
        let Some(reference) = comment_reference(item, hostname) else {
            continue;
        };
        if comment_reference(latest, hostname).as_ref() != Some(&reference) {
            continue;
        }
        let advanced = previous_by_comment
            .get(&(item["id"].clone(), reference))
            .is_some_and(|old| {
                COMMENT_FIELDS
                    .iter()
                    .any(|field| old.get(field) != latest.get(field))
            });
        if advanced || !item["commentText"].is_string() {
            for field in COMMENT_FIELDS {
                if let Some(value) = latest.get(field) {
                    item[field] = value.clone();
                }
            }
        }
    }
}
