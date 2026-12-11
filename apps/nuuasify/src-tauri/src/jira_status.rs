//! Supplemental Jira status notifications and their local read state.
use crate::notification_model::{browse_url, comment_reference, plain_text, timestamp};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub(crate) const POLL_MS: u64 = 120_000;
pub(crate) const CATCH_UP_MS: u64 = 86_400_000;
const OVERLAP_MS: u64 = 300_000;
const RETENTION_MS: u64 = 30 * CATCH_UP_MS;
const MAX_RECORDS: usize = 1_000;
const MATCH_MS: i64 = 1_000;

#[derive(Deserialize, Serialize)]
pub(crate) struct StatusInbox {
    started_at: u64,
    checked_at: u64,
    records: Vec<StatusRecord>,
}

#[derive(Deserialize, Serialize)]
struct StatusRecord {
    item: Value,
    covered_by_feed: bool,
}

impl StatusInbox {
    pub(crate) fn new(now: u64) -> Self {
        Self {
            started_at: now,
            checked_at: now,
            records: Vec::new(),
        }
    }

    pub(crate) fn since(&self, now: u64) -> u64 {
        self.checked_at
            .saturating_sub(OVERLAP_MS)
            .max(self.started_at)
            .max(now.saturating_sub(CATCH_UP_MS))
    }

    pub(crate) fn reconcile(
        &mut self,
        now: u64,
        items: Vec<Value>,
        feed: &[Value],
        hostname: &str,
    ) -> Vec<Value> {
        let matches: HashSet<_> = feed_matches(items.iter(), feed, hostname)
            .into_keys()
            .map(str::to_owned)
            .collect();
        let mut known: HashSet<_> = self
            .records
            .iter()
            .map(|row| row.item["id"].clone())
            .collect();
        let mut arrivals = Vec::new();
        for item in items {
            if !known.insert(item["id"].clone()) {
                continue;
            }
            let covered_by_feed = matches.contains(item["id"].as_str().unwrap_or(""));
            if !covered_by_feed {
                arrivals.push(item.clone());
            }
            self.records.push(StatusRecord {
                item,
                covered_by_feed,
            });
        }
        self.checked_at = self.checked_at.max(now);
        self.records.retain(|row| {
            let retention = if row.covered_by_feed {
                CATCH_UP_MS
            } else {
                RETENTION_MS
            };
            item_time(&row.item).is_some_and(|at| at >= now.saturating_sub(retention))
        });
        self.records
            .sort_by_key(|row| std::cmp::Reverse(item_time(&row.item)));
        self.records.truncate(MAX_RECORDS);
        arrivals.retain(|item| self.contains(&item["id"]));
        arrivals
    }

    fn displayed(&self) -> impl Iterator<Item = &Value> {
        self.records
            .iter()
            .filter(|row| !row.covered_by_feed)
            .map(|row| &row.item)
    }

    pub(crate) fn contains(&self, id: &Value) -> bool {
        self.displayed().any(|item| &item["id"] == id)
    }

    pub(crate) fn mark(&mut self, ids: &[Value], read: bool) -> Result<(), String> {
        if ids.iter().any(|id| !self.contains(id)) {
            return Err("현재 목록에서 알림을 찾을 수 없어요. 새로고침해 주세요.".into());
        }
        for row in &mut self.records {
            if !row.covered_by_feed && ids.contains(&row.item["id"]) {
                row.item["read"] = json!(read);
            }
        }
        Ok(())
    }

    pub(crate) fn project(&self, feed: &mut Vec<Value>, hostname: &str) {
        let matches = feed_matches(self.displayed(), feed, hostname);
        let mut suppressed = HashSet::new();
        let items: Vec<_> = self
            .displayed()
            .map(|item| {
                let mut item = item.clone();
                if let Some(index) = matches.get(item["id"].as_str().unwrap_or("")) {
                    suppressed.insert(*index);
                    let provider = &feed[*index];
                    if provider["jiraChanges"]
                        .as_array()
                        .is_some_and(|changes| changes.len() > 1)
                    {
                        item["jiraChanges"] = provider["jiraChanges"].clone();
                        item["description"] = provider["description"].clone();
                        item["title"] = provider["title"].clone();
                        if let Some(attachment) = provider.get("jiraAttachmentChange") {
                            item["jiraAttachmentChange"] = attachment.clone();
                        }
                    }
                }
                item
            })
            .collect();
        let mut index = 0;
        feed.retain(|_| {
            let keep = !suppressed.contains(&index);
            index += 1;
            keep
        });
        feed.extend(items);
    }

