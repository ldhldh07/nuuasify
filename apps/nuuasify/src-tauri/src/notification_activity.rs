//! Correlates concurrent Jira activities without changing their original identity.
use crate::notification_model::{timestamp, valid_issue_key};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::OnceLock,
};
use url::Url;

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ActivityGroup {
    pub id: String,
    pub account_id: String,
    pub comment_id: String,
    pub member_ids: Vec<String>,
    pub attachment_count: usize,
    pub has_mention: bool,
}

#[derive(Hash, PartialEq, Eq)]
struct ActivityContext {
    account_id: String,
    actor_id: String,
    hostname: String,
    port: u16,
    issue: String,
}

struct Activity<'a> {
    index: usize,
    id: &'a str,
    actor_name: &'a str,
    context: ActivityContext,
    timestamp: i64,
    comment_reference: Option<String>,
}

struct CorrelatedGroup {
    group: ActivityGroup,
    indices: Vec<usize>,
    same_comment: bool,
    title: String,
}

fn nonempty<'a>(item: &'a Value, field: &str) -> Option<&'a str> {
    item[field]
        .as_str()
        .filter(|value| !value.trim().is_empty())
}

// Conflicting or malformed explicit references cannot become a proximity match.
fn comment_reference(url: &Url) -> Option<Option<String>> {
    let mut references: Vec<String> = url
        .query_pairs()
        .filter(|(key, _)| key == "focusedCommentId" || key == "commentId")
        .map(|(_, value)| value.into_owned())
        .collect();
    if let Some(fragment) = url
        .fragment()
        .filter(|fragment| fragment.starts_with("comment"))
    {
        references.push(fragment.strip_prefix("comment-")?.to_string());
    }
    if references.is_empty() {
        return Some(None);
    }
    if references.iter().any(|reference| {
        reference.is_empty()
            || reference.len() > 20
            || !reference.bytes().all(|byte| byte.is_ascii_digit())
    }) || references
        .iter()
        .any(|reference| reference != &references[0])
    {
        return None;
    }
    Some(Some(references.remove(0)))
}

fn activity(item: &Value, index: usize) -> Option<Activity<'_>> {
    if item["product"] != "jira" {
        return None;
    }
    let url = Url::parse(item["url"].as_str()?).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let issue = url.path().strip_prefix("/browse/")?;
    let issue = issue.strip_suffix('/').unwrap_or(issue);
    if !valid_issue_key(issue) {
        return None;
    }
    Some(Activity {
        index,
        id: nonempty(item, "id")?,
        actor_name: nonempty(item, "actorName")?.trim(),
        context: ActivityContext {
            account_id: nonempty(item, "accountId")?.into(),
            actor_id: nonempty(item, "actorId")?.into(),
            hostname: url.host_str()?.into(),
            port: url.port_or_known_default()?,
            issue: issue.into(),
        },
        timestamp: timestamp(&item["timestamp"])?,
        comment_reference: comment_reference(&url)?,
    })
}

fn comment_added(item: &Value, actor: &str) -> bool {
    let title = item["title"].as_str().unwrap_or("").trim();
    let title = title.strip_prefix(actor).unwrap_or(title).trim();
    let title = title.strip_prefix("님이 ").unwrap_or(title);
    if title == "댓글을 추가했습니다" || title == "코멘트를 추가했습니다" {
        return true;
    }
    static ADDED: OnceLock<Regex> = OnceLock::new();
    ADDED.get_or_init(|| Regex::new(r"(?i)^(?:added a comment(?: to (?:an? |the |this )?(?:issue|work item))?|commented on (?:an? |the |this )?(?:issue|work item))$").expect("static comment pattern")).is_match(title)
}

fn comment_kind(item: &Value, activity: &Activity<'_>) -> Option<bool> {
    activity.comment_reference.as_ref()?;
    let event_type = item["eventType"]
        .as_str()
        .unwrap_or("")
        .to_ascii_lowercase();
    let event = event_type
        .rsplit(|character: char| !character.is_ascii_alphanumeric())
        .find(|part| !part.is_empty())
        .unwrap_or("");
    match event {
        "mentioned" | "mention" if activity.comment_reference.is_some() => Some(true),
        "created" if activity.comment_reference.is_some() => Some(false),
        "mentioned" | "mention" | "updated" | "edited" | "deleted" => None,
        _ => comment_added(item, activity.actor_name).then_some(false),
    }
}

