//! Read recent status transitions through Jira REST, independently of the notification feed.
use super::{encoded, query, text, ProviderError, Providers};
use crate::{jira_status::status_notification, notification_model::timestamp};
use serde_json::{json, Value};
use std::collections::HashSet;

const TIMEOUT_MS: u64 = 8_000;
const SEARCH_PAGES: usize = 3;
const HISTORY_PAGES: usize = 4;

impl Providers {
    pub(crate) fn jira_status_notifications(
        &self,
        account: &Value,
        since: u64,
        now: u64,
    ) -> Result<Vec<Value>, ProviderError> {
        let root = format!(
            "/ex/jira/{}/rest/api/3",
            encoded(text(account, "siteCloudId"))
        );
        let get = |path: &str| {
            if let Some(result) = self.fixture("jiraStatus", account, json!({"path":path})) {
                return result;
            }
            self.jira(account, &format!("{root}{path}"), TIMEOUT_MS)
        };
        status_notifications(account, since, now, get)
    }
}

fn status_notifications(
    account: &Value,
    since: u64,
    now: u64,
    get: impl Fn(&str) -> Result<Value, ProviderError>,
) -> Result<Vec<Value>, ProviderError> {
    // Relative JQL avoids dependence on the Jira account's configured timezone.
    // The exact millisecond boundary is applied to the history, not search results.
    let minutes = now.saturating_sub(since).div_ceil(60_000).max(1) + 1;
    let jql = format!(
        "(assignee = currentUser() OR reporter = currentUser() OR watcher = currentUser())          AND updated >= -{minutes}m AND status CHANGED AFTER -{minutes}m ORDER BY updated DESC, key ASC"
    );
    let mut issues = Vec::new();
    let mut seen_keys = HashSet::new();
    let mut cursor = String::new();
    for page_index in 0..SEARCH_PAGES {
        let mut params = vec![
            ("jql", jql.clone()),
            ("fields", "summary".into()),
            ("maxResults", "25".into()),
        ];
        if !cursor.is_empty() {
            params.push(("nextPageToken", cursor.clone()));
        }
        let result = get(&format!("/search/jql?{}", query(&params)))?;
        let rows = result["issues"]
            .as_array()
            .ok_or_else(|| ProviderError::new("Jira 상태 검색 응답 형식이 예상과 달라요."))?;
        issues.extend(
            rows.iter()
                .filter(|row| {
                    let key = text(row, "key");
                    !key.is_empty() && seen_keys.insert(key.to_owned())
                })
                .cloned(),
        );
        let next = text(&result, "nextPageToken");
        if next.is_empty() && result["isLast"] != false {
            break;
        }
        if next.is_empty() || next == cursor || page_index + 1 == SEARCH_PAGES {
            return Err(ProviderError::new(
                "Jira 상태 검색 페이지를 모두 확인하지 못했어요.",
            ));
        }
        cursor = next.into();
    }

    let mut notifications = Vec::new();
    for issue in issues {
        let issue_id = text(&issue, "id");
        if issue_id.is_empty() || !issue_id.bytes().all(|byte| byte.is_ascii_digit()) {
            continue;
        }
        let histories = match recent_histories(since, |start| {
            get(&format!(
                "/issue/{issue_id}/changelog?{}",
                query(&[("startAt", start.to_string()), ("maxResults", "100".into()),])
            ))
        }) {
            Err(error) if matches!(error.status, Some(403 | 404)) => continue,
            result => result?,
        };
        notifications.extend(histories.iter().filter_map(|history| {
            let at = u64::try_from(timestamp(&history["created"])?).ok()?;
            (at > since && at <= now)
                .then(|| status_notification(account, &issue, history))
                .flatten()
        }));
    }
    Ok(notifications)
}

fn recent_histories(
    since: u64,
    read: impl Fn(u64) -> Result<Value, ProviderError>,
) -> Result<Vec<Value>, ProviderError> {
    // The endpoint is oldest first. Read its tail and move backwards only when
    // an entire page is still newer than the cutoff.
    let head = read(0)?;
    let total = head["total"].as_u64().ok_or_else(invalid_history)?;
    let page_size = head["maxResults"]
        .as_u64()
        .filter(|size| *size > 0)
        .ok_or_else(invalid_history)?;
    let mut start = total.saturating_sub(page_size);
    let mut histories = Vec::new();
    for _ in 0..HISTORY_PAGES {
        let page = if start == 0 {
            head.clone()
        } else {
            read(start)?
        };
        let rows = page["values"].as_array().ok_or_else(invalid_history)?;
        if rows.is_empty() && total > start {
            return Err(invalid_history());
        }
        histories.extend(rows.iter().cloned());
        if start == 0
            || rows
                .first()
                .and_then(|row| timestamp(&row["created"]))
                .and_then(|time| u64::try_from(time).ok())
                .is_some_and(|time| time <= since)
        {
            return Ok(histories);
        }
        start = start.saturating_sub(page_size);
    }
    Err(ProviderError::new(
        "Jira 상태 이력 페이지를 모두 확인하지 못했어요.",
    ))
}

fn invalid_history() -> ProviderError {
    ProviderError::new("Jira 상태 이력 응답 형식이 예상과 달라요.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jira_status_search_pages_and_reads_recent_tail_without_old_history() {
        let account = json!({"id":"account","siteHostname":"team.atlassian.net"});
        let page_sizes = std::cell::RefCell::new(Vec::new());
        let since = 1_767_225_600_000;
        let events = status_notifications(&account, since, since + 120_000, |path| {
            let (_, params) = path.split_once('?').unwrap();
            let params: std::collections::HashMap<_, _> = url::form_urlencoded::parse(params.as_bytes()).collect();
            if path.starts_with("/search/jql") {
                assert!(params["jql"].contains("assignee = currentUser() OR reporter = currentUser() OR watcher = currentUser()"));
                assert!(params["jql"].contains("status CHANGED AFTER -3m"));
                return Ok(if params.contains_key("nextPageToken") {
                    json!({"issues":[{"id":"42","key":"DEMO-1","fields":{"summary":"합성 업무"}}],"isLast":true})
                } else {
                    json!({"issues":[],"isLast":false,"nextPageToken":"page-2"})
                });
            }
            assert!(path.starts_with("/issue/42/changelog"));
            let start = params["startAt"].parse::<u64>().unwrap();
            page_sizes.borrow_mut().push(start);
            let change = |id: &str, created: &str, field: &str| {
                json!({"id":id,"created":created,"author":{"accountId":"writer"},
                    "items":[{"fieldId":field,"fromString":"대기","toString":"완료"}]})
            };
            Ok(json!({"total":200,"maxResults":100,"values":if start == 0 {
                vec![change("before","2025-12-31T23:59:59.000+0000","status")]
            } else {
                vec![change("boundary","2026-01-01T00:00:00.000+0000","status"),
                    change("status","2026-01-01T00:01:00.000+0000","status"),
                    change("qa","2026-01-01T00:01:10.000+0000","customfield_1"),
                    change("future","2026-01-01T00:03:00.000+0000","status")]
            }}))
        }).unwrap();
        assert_eq!(*page_sizes.borrow(), [0, 100]);
        assert_eq!(
            events
                .iter()
                .map(|item| text(item, "id"))
                .collect::<Vec<_>>(),
            ["jira-status:42:status"]
        );
    }
}