    pub(crate) fn suppress_duplicate_arrivals(
        &self,
        arrivals: &mut Vec<Value>,
        feed: &[Value],
        hostname: &str,
    ) {
        if arrivals.is_empty() {
            return;
        }
        let duplicates: HashSet<_> = feed_matches(self.displayed(), feed, hostname)
            .into_values()
            .map(|index| &feed[index]["id"])
            .collect();
        arrivals.retain(|item| !duplicates.contains(&item["id"]));
    }
}

fn item_time(item: &Value) -> Option<u64> {
    u64::try_from(timestamp(&item["timestamp"])?).ok()
}

pub(crate) fn status_notification(
    account: &Value,
    issue: &Value,
    history: &Value,
) -> Option<Value> {
    let issue_id = issue["id"].as_str()?;
    let history_id = history["id"].as_str()?;
    if issue_id.is_empty() || history_id.is_empty() {
        return None;
    }
    let change = history["items"].as_array()?.iter().find(|change| {
        change["fieldId"] == "status"
            || (change["fieldId"].is_null() && change["field"] == "status")
    })?;
    if !change["from"].is_null() && change["from"] == change["to"] {
        return None;
    }
    let before = plain_text(&change["fromString"])
        .chars()
        .take(120)
        .collect::<String>();
    let after = plain_text(&change["toString"])
        .chars()
        .take(120)
        .collect::<String>();
    if after.is_empty() || (before == after && change["from"].is_null()) {
        return None;
    }
    let actor = plain_text(&history["author"]["displayName"]);
    let title = if actor.is_empty() {
        "업무 항목의 상태가 변경됐습니다".into()
    } else {
        format!("{actor}님이 상태 항목을 변경했습니다")
    };
    let hostname = account["siteHostname"].as_str()?;
    let key = issue["key"].as_str()?;
    let mut item = json!({
        "id":format!("jira-status:{issue_id}:{history_id}"),
        "accountId":account["id"], "product":"jira", "eventType":"jira-status-changed",
        "actorId":history["author"]["accountId"], "actorName":actor,
        "title":title, "subjectTitle":plain_text(&issue["fields"]["summary"]),
        "timestamp": history["created"], "read":false,
        "url":format!("https://{hostname}/browse/{key}"),
        "jiraChanges":[{"fieldId":"status","field":"상태","from":before,"to":after}],
    });
    browse_url(&item, hostname)?;
    let previous = if before.is_empty() { "없음" } else { &before };
    let summary = item["subjectTitle"].as_str().unwrap_or("");
    let description = if summary.is_empty() {
        format!("상태: {previous} → {after}")
    } else {
        format!("상태: {previous} → {after} / {summary}")
    };
    item["description"] = json!(description);
    Some(item)
}

fn actor(item: &Value) -> Option<&str> {
    item["actorId"].as_str().filter(|id| !id.is_empty())
}

fn is_status_feed_event(item: &Value) -> bool {
    item["jiraChanges"]
        .as_array()
        .is_some_and(|changes| changes.iter().any(|change| change["fieldId"] == "status"))
        || matches!(
            item["eventType"].as_str(),
            Some("status_changed" | "statusChanged" | "transitioned" | "resolved" | "reopened")
        )
}