fn correlated_groups(items: &[Value]) -> Vec<CorrelatedGroup> {
    let mut identities = HashMap::new();
    for item in items {
        if let (Some(account), Some(id)) = (nonempty(item, "accountId"), nonempty(item, "id")) {
            *identities.entry((account, id)).or_insert(0usize) += 1;
        }
    }
    let activities: Vec<Activity<'_>> = items
        .iter()
        .enumerate()
        .filter_map(|(index, item)| activity(item, index))
        .filter(|activity| {
            identities.get(&(activity.context.account_id.as_str(), activity.id)) == Some(&1)
        })
        .collect();
    let mut comments: HashMap<&ActivityContext, Vec<&Activity<'_>>> = HashMap::new();
    for activity in &activities {
        if comment_kind(&items[activity.index], activity).is_some()
            && items[activity.index].get("jiraAttachmentChange").is_none()
        {
            comments
                .entry(&activity.context)
                .or_default()
                .push(activity);
        }
    }
    let mut assignments: BTreeMap<usize, Vec<(&Activity<'_>, usize, bool)>> = BTreeMap::new();
    for attachment in &activities {
        let Some(count) = items[attachment.index]["jiraAttachmentChange"]["addedCount"]
            .as_u64()
            .and_then(|count| usize::try_from(count).ok())
            .filter(|count| *count > 0)
        else {
            continue;
        };
        if comment_kind(&items[attachment.index], attachment).is_some() {
            continue;
        }
        let candidates: Vec<_> = comments
            .get(&attachment.context)
            .into_iter()
            .flatten()
            .filter(|comment| attachment.timestamp.abs_diff(comment.timestamp) <= 2000)
            .filter(|comment| {
                attachment
                    .comment_reference
                    .as_ref()
                    .is_none_or(|reference| comment.comment_reference.as_ref() == Some(reference))
            })
            .collect();
        if candidates.len() == 1 {
            let comment = candidates[0];
            assignments.entry(comment.index).or_default().push((
                attachment,
                count,
                attachment.comment_reference.is_some(),
            ));
        }
    }
    assignments.into_iter().filter_map(|(comment_index, attachments)| {
        let comment = activities.iter().find(|activity| activity.index == comment_index)?;
        let attachment_count = attachments.iter().try_fold(0usize, |sum, (_, count, _)| sum.checked_add(*count))?;
        let mut indices: Vec<usize> = attachments.iter().map(|(attachment, _, _)| attachment.index).chain(std::iter::once(comment_index)).collect();
        indices.sort_unstable();
        let account_id = comment.context.account_id.clone();
        let has_mention = comment_kind(&items[comment_index], comment) == Some(true);
        Some(CorrelatedGroup {
            group: ActivityGroup {
                id: format!("jira-activity:{}", json!([account_id, comment.id])),
                account_id,
                comment_id: comment.id.into(),
                member_ids: indices.iter().map(|index| items[*index]["id"].as_str().unwrap().into()).collect(),
                attachment_count,
                has_mention,
            },
            indices,
            same_comment: attachments.iter().all(|(_, _, exact)| *exact),
            title: if has_mention {
                format!("{}님이 댓글에서 회원님을 언급하고 첨부파일 {attachment_count}개를 추가했습니다", comment.actor_name)
            } else {
                format!("{}님이 댓글과 첨부파일 {attachment_count}개를 추가했습니다", comment.actor_name)
            },
        })
    }).collect()
}

pub(crate) fn groups(items: &[Value]) -> Vec<ActivityGroup> {
    correlated_groups(items)
        .into_iter()
        .map(|group| group.group)
        .collect()
}

pub(crate) fn annotate(items: &[Value]) -> Vec<Value> {
    let mut output = items.to_vec();
    for item in &mut output {
        if let Some(object) = item.as_object_mut() {
            object.remove("jiraActivity");
        }
    }
    for correlated in correlated_groups(items) {
        let metadata = json!({
            "id":correlated.group.id,
            "correlation":if correlated.same_comment { "same-comment" } else { "proximity" },
            "attachmentCount":correlated.group.attachment_count,
            "hasMention":correlated.group.has_mention,
            "title":correlated.title,
        });
        for index in correlated.indices {
            output[index]["jiraActivity"] = metadata.clone();
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn comment(id: &str) -> Value {
        json!({"id":id,"accountId":"a","product":"jira","actorId":"writer-id","actorName":"Writer","title":"Writer님이 댓글을 추가했습니다","url":"https://team.example/browse/DEMO-1?focusedCommentId=10","timestamp":"2026-11-03T00:00:00Z","read":false,"commentBodyStatus":"pending"})
    }
    fn attachment(id: &str) -> Value {
        let mut item = comment(id);
        item["title"] = json!("Writer님이 첨부파일 항목을 변경했습니다");
        item["url"] = json!("https://team.example/browse/DEMO-1");
        item["timestamp"] = json!("2026-11-03T00:00:00.300Z");
        item["jiraAttachmentChange"] = json!({"addedCount":1});
        item["read"] = json!(true);
        item
    }
    #[test]
    fn annotates_pending_comment_and_multiple_additions_without_consuming_originals() {
        let mut second = attachment("b");
        second["jiraAttachmentChange"]["addedCount"] = json!(2);
        let items = vec![attachment("a"), comment("c"), second];
        let original = items.clone();
        let grouped = groups(&items);
        assert_eq!(grouped.len(), 1);
        assert_eq!(grouped[0].account_id, "a");
        assert_eq!(grouped[0].comment_id, "c");
        assert_eq!(grouped[0].member_ids, vec!["a", "c", "b"]);
        assert_eq!(grouped[0].attachment_count, 3);
        let annotated = annotate(&items);
        assert_eq!(items, original);
        for (index, row) in annotated.iter().enumerate() {
            assert_eq!(row["id"], items[index]["id"]);
            assert_eq!(row["read"], items[index]["read"]);
            assert_eq!(row["jiraActivity"]["id"], grouped[0].id);
            assert_eq!(row["jiraActivity"]["correlation"], "proximity");
            assert_eq!(row["jiraActivity"]["attachmentCount"], 3);
            assert_eq!(
                row["jiraActivity"]["title"],
                "Writer님이 댓글과 첨부파일 3개를 추가했습니다"
            );
        }
    }
    #[test]
    fn requires_unique_comment_and_unambiguous_notification_identity() {
        assert!(groups(&[comment("c"), comment("d"), attachment("a")]).is_empty());
        assert!(groups(&[comment("c"), comment("c"), attachment("a")]).is_empty());
        assert!(groups(&[comment("c"), attachment("a"), attachment("a")]).is_empty());
        assert!(groups(&[comment("same"), attachment("same")]).is_empty());
    }
    #[test]
    fn validates_account_actor_site_port_issue_and_addition_evidence() {
        let changes = [
            ("accountId", json!("other")),
            ("actorId", json!("other")),
            ("actorId", json!("")),
            ("product", json!("confluence")),
            ("url", json!("https://other.example/browse/DEMO-1")),
            ("url", json!("https://team.example:444/browse/DEMO-1")),
            ("url", json!("https://team.example/browse/DEMO-2")),
            ("url", json!("http://team.example/browse/DEMO-1")),
            (
                "url",
                json!("https://user:password@team.example/browse/DEMO-1"),
            ),
            ("url", json!("https://team.example/browse/DEMO-1/more")),
            ("jiraAttachmentChange", Value::Null),
            ("jiraAttachmentChange", json!({"addedCount":0})),
            ("jiraAttachmentChange", json!({"addedCount":1.5})),
        ];
        for (field, value) in changes {
            let mut row = attachment("a");
            row[field] = value;
            assert!(
                groups(&[comment("c"), row.clone()]).is_empty(),
                "{field}: {row}"
            );
        }
    }
    #[test]
    fn accepts_two_seconds_inclusive_but_rejects_later_and_invalid_timestamps() {
        let mut row = attachment("a");
        row["timestamp"] = json!("2026-11-03T00:00:02Z");
        assert_eq!(groups(&[comment("c"), row.clone()]).len(), 1);
        row["timestamp"] = json!("2026-11-02T23:59:58Z");
        assert_eq!(groups(&[comment("c"), row.clone()]).len(), 1);
        for timestamp in ["2026-11-03T00:00:02.001Z", "invalid"] {
            row["timestamp"] = json!(timestamp);
            assert!(groups(&[comment("c"), row.clone()]).is_empty());
        }
    }
    #[test]
    fn explicit_comment_references_never_fall_back_to_proximity() {
        let mut row = attachment("a");
        row["url"] = json!("https://team.example/browse/DEMO-1#comment-10");
        assert_eq!(
            annotate(&[comment("c"), row.clone()])[0]["jiraActivity"]["correlation"],
            "same-comment"
        );
        for suffix in [
            "?focusedCommentId=11",
            "#comment-11",
            "#comment",
            "#comment-bad",
            "?focusedCommentId=bad",
            "?focusedCommentId=",
            "?focusedCommentId=10&focusedCommentId=11",
            "?focusedCommentId=10#comment-11",
        ] {
            row["url"] = json!(format!("https://team.example/browse/DEMO-1{suffix}"));
            assert!(groups(&[comment("c"), row.clone()]).is_empty(), "{suffix}");
        }
    }
    #[test]
    fn exact_reference_can_disambiguate_comments_but_mixed_evidence_remains_proximity() {
        let mut other_comment = comment("other");
        other_comment["url"] = json!("https://team.example/browse/DEMO-1?focusedCommentId=11");
        let mut exact_attachment = attachment("exact");
        exact_attachment["url"] = json!("https://team.example:443/browse/DEMO-1#comment-10");
        let grouped = groups(&[comment("c"), other_comment, exact_attachment.clone()]);
        assert_eq!(grouped.len(), 1);
        assert_eq!(grouped[0].comment_id, "c");
        let rows = annotate(&[exact_attachment, comment("c"), attachment("inferred")]);
        assert_eq!(rows[0]["jiraActivity"]["correlation"], "proximity");
        assert_eq!(rows[0]["jiraActivity"]["attachmentCount"], 2);
    }
    #[test]
    fn only_original_comment_added_titles_qualify() {
        for title in [
            "Writer님이 댓글을 수정했습니다",
            "Writer님이 댓글에서 나를 언급했습니다",
            "Writer님이 커밋에서 이 티켓을 언급했습니다",
            "Writer님이 댓글을 추가했습니다: transformed",
        ] {
            let mut row = comment("c");
            row["title"] = json!(title);
            assert!(groups(&[row, attachment("a")]).is_empty(), "{title}");
        }
        for title in [
            "댓글을 추가했습니다",
            "Writer added a comment",
            "Writer commented on an issue",
        ] {
            let mut row = comment("c");
            row["title"] = json!(title);
            assert_eq!(groups(&[row, attachment("a")]).len(), 1, "{title}");
        }
    }
    #[test]
    fn recognizes_created_and_mentioned_comment_events_after_template_formatting() {
        for (event, mention) in [("created", false), ("mentioned", true)] {
            let mut row = comment("c");
            row["eventType"] = json!(event);
            row["title"] = json!("자동 댓글 템플릿 표시 문구");
            let group = groups(&[row.clone(), attachment("a")]).remove(0);
            assert_eq!(group.has_mention, mention);
            let annotated = annotate(&[row, attachment("a")]);
            assert_eq!(annotated[0]["jiraActivity"]["hasMention"], mention);
            assert_eq!(
                annotated[0]["jiraActivity"]["title"]
                    .as_str()
                    .unwrap()
                    .contains("언급"),
                mention
            );
        }
        for event in ["updated", "edited", "deleted"] {
            let mut row = comment("c");
            row["eventType"] = json!(event);
            assert!(groups(&[row, attachment("a")]).is_empty());
        }
        for url in [
            "https://team.example/browse/DEMO-1",
            "https://team.example/browse/DEMO-1?focusedCommentId=bad",
            "https://git.example/merge_requests/10",
        ] {
            let mut row = comment("c");
            row["eventType"] = json!("mentioned");
            row["url"] = json!(url);
            assert!(groups(&[row, attachment("a")]).is_empty());
        }
        let mut mr_template = comment("c");
        mr_template["title"] = json!("Writer님이 MR에서 이 티켓을 언급했습니다");
        mr_template["eventType"] = json!("comment");
        assert!(groups(&[mr_template, attachment("a")]).is_empty());
    }
    #[test]
    fn comment_title_without_valid_reference_cannot_turn_an_issue_event_into_a_comment() {
        for suffix in [
            "",
            "#comment",
            "#comment-bad",
            "?focusedCommentId=",
            "?focusedCommentId=bad",
        ] {
            for event in ["", "created", "mentioned"] {
                let mut row = comment("c");
                row["url"] = json!(format!("https://team.example/browse/DEMO-1{suffix}"));
                row["eventType"] = json!(event);
                assert!(
                    groups(&[row, attachment("a")]).is_empty(),
                    "{event} {suffix}"
                );
            }
        }
    }
    #[test]
    fn removes_stale_metadata_and_keeps_account_scoped_group_ids() {
        let mut old = comment("c");
        old["jiraActivity"] = json!({"id":"stale"});
        assert!(annotate(&[old])[0].get("jiraActivity").is_none());
        let first = groups(&[comment("c"), attachment("a")]).remove(0);
        let mut other_comment = comment("c");
        let mut other_attachment = attachment("a");
        other_comment["accountId"] = json!("b");
        other_attachment["accountId"] = json!("b");
        let second = groups(&[other_comment, other_attachment]).remove(0);
        assert_ne!(first.id, second.id);
    }
}
