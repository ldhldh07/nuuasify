use crate::workboard;
use serde_json::{json, Value};

pub(crate) const SETTING: &str = "desktopNotificationKinds";
const KINDS: [(&str, bool); 12] = [
    ("mentions", true),
    ("jiraAssignments", true),
    ("gitlabReviewRequests", true),
    ("jiraComments", false),
    ("jiraIssueChanges", false),
    ("gitlabReviewSubmissions", false),
    ("gitlabOther", false),
    ("confluenceActivity", false),
    ("figmaReplies", false),
    ("figmaReactions", false),
    ("orcaResults", false),
    ("other", false),
];

pub(crate) fn settings(existing: &Value, enable_all: bool) -> Value {
    Value::Object(
        KINDS
            .into_iter()
            .map(|(key, enabled)| {
                (
                    key.to_owned(),
                    json!(existing[key].as_bool().unwrap_or(enable_all || enabled)),
                )
            })
            .collect(),
    )
}

pub(crate) fn apply_settings(current: &mut Value, patch: &Value) -> Result<(), String> {
    let Some(values) = patch.as_object() else {
        return Err("배너 알림 설정을 확인해 주세요.".into());
    };
    for (key, value) in values {
        if current.get(key).is_none() || !value.is_boolean() {
            return Err("배너 알림 종류와 설정을 확인해 주세요.".into());
        }
        current[key] = value.clone();
    }
    Ok(())
}

fn kind(item: &Value) -> &'static str {
    let product = item["product"].as_str().unwrap_or_default();
    let event = item["eventType"].as_str().unwrap_or_default();
    match (product, event) {
        ("figma", "name_match") => "mentions",
        ("figma", "comment" | "reply") => "figmaReplies",
        ("figma", "reaction") => "figmaReactions",
        ("gitlab", "review_requested") => "gitlabReviewRequests",
        ("gitlab", "review_submitted") => "gitlabReviewSubmissions",
        ("jira" | "confluence" | "gitlab", _) if workboard::unread_mention(item) => "mentions",
        ("jira", _) => {
            let category = item["category"].as_str().unwrap_or_default();
            let has_word = |choices: &[&str]| {
                [event, category]
                    .into_iter()
                    .flat_map(|name| name.split(|c: char| !c.is_ascii_alphabetic()))
                    .any(|word| choices.iter().any(|known| known.eq_ignore_ascii_case(word)))
            };
            if has_word(&["assigned", "assign", "assignment"]) {
                "jiraAssignments"
            } else if has_word(&["comment", "commented", "comments"]) {
                "jiraComments"
            } else {
                "jiraIssueChanges"
            }
        }
        ("gitlab", _) => "gitlabOther",
        ("confluence", _) => "confluenceActivity",
        _ => "other",
    }
}

pub(crate) fn frame(event: &str, value: &Value, settings: &Value) -> Option<Value> {
    if settings["desktopNotifications"] != true {
        return None;
    }
    let kinds = &settings[SETTING];
    match event {
        "new-notifications" => {
            let items: Vec<_> = value
                .as_array()?
                .iter()
                .filter(|item| kinds[kind(item)] == true)
                .collect();
            (!items.is_empty()).then(|| json!({"event":"desktop-banner","value":items}))
        }
        "orca-result" if kinds["orcaResults"] == true => {
            Some(json!({"event":"orca-banner","value":value}))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_only_the_banner_payload_and_excludes_empty_banners() {
        let raw = json!([
            {"id":"comment","product":"jira","eventType":"jira-issue-comment","title":"mentioned in a commit"},
            {"id":"review","product":"gitlab","eventType":"review_requested"}
        ]);
        let settings = json!({"desktopNotifications":true,SETTING:settings(&Value::Null,false)});
        let delivered = frame("new-notifications", &raw, &settings).unwrap();
        assert_eq!(delivered["event"], "desktop-banner");
        let ids = |items: &Value| {
            json!(items
                .as_array()
                .unwrap()
                .iter()
                .map(|item| &item["id"])
                .collect::<Vec<_>>())
        };
        let actual = json!({"bannerIds":ids(&delivered["value"]),"inboxIds":ids(&raw)});
        assert_eq!(
            actual,
            json!({"bannerIds":["review"],"inboxIds":["comment","review"]})
        );
        assert!(frame("new-notifications", &json!([raw[0]]), &settings).is_none());
        println!("BANNER_QA mixed {actual}");
    }

    #[test]
    fn classification_uses_each_rows_structured_metadata() {
        for (product, event, category, expected) in [
            ("jira", "jira-issue-assigned", "", "jiraAssignments"),
            ("jira", "jira-issue-comment", "watching", "jiraComments"),
            ("jira", "updated", "", "jiraIssueChanges"),
            ("jira", "jira-comment-mention", "", "mentions"),
            ("confluence", "comment", "mentioned", "mentions"),
            ("confluence", "updated", "", "confluenceActivity"),
            ("gitlab", "directly_addressed", "", "mentions"),
            ("gitlab", "review_requested", "", "gitlabReviewRequests"),
            ("gitlab", "review_submitted", "", "gitlabReviewSubmissions"),
            ("gitlab", "assigned", "", "gitlabOther"),
            ("figma", "name_match", "", "mentions"),
            ("figma", "reply", "", "figmaReplies"),
            ("figma", "reaction", "", "figmaReactions"),
            ("other", "", "", "other"),
        ] {
            let item = json!({"product":product,"eventType":event,"category":category,
                "title":"mention","jiraActivity":{"hasMention":true}});
            assert_eq!(kind(&item), expected, "{item}");
        }
    }

    #[test]
    fn orca_uses_the_existing_master_and_its_own_preference() {
        let mut preferences =
            json!({"desktopNotifications":true,SETTING:settings(&Value::Null,false)});
        let result = json!({"outcome":"completed"});
        assert!(frame("orca-result", &result, &preferences).is_none());
        preferences[SETTING]["orcaResults"] = json!(true);
        assert_eq!(
            frame("orca-result", &result, &preferences).unwrap()["value"],
            result
        );
        preferences["desktopNotifications"] = json!(false);
        assert!(frame("orca-result", &result, &preferences).is_none());
    }
}
