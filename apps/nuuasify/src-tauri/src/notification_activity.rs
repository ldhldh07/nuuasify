//! Correlates concurrent Jira activities without changing their original identity.
use crate::notification_model::{timestamp, valid_issue_key};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::OnceLock,
};
use unicode_normalization::UnicodeNormalization;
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
    if item.get("commentRuleId").is_some() {
        return None;
    }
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

fn unique_activities(items: &[Value]) -> Vec<Activity<'_>> {
    let mut identities = HashMap::new();
    for item in items {
        if let (Some(account), Some(id)) = (nonempty(item, "accountId"), nonempty(item, "id")) {
            *identities.entry((account, id)).or_insert(0usize) += 1;
        }
    }
    items
        .iter()
        .enumerate()
        .filter_map(|(index, item)| activity(item, index))
        .filter(|activity| {
            identities.get(&(activity.context.account_id.as_str(), activity.id)) == Some(&1)
        })
        .collect()
}

fn correlated_groups(items: &[Value]) -> Vec<CorrelatedGroup> {
    let activities = unique_activities(items);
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

#[derive(Clone, Copy)]
enum WindowActivity {
    Comment { mention: bool },
    Update,
}

fn window_activity(item: &Value, activity: &Activity<'_>) -> Option<WindowActivity> {
    // A rule can display a body actor while the provider identity belongs to a bot.
    if item.get("commentRuleId").is_some() {
        return None;
    }
    let event_type = item["eventType"]
        .as_str()
        .unwrap_or("")
        .to_ascii_lowercase();
    let event = event_type
        .rsplit(|character: char| !character.is_ascii_alphanumeric())
        .find(|part| !part.is_empty())
        .unwrap_or("");
    let addition = item["jiraAttachmentChange"]["addedCount"]
        .as_u64()
        .is_some_and(|count| count > 0);
    if activity.comment_reference.is_some()
        && ["updated", "edited", "deleted"].contains(&event)
        && !addition
    {
        return None;
    }
    if item["jiraChanges"]
        .as_array()
        .is_some_and(|changes| !changes.is_empty())
        || addition
    {
        return Some(WindowActivity::Update);
    }
    if let Some(mention) = comment_kind(item, activity) {
        return Some(WindowActivity::Comment { mention });
    }
    let title = item["title"].as_str().unwrap_or("").to_ascii_lowercase();
    (activity.comment_reference.is_none()
        && event == "updated"
        && !event_type.contains("comment")
        && !["comment", "댓글", "코멘트"]
            .iter()
            .any(|word| title.contains(word)))
    .then_some(WindowActivity::Update)
}

fn change_priority(field_id: &str, label: &str) -> u8 {
    let lower = label.to_lowercase();
    if ["qa", "검수", "테스트"]
        .iter()
        .any(|word| lower.contains(word))
    {
        0
    } else if field_id == "status" || label == "상태" {
        1
    } else {
        2
    }
}

fn window_metadata(window: &[(&Activity<'_>, WindowActivity)], items: &[Value]) -> Value {
    let anchor = window[0].0;
    let mut transitions = Vec::new();
    let mut comments = 0usize;
    let mut has_mention = false;
    let mut attachment_count = 0usize;
    let mut unknown_updates = 0usize;
    for (activity, kind) in window {
        let item = &items[activity.index];
        if let WindowActivity::Comment { mention } = kind {
            comments += 1;
            has_mention |= mention;
        }
        let additions = item["jiraAttachmentChange"]["addedCount"]
            .as_u64()
            .and_then(|count| usize::try_from(count).ok())
            .unwrap_or(0);
        attachment_count = attachment_count.saturating_add(additions);
        let changes = item["jiraChanges"].as_array();
        if matches!(kind, WindowActivity::Update)
            && additions == 0
            && changes.is_none_or(Vec::is_empty)
        {
            unknown_updates += 1;
        }
        for change in changes.into_iter().flatten() {
            let Some(label) = nonempty(change, "field") else {
                continue;
            };
            let field_id = change["fieldId"].as_str().unwrap_or("");
            let before = change["from"].as_str().unwrap_or("");
            let after = change["to"].as_str().unwrap_or("");
            let summary = if before.is_empty() && after.is_empty() {
                format!("{label} 수정")
            } else {
                format!(
                    "{label}: {} → {}",
                    if before.is_empty() { "없음" } else { before },
                    if after.is_empty() { "없음" } else { after }
                )
            };
            transitions.push((change_priority(field_id, label), label.to_owned(), summary));
        }
    }
    transitions.sort_by_key(|(priority, _, _)| *priority);
    let mut seen = HashSet::new();
    transitions.retain(|(_, _, summary)| seen.insert(summary.clone()));
    let mut summary: Vec<String> = transitions
        .iter()
        .take(6)
        .map(|(_, _, summary)| summary.clone())
        .collect();
    if transitions.len() > 6 {
        summary.push(format!("외 {}개 변경", transitions.len() - 6));
    }
    if unknown_updates > 0 {
        summary.push(format!("티켓 변경 {unknown_updates}건"));
    }
    if comments > 0 {
        summary.push(if has_mention {
            format!("댓글 {comments}개, 회원님 언급 포함")
        } else {
            format!("댓글 {comments}개 추가")
        });
    }
    if attachment_count > 0 {
        summary.push(format!("첨부파일 {attachment_count}개 추가"));
    }
    let mut labels = Vec::new();
    let mut fields = HashSet::new();
    for (_, field, _) in &transitions {
        if fields.insert(field.clone()) {
            labels.push(field.clone());
        }
    }
    if unknown_updates > 0 {
        labels.push("티켓".into());
    }
    if comments > 0 {
        labels.push(
            if has_mention {
                "댓글 멘션"
            } else {
                "댓글"
            }
            .into(),
        );
    }
    if attachment_count > 0 && !fields.contains("첨부파일") {
        labels.push("첨부파일".into());
    }
    let mut title_fields = labels
        .iter()
        .take(4)
        .cloned()
        .collect::<Vec<_>>()
        .join(", ");
    if labels.len() > 4 {
        title_fields.push_str(&format!(" 외 {}개", labels.len() - 4));
    }
    json!({
        "id":format!("jira-activity-window:{}", json!([anchor.context.account_id, anchor.id])),
        "correlation":"activity-window",
        "title":format!("{}님이 {} 항목을 변경했습니다", anchor.actor_name, title_fields),
        "summary":summary,
        "attachmentCount":attachment_count,
        "hasMention":has_mention,
        "changeCount":window.len(),
    })
}

fn annotate_windows(items: &[Value], output: &mut [Value]) {
    let activities = unique_activities(items);
    let mut candidates = activities
        .iter()
        .filter_map(|activity| {
            window_activity(&items[activity.index], activity).map(|kind| (activity, kind))
        })
        .collect::<Vec<_>>();
    candidates.sort_by(|(left, _), (right, _)| {
        left.timestamp
            .cmp(&right.timestamp)
            .then_with(|| left.id.cmp(right.id))
    });
    let mut latest: HashMap<&ActivityContext, usize> = HashMap::new();
    let mut windows: Vec<Vec<(&Activity<'_>, WindowActivity)>> = Vec::new();
    for (activity, kind) in candidates {
        if let Some(index) = latest.get(&activity.context).copied() {
            if activity.timestamp.abs_diff(windows[index][0].0.timestamp) <= 5000 {
                windows[index].push((activity, kind));
                continue;
            }
        }
        latest.insert(&activity.context, windows.len());
        windows.push(vec![(activity, kind)]);
    }
    let mut strict_members: HashMap<String, Vec<usize>> = HashMap::new();
    for (index, item) in output.iter().enumerate() {
        if let Some(id) = nonempty(&item["jiraActivity"], "id") {
            strict_members.entry(id.into()).or_default().push(index);
        }
    }
    for mut window in windows {
        let indices: HashSet<usize> = window.iter().map(|(activity, _)| activity.index).collect();
        // A narrower activity window cannot take just one side of a proven pair.
        window.retain(|(activity, _)| {
            nonempty(&output[activity.index]["jiraActivity"], "id")
                .and_then(|id| strict_members.get(id))
                .is_none_or(|members| members.iter().all(|index| indices.contains(index)))
        });
        if window.len() < 2
            || !window
                .iter()
                .any(|(_, kind)| matches!(kind, WindowActivity::Update))
        {
            continue;
        }
        let strict_id = nonempty(&output[window[0].0.index]["jiraActivity"], "id");
        // Keep the existing exact/proximity comment+addition contract intact.
        if strict_id.is_some_and(|id| {
            window
                .iter()
                .all(|(activity, _)| output[activity.index]["jiraActivity"]["id"] == id)
        }) {
            continue;
        }
        let metadata = window_metadata(&window, items);
        for (activity, _) in window {
            output[activity.index]["jiraActivity"] = metadata.clone();
        }
    }
}

#[derive(Hash, PartialEq, Eq)]
struct TemplateContext {
    account_id: String,
    hostname: String,
    port: u16,
    issue: String,
    actor: String,
    rule_id: String,
    title: String,
}

fn template_context(item: &Value) -> Option<TemplateContext> {
    if item["product"] != "jira" {
        return None;
    }
    let event = item["eventType"]
        .as_str()
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(
        event
            .rsplit(|c: char| !c.is_ascii_alphanumeric())
            .find(|part| !part.is_empty()),
        Some("updated" | "edited" | "deleted")
    ) {
        return None;
    }
    let url = Url::parse(nonempty(item, "url")?).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let issue = url.path().strip_prefix("/browse/")?;
    let issue = issue.strip_suffix('/').unwrap_or(issue);
    if !valid_issue_key(issue) || comment_reference(&url).is_none() {
        return None;
    }
    Some(TemplateContext {
        account_id: nonempty(item, "accountId")?.into(),
        hostname: url.host_str()?.into(),
        port: url.port_or_known_default()?,
        issue: issue.into(),
        actor: nonempty(item, "commentRuleActor")?.trim().nfc().collect(),
        rule_id: nonempty(item, "commentRuleId")?.into(),
        title: nonempty(item, "title")?.nfc().collect(),
    })
}

fn annotate_template_windows(items: &[Value], output: &mut [Value]) {
    const TEMPLATE_WINDOW_MS: u64 = 30_000;
    let mut identities = HashMap::new();
    for item in items {
        if let (Some(account), Some(id)) = (nonempty(item, "accountId"), nonempty(item, "id")) {
            *identities.entry((account, id)).or_insert(0usize) += 1;
        }
    }
    let mut candidates: Vec<_> = items
        .iter()
        .enumerate()
        .filter_map(|(index, item)| {
            let id = nonempty(item, "id")?;
            let context = template_context(item)?;
            (identities.get(&(context.account_id.as_str(), id)) == Some(&1)).then_some((
                index,
                id,
                timestamp(&item["timestamp"])?,
                context,
            ))
        })
        .collect();
    candidates.sort_by(|left, right| left.2.cmp(&right.2).then_with(|| left.1.cmp(right.1)));
    let mut latest: HashMap<TemplateContext, usize> = HashMap::new();
    let mut windows: Vec<(i64, Vec<usize>)> = Vec::new();
    for (index, _, timestamp, context) in candidates {
        if let Some(&window) = latest.get(&context) {
            let (start, members) = &mut windows[window];
            if timestamp.abs_diff(*start) <= TEMPLATE_WINDOW_MS {
                members.push(index);
                continue;
            }
        }
        latest.insert(context, windows.len());
        windows.push((timestamp, vec![index]));
    }
    for (_, members) in windows.into_iter().filter(|(_, members)| members.len() > 1) {
        let anchor = &items[members[0]];
        let metadata = json!({
            "id":format!("jira-template-window:{}",json!([anchor["accountId"],anchor["id"]])),
            "correlation":"template-window",
            "actorName":anchor["commentRuleActor"].as_str().unwrap().trim().nfc().collect::<String>(),
            "title":format!("{} ({}개)",anchor["title"].as_str().unwrap(),members.len()),
            "changeCount":members.len(),
        });
        for index in members {
            output[index]["jiraActivity"] = metadata.clone();
        }
    }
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
    annotate_windows(items, &mut output);
    annotate_template_windows(items, &mut output);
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
    fn update(id: &str, milliseconds: i64, field: &str, label: &str) -> Value {
        let mut item = attachment(id);
        item.as_object_mut().unwrap().remove("jiraAttachmentChange");
        item["eventType"] = json!("jira-issue-updated");
        item["timestamp"] = json!(format!(
            "2026-11-03T00:00:{:02}.{:03}Z",
            milliseconds / 1000,
            milliseconds % 1000
        ));
        item["jiraChanges"] =
            json!([{"fieldId":field,"field":label,"from":"확인 전","to":"확인 완료"}]);
        item
    }
    fn template(id: &str, seconds: u64, actor: &str, rule: &str) -> Value {
        json!({"id":id,"accountId":"a","product":"jira","actorId":"integration-bot","actorName":"Integration Bot","commentRuleActor":actor,"commentRuleId":rule,"title":"자동 댓글 표시 문구","url":format!("https://team.example/browse/DEMO-1?focusedCommentId={id}"),"timestamp":format!("2026-11-03T00:00:{seconds:02}Z"),"eventType":"created","read":false})
    }
    #[test]
    fn template_mentions_group_at_fixed_thirty_second_boundary_without_mutating_sources() {
        let items = vec![
            template("1", 0, "Writer", "gitlab-commit"),
            template("2", 25, "Writer", "gitlab-commit"),
            template("3", 30, "Writer", "gitlab-commit"),
            template("4", 31, "Writer", "gitlab-commit"),
            template("5", 50, "Writer", "gitlab-commit"),
        ];
        let original = items.clone();
        let annotated = annotate(&items);
        assert_eq!(items, original);
        let first = &annotated[0]["jiraActivity"];
        assert_eq!(first["correlation"], "template-window");
        assert_eq!(first["actorName"], "Writer");
        assert_eq!(first["title"], "자동 댓글 표시 문구 (3개)");
        assert_eq!(first["changeCount"], 3);
        assert_eq!(annotated[1]["jiraActivity"], *first);
        assert_eq!(annotated[2]["jiraActivity"], *first);
        assert_ne!(annotated[3]["jiraActivity"]["id"], first["id"]);
        assert_eq!(annotated[3]["jiraActivity"], annotated[4]["jiraActivity"]);
        for (source, output) in items.iter().zip(&annotated) {
            let mut original_fields = output.clone();
            original_fields
                .as_object_mut()
                .unwrap()
                .remove("jiraActivity");
            assert_eq!(*source, original_fields);
        }
        assert!(annotate(&[items[0].clone(), items[3].clone()])
            .iter()
            .all(|row| row.get("jiraActivity").is_none()));
    }
    #[test]
    fn template_mentions_keep_body_actor_and_account_site_ticket_rule_boundaries() {
        let first = template("1", 0, "Writer", "gitlab-commit");
        for (field, value) in [
            ("commentRuleActor", json!("Other Writer")),
            ("commentRuleActor", json!("")),
            ("commentRuleActor", Value::Null),
            ("commentRuleId", json!("gitlab-merge-request")),
            ("accountId", json!("other")),
            ("title", json!("다른 사용자 지정 표시 문구")),
            (
                "url",
                json!("https://other.example/browse/DEMO-1?focusedCommentId=2"),
            ),
            (
                "url",
                json!("https://team.example:444/browse/DEMO-1?focusedCommentId=2"),
            ),
            (
                "url",
                json!("https://team.example/browse/DEMO-2?focusedCommentId=2"),
            ),
            (
                "url",
                json!("http://team.example/browse/DEMO-1?focusedCommentId=2"),
            ),
            (
                "url",
                json!("https://user:password@team.example/browse/DEMO-1?focusedCommentId=2"),
            ),
            ("timestamp", json!("invalid")),
            ("eventType", json!("updated")),
            ("eventType", json!("deleted")),
        ] {
            let mut second = template("2", 1, "Writer", "gitlab-commit");
            second[field] = value;
            assert!(
                annotate(&[first.clone(), second])
                    .iter()
                    .all(|row| row.get("jiraActivity").is_none()),
                "{field}"
            );
        }
        let mut second = template("2", 1, "Writer", "gitlab-commit");
        second["actorId"] = json!("another-integration-bot");
        second["actorName"] = json!("Another Bot");
        assert_eq!(
            annotate(&[first.clone(), second])[0]["jiraActivity"]["changeCount"],
            2
        );
        assert!(annotate(&[first.clone(), first])
            .iter()
            .all(|row| row.get("jiraActivity").is_none()));
        for rule in ["gitlab-commit", "gitlab-merge-request"] {
            let rows = annotate(&[template("1", 0, "가", rule), template("2", 1, "가", rule)]);
            assert_eq!(rows[0]["jiraActivity"]["actorName"], "가");
            assert_eq!(rows[0]["jiraActivity"], rows[1]["jiraActivity"]);
        }
    }
    #[test]
    fn template_mentions_never_steal_or_leave_half_a_comment_attachment_pair() {
        let first = template("1", 0, "Writer", "gitlab-commit");
        let mut file = attachment("file");
        file["actorId"] = first["actorId"].clone();
        file["actorName"] = first["actorName"].clone();
        let rows = annotate(&[first, template("2", 1, "Writer", "gitlab-commit"), file]);
        assert_eq!(rows[0]["jiraActivity"], rows[1]["jiraActivity"]);
        assert_eq!(rows[0]["jiraActivity"]["correlation"], "template-window");
        assert!(rows[2].get("jiraActivity").is_none());
    }
    #[test]
    fn groups_qa_status_comment_and_attachment_as_one_visible_activity() {
        let mut mention = comment("c");
        mention["eventType"] = json!("mentioned");
        let items = vec![
            mention,
            attachment("a"),
            update("qa", 1000, "customfield_10000", "QA 상태"),
            update("status", 2000, "status", "상태"),
        ];
        let original = items.clone();
        let annotated = annotate(&items);
        let activity = &annotated[0]["jiraActivity"];
        assert_eq!(activity["correlation"], "activity-window");
        assert_eq!(activity["hasMention"], true);
        assert_eq!(activity["attachmentCount"], 1);
        assert_eq!(activity["changeCount"], 4);
        for label in ["QA 상태", "상태", "댓글", "첨부파일"] {
            assert!(activity["title"].as_str().unwrap().contains(label));
        }
        let summary = activity["summary"].as_array().unwrap();
        assert_eq!(summary[0], "QA 상태: 확인 전 → 확인 완료");
        assert_eq!(summary[1], "상태: 확인 전 → 확인 완료");
        assert!(summary
            .iter()
            .any(|line| line.as_str().unwrap().contains("언급")));
        for (row, source) in annotated.iter().zip(&items) {
            assert_eq!(row["jiraActivity"], *activity);
            for key in ["id", "read", "url", "description"] {
                assert_eq!(row[key], source[key]);
            }
        }
        assert_eq!(items, original);
        assert_eq!(
            groups(&items).len(),
            1,
            "hydration grouping remains the existing strict pair"
        );
    }
    #[test]
    fn general_window_is_fixed_at_first_activity_and_includes_exact_boundary() {
        let first = update("first", 0, "status", "상태");
        assert_eq!(
            annotate(&[first.clone(), update("edge", 5000, "priority", "우선순위")])[0]
                ["jiraActivity"]["correlation"],
            "activity-window"
        );
        assert!(
            annotate(&[first.clone(), update("late", 5001, "priority", "우선순위")])[0]
                .get("jiraActivity")
                .is_none()
        );
        let rows = annotate(&[
            first,
            update("middle", 4000, "priority", "우선순위"),
            update("last", 8000, "status", "상태"),
        ]);
        assert_eq!(rows[0]["jiraActivity"], rows[1]["jiraActivity"]);
        assert!(
            rows[2].get("jiraActivity").is_none(),
            "the middle event cannot extend the first window"
        );
    }
    #[test]
    fn general_window_keeps_a_strict_pair_atomic_when_it_crosses_the_boundary() {
        let mut late_comment = comment("comment");
        late_comment["timestamp"] = json!("2026-11-03T00:00:04.500Z");
        let mut late_attachment = attachment("attachment");
        late_attachment["timestamp"] = json!("2026-11-03T00:00:06Z");
        let initial = update("status", 0, "status", "상태");
        let rows = annotate(&[
            initial.clone(),
            late_comment.clone(),
            late_attachment.clone(),
        ]);
        assert!(rows[0].get("jiraActivity").is_none());
        assert_eq!(rows[1]["jiraActivity"], rows[2]["jiraActivity"]);
        assert_eq!(rows[1]["jiraActivity"]["correlation"], "proximity");
        let rows = annotate(&[
            initial,
            update("qa", 1000, "customfield_qa", "QA 상태"),
            late_comment,
            late_attachment,
        ]);
        assert_eq!(rows[0]["jiraActivity"], rows[1]["jiraActivity"]);
        assert_eq!(rows[0]["jiraActivity"]["changeCount"], 2);
        assert_eq!(rows[2]["jiraActivity"], rows[3]["jiraActivity"]);
        assert_eq!(rows[2]["jiraActivity"]["correlation"], "proximity");
        assert_ne!(rows[0]["jiraActivity"]["id"], rows[2]["jiraActivity"]["id"]);
        let pair_id = &rows[2]["jiraActivity"]["id"];
        assert_eq!(
            rows.iter()
                .filter(|row| &row["jiraActivity"]["id"] == pair_id)
                .map(|row| row["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["comment", "attachment"]
        );
    }
    #[test]
    fn comment_only_windows_leave_legacy_thirty_second_bundles_unannotated() {
        let first = comment("first");
        let mut second = comment("second");
        second["timestamp"] = json!("2026-11-03T00:00:01Z");
        let mut later = comment("later");
        later["timestamp"] = json!("2026-11-03T00:00:10Z");
        let rows = annotate(&[first, second, later]);
        assert!(
            rows.iter().all(|row| row.get("jiraActivity").is_none()),
            "a five-second subset must not fracture the existing comment-only bundle"
        );
    }
    #[test]
    fn general_window_identity_and_summary_are_deterministic_across_order_and_later_arrival() {
        let first = update("first", 0, "status", "상태");
        let second = update("second", 1000, "customfield_qa", "QA 상태");
        let ordered = annotate(&[first.clone(), second.clone()]);
        let shuffled = annotate(&[second.clone(), first.clone()]);
        assert_eq!(ordered[0]["jiraActivity"], shuffled[0]["jiraActivity"]);
        let later = annotate(&[second, update("later", 3000, "priority", "우선순위"), first]);
        assert_eq!(
            later[0]["jiraActivity"]["id"],
            ordered[0]["jiraActivity"]["id"]
        );
        assert!(
            groups(&later).is_empty(),
            "general issue changes never enter comment hydration deferral"
        );
    }
    #[test]
    fn general_windows_require_real_identity_scope_and_unique_provider_ids() {
        let first = update("first", 0, "status", "상태");
        for (key, value) in [
            ("accountId", json!("other")),
            ("actorId", json!("other")),
            ("actorId", json!("")),
            ("actorId", json!(null)),
            ("product", json!("confluence")),
            ("url", json!("https://other.example/browse/DEMO-1")),
            ("url", json!("https://team.example:444/browse/DEMO-1")),
            ("url", json!("https://team.example/browse/DEMO-2")),
            ("url", json!("http://team.example/browse/DEMO-1")),
            ("url", json!("https://user@team.example/browse/DEMO-1")),
            ("timestamp", json!("invalid")),
        ] {
            let mut second = update("second", 1000, "priority", "우선순위");
            second[key] = value;
            assert!(
                annotate(&[first.clone(), second])[0]
                    .get("jiraActivity")
                    .is_none(),
                "{key}"
            );
        }
        assert!(annotate(&[
            first.clone(),
            first,
            update("second", 1000, "priority", "우선순위")
        ])
        .iter()
        .all(|row| row.get("jiraActivity").is_none()));
    }
    #[test]
    fn general_group_excludes_templates_edits_and_malformed_comment_references() {
        let updated = update("updated", 1000, "status", "상태");
        let mut templated = comment("template");
        templated["commentRuleId"] = json!("gitlab-commit");
        templated["eventType"] = json!("created");
        for row in [
            templated,
            {
                let mut row = comment("edited");
                row["eventType"] = json!("updated");
                row
            },
            {
                let mut row = comment("deleted");
                row["eventType"] = json!("deleted");
                row["jiraChanges"] = updated["jiraChanges"].clone();
                row
            },
            {
                let mut row = comment("bad");
                row["url"] = json!("https://team.example/browse/DEMO-1?focusedCommentId=bad");
                row
            },
        ] {
            assert!(annotate(&[updated.clone(), row])
                .iter()
                .all(|row| row.get("jiraActivity").is_none()));
        }
    }
    #[test]
    fn unresolved_updates_and_multiple_comments_group_without_waiting_or_fabricating_fields() {
        let mut unresolved = update("update", 1000, "status", "상태");
        unresolved.as_object_mut().unwrap().remove("jiraChanges");
        let mut second_comment = comment("second");
        second_comment["url"] = json!("https://team.example/browse/DEMO-1?focusedCommentId=11");
        second_comment["timestamp"] = json!("2026-11-03T00:00:03Z");
        let items = [comment("first"), unresolved, second_comment];
        let annotated = annotate(&items);
        let metadata = &annotated[0]["jiraActivity"];
        assert_eq!(metadata["changeCount"], 3);
        assert_eq!(metadata["attachmentCount"], 0);
        assert_eq!(
            metadata["summary"],
            json!(["티켓 변경 1건", "댓글 2개 추가"])
        );
        assert_eq!(annotated[0]["commentBodyStatus"], "pending");
        assert_eq!(annotated[2]["commentBodyStatus"], "pending");
        assert!(groups(&items).is_empty());
    }
    #[test]
    fn equal_timestamps_use_provider_identity_to_choose_a_stable_anchor() {
        let left = update("b", 0, "status", "상태");
        let right = update("a", 0, "priority", "우선순위");
        let first = annotate(&[left.clone(), right.clone()]);
        let second = annotate(&[right, left]);
        assert_eq!(first[0]["jiraActivity"], second[0]["jiraActivity"]);
        assert_eq!(
            first[0]["jiraActivity"]["id"],
            "jira-activity-window:[\"a\",\"a\"]"
        );
    }
    #[test]
    fn general_summary_keeps_transitions_bounded_and_never_calls_attachment_removal_an_addition() {
        let mut many = update("many", 0, "status", "상태");
        let mut changes: Vec<Value> = (0..9).map(|i| json!({"fieldId":format!("customfield_{i}"),"field":format!("기타 {i}"),"from":"전","to":"후"})).collect();
        changes.push(json!({"fieldId":"attachment","field":"첨부파일","from":"old.png","to":""}));
        changes.push(json!({"fieldId":"status","field":"상태","from":"진행 중","to":"완료"}));
        changes.push(
            json!({"fieldId":"customfield_qa","field":"QA 결과","from":"확인 전","to":"통과"}),
        );
        many["jiraChanges"] = json!(changes);
        let rows = annotate(&[many, comment("comment")]);
        let metadata = &rows[0]["jiraActivity"];
        let summary = metadata["summary"].as_array().unwrap();
        assert_eq!(summary[0], "QA 결과: 확인 전 → 통과");
        assert_eq!(summary[1], "상태: 진행 중 → 완료");
        assert!(summary.len() <= 9);
        assert!(summary
            .iter()
            .any(|line| line.as_str().unwrap().starts_with("외 ")));
        assert_eq!(metadata["attachmentCount"], 0);
        assert!(!metadata["title"]
            .as_str()
            .unwrap()
            .contains("첨부파일 추가"));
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