// A provider item must be an actual status event on the same ticket by the
// same account. Ambiguous matches are left visible so nothing unrelated is lost.
fn feed_matches<'a>(
    supplemental: impl Iterator<Item = &'a Value>,
    feed: &[Value],
    hostname: &str,
) -> HashMap<&'a str, usize> {
    let mut candidates = HashMap::<_, Vec<_>>::new();
    for (index, item) in feed
        .iter()
        .enumerate()
        .filter(|(_, item)| item["product"] == "jira" && is_status_feed_event(item))
    {
        if comment_reference(item, hostname).is_some() {
            continue;
        }
        if let (Some((_, issue)), Some(actor), Some(at)) = (
            browse_url(item, hostname),
            actor(item),
            timestamp(&item["timestamp"]),
        ) {
            candidates
                .entry((issue, actor))
                .or_default()
                .push((index, at));
        }
    }
    let mut claims = HashMap::new();
    let mut counts = HashMap::<usize, usize>::new();
    for item in supplemental {
        let (Some((_, issue)), Some(actor), Some(at), Some(id)) = (
            browse_url(item, hostname),
            actor(item),
            timestamp(&item["timestamp"]),
            item["id"].as_str(),
        ) else {
            continue;
        };
        let Some(candidates) = candidates.get(&(issue, actor)) else {
            continue;
        };
        let mut matches = candidates
            .iter()
            .filter(|(_, feed_at)| (0..=MATCH_MS).contains(&(feed_at - at)));
        let first = matches.next();
        if let Some((index, _)) = first.filter(|_| matches.next().is_none()) {
            claims.insert(id, *index);
        }
        for (index, _) in candidates
            .iter()
            .filter(|(_, feed_at)| (0..=MATCH_MS).contains(&(feed_at - at)))
        {
            *counts.entry(*index).or_default() += 1;
        }
    }
    claims.retain(|_, index| counts[index] == 1);
    claims
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOST: &str = "demo.atlassian.net";
    const START: u64 = 1_767_225_600_000;

    fn notification(history_id: &str, created: &str, before: &str, after: &str) -> Value {
        status_notification(
            &json!({"id":"jira-account","siteHostname":HOST}),
            &json!({"id":"42","key":"DEMO-1","fields":{"summary":"합성 업무"}}),
            &json!({
                "id":history_id, "created":created, "author":{"accountId":"writer","displayName":"작성자"},
                "items":[{"field":"status","fieldId":"status","fromString":before,"toString":after}]
            }),
        ).unwrap()
    }

    #[test]
    fn retains_two_transitions_and_local_read_after_restart_and_feed_arrival() {
        let progress = notification("1", "2026-01-01T00:01:00.000+0000", "대기", "진행");
        let done = notification("2", "2026-01-01T00:01:40.000+0000", "진행", "완료");
        let mut inbox = StatusInbox::new(START);
        assert_eq!(inbox.since(START + 120_000), START);
        assert_eq!(
            inbox.reconcile(
                START + 120_000,
                vec![progress.clone(), done.clone()],
                &[],
                HOST
            ),
            [progress.clone(), done.clone()]
        );
        inbox.mark(&[progress["id"].clone()], true).unwrap();
        let inbox: StatusInbox = serde_json::from_value(json!(inbox)).unwrap();

        let mut late = progress.clone();
        late["id"] = json!("provider-id");
        late["timestamp"] = json!("2026-01-01T00:01:00.400Z");
        let mut comment = late.clone();
        comment["id"] = json!("real-comment");
        comment["url"] = json!(format!("https://{HOST}/browse/DEMO-1?focusedCommentId=10"));
        let feed = vec![late.clone(), comment.clone()];
        let mut arrivals = feed.clone();
        inbox.suppress_duplicate_arrivals(&mut arrivals, &feed, HOST);
        assert_eq!(arrivals, [comment.clone()]);
        let mut projected = feed;
        inbox.project(&mut projected, HOST);
        assert_eq!(projected.len(), 3);
        assert!(projected
            .iter()
            .any(|item| item["id"] == progress["id"] && item["read"] == true));
        assert!(projected
            .iter()
            .any(|item| item["id"] == done["id"] && item["read"] == false));
        assert!(projected.contains(&comment));
    }

    #[test]
    fn feed_first_is_remembered_and_same_second_without_actor_identity_is_not_guessed() {
        let progress = notification("1", "2026-01-01T00:01:00.000Z", "대기", "진행");
        let mut feed_item = progress.clone();
        feed_item["id"] = json!("provider-id");
        let mut inbox = StatusInbox::new(START);
        assert!(inbox
            .reconcile(
                START + 120_000,
                vec![progress.clone()],
                std::slice::from_ref(&feed_item),
                HOST
            )
            .is_empty());
        assert!(inbox
            .reconcile(START + 240_000, vec![progress.clone()], &[], HOST)
            .is_empty());
        let mut projected = vec![feed_item.clone()];
        inbox.project(&mut projected, HOST);
        assert_eq!(projected, [feed_item.clone()]);
        assert_eq!(inbox.since(START + CATCH_UP_MS + 1_000), START + 1_000);

        let mut new_inbox = StatusInbox::new(START);
        feed_item["actorId"] = json!(null);
        assert_eq!(
            new_inbox.reconcile(START + 120_000, vec![progress.clone()], &[feed_item], HOST),
            [progress]
        );
    }
}
