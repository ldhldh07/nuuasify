use super::{text, Method, ProviderError, Providers};
use crate::{notification_model, service_models::FigmaFileIssue};
use regex::{Regex, RegexBuilder};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::OnceLock,
};
use unicode_normalization::UnicodeNormalization;
use url::Url;

mod reactions;

pub(crate) const API: &str = "https://api.figma.com";
pub(crate) const MAX_FILES: usize = 5;
pub(crate) const MAX_FILE_KEY_LEN: usize = 64;
pub(crate) const RETENTION_MS: u64 = 30 * 24 * 60 * 60 * 1_000;

pub(super) fn api_origin() -> &'static Url {
    static API_URL: OnceLock<Url> = OnceLock::new();
    API_URL.get_or_init(|| Url::parse(API).expect("static Figma API URL"))
}

fn addressable_file_keys(account: &Value) -> Result<Vec<&str>, ProviderError> {
    let invalid =
        || ProviderError::new("알림을 받을 Figma 파일 링크를 1개에서 5개까지 입력해 주세요.");
    let values = account["figmaFiles"].as_array().ok_or_else(invalid)?;
    if values.is_empty() || values.len() > MAX_FILES {
        return Err(invalid());
    }
    values
        .iter()
        .map(|value| {
            value
                .as_str()
                .filter(|key| {
                    !key.is_empty()
                        && key.len() <= MAX_FILE_KEY_LEN
                        && key.bytes().all(|byte| byte.is_ascii_alphanumeric())
                })
                .ok_or_else(invalid)
        })
        .collect()
}

impl Providers {
    fn figma_get(&self, account: &Value, path: &str) -> Result<Value, ProviderError> {
        self.request(account, path, Method::GET, None, Some(API), 5_000)
            .map_err(|mut error| {
                error.message = match error.status {
                    Some(401 | 403) => "Figma 토큰과 권한을 확인해 주세요. 토큰에 현재 사용자와 파일 댓글 읽기 권한이 필요해요.".into(),
                    Some(404) => "Figma 파일을 열 수 없어요. 등록한 링크와 계정의 파일 접근 권한을 확인해 주세요.".into(),
                    _ => error.message,
                };
                error
            })
    }

    fn figma_comments(&self, account: &Value, file_key: &str) -> Result<Vec<Value>, ProviderError> {
        let mut response = self.figma_get(
            account,
            &format!("/v1/files/{file_key}/comments?as_md=true"),
        )?;
        let Some(Value::Array(comments)) = response.get_mut("comments").map(Value::take) else {
            return Err(ProviderError::new("Figma 댓글 응답 형식이 예상과 달라요."));
        };
        Ok(comments)
    }

    pub(super) fn figma_profile(&self, account: &Value) -> Result<Value, ProviderError> {
        let file_keys = addressable_file_keys(account)?;
        let user = self.figma_get(account, "/v1/me")?;
        let user_id = text(&user, "id");
        if user_id.is_empty() {
            return Err(ProviderError::new("Figma 계정 정보를 확인하지 못했어요."));
        }
        if text(account, "id").is_empty() {
            for key in file_keys {
                self.figma_comments(account, key)?;
            }
        }
        let name = text(&user, "handle").trim();
        Ok(json!({"userId":user_id,"name":if name.is_empty() { "Figma" } else { name }}))
    }

    pub(super) fn verify_figma_comment_access(&self, account: &Value) -> Result<(), ProviderError> {
        for key in addressable_file_keys(account)? {
            let result = match self.fixture("figma-token-check", account, json!({"fileKey":key})) {
                Some(result) => result.map(|_| ()),
                None => self.figma_comments(account, key).map(|_| ()),
            };
            match result {
                Ok(()) => return Ok(()),
                Err(error)
                    if matches!(error.status, Some(403 | 404))
                        && error.retry_after_ms.is_none() => {}
                Err(error) => return Err(error),
            }
        }
        Err(ProviderError::new(
            "등록된 Figma 파일의 댓글을 읽을 수 없어요. 토큰의 file_comments:read 범위와 파일 접근 권한을 확인해 주세요.",
        ))
    }

    pub(super) fn figma_notifications(
        &self,
        account: &Value,
        options: &Value,
    ) -> Result<Value, ProviderError> {
        let user_id = text(account, "userId");
        if user_id.is_empty() {
            return Err(ProviderError::new("Figma 계정 정보를 확인하지 못했어요."));
        }
        let oldest = self
            .current_time()
            .saturating_sub(RETENTION_MS)
            .max(account["figmaConnectedAt"].as_u64().unwrap_or_default());
        let all_comments = options["figmaAllComments"] == true;
        let names =
            comment_name_pattern(text(account, "name"), text(options, "figmaCommentAliases"));
        let mut items = Vec::new();
        let mut issues = BTreeMap::new();
        for key in addressable_file_keys(account)? {
            let oldest = oldest.max(
                account["figmaFileAddedAt"][key]
                    .as_u64()
                    .unwrap_or_default(),
            );
            let comments = match self.figma_comments(account, key) {
                Ok(comments) => comments,
                Err(error) => {
                    let issue = match error.status {
                        Some(403) if error.retry_after_ms.is_none() => FigmaFileIssue::Forbidden,
                        Some(404) if error.retry_after_ms.is_none() => FigmaFileIssue::NotFound,
                        _ => return Err(error),
                    };
                    issues.insert(key, issue);
                    continue;
                }
            };
            items.extend(relevant_comments(
                &comments,
                key,
                text(account, "id"),
                user_id,
                oldest,
                all_comments,
                names.as_ref(),
            ));
            items.extend(reactions::relevant_reactions(
                &comments,
                key,
                text(account, "id"),
                user_id,
                oldest,
            ));
        }
        Ok(json!({"items":items,"truncated":false,"continuation":null,"figmaFileIssues":issues}))
    }
}

fn participation_time<'a>(comments: &'a [Value], user_id: &str) -> HashMap<&'a str, u64> {
    let mut threads = HashMap::<&str, u64>::new();
    for comment in comments
        .iter()
        .filter(|comment| text(&comment["user"], "id") == user_id)
    {
        let parent = text(comment, "parent_id");
        let thread = if parent.is_empty() {
            text(comment, "id")
        } else {
            parent
        };
        if let Some(created) = comment_timestamp(comment) {
            threads
                .entry(thread)
                .and_modify(|earliest| *earliest = (*earliest).min(created))
                .or_insert(created);
        }
    }
    threads
}

fn comment_timestamp(comment: &Value) -> Option<u64> {
    u64::try_from(notification_model::timestamp(&comment["created_at"])?).ok()
}

fn actor_name(user: &Value) -> &str {
    let handle = text(user, "handle").trim();
    if handle.is_empty() {
        "사용자"
    } else {
        handle
    }
}

fn thread_url(file_key: &str, thread_id: &str) -> Option<Url> {
    let mut url = Url::parse(&format!("https://www.figma.com/file/{file_key}")).ok()?;
    url.query_pairs_mut().append_pair("comment-id", thread_id);
    Some(url)
}

fn comment_preview(comment: &Value) -> String {
    text(comment, "message").trim().chars().take(180).collect()
}

fn comment_name_pattern(account_name: &str, aliases: &str) -> Option<Regex> {
    let profile_name = account_name.trim();
    let names = std::iter::once(profile_name)
        .filter(|name| !name.eq_ignore_ascii_case("Figma"))
        .chain(aliases.split(',').map(str::trim))
        .filter(|name| name.chars().any(char::is_alphanumeric))
        .map(|name| regex::escape(&name.nfc().collect::<String>()))
        .collect::<Vec<_>>();
    if names.is_empty() {
        return None;
    }
    RegexBuilder::new(&format!(
        r"(?:^|[^\p{{L}}\p{{M}}\p{{N}}_])(?:{})(?:님)?(?:$|[^\p{{L}}\p{{M}}\p{{N}}_])",
        names.join("|")
    ))
    .case_insensitive(true)
    .build()
    .ok()
}

fn relevant_comments<'a>(
    comments: &'a [Value],
    file_key: &'a str,
    account_id: &'a str,
    user_id: &'a str,
    oldest: u64,
    all_comments: bool,
    names: Option<&'a Regex>,
) -> impl Iterator<Item = Value> + 'a {
    let participating = participation_time(comments, user_id);
    comments.iter().filter_map(move |comment| {
        let id = text(comment, "id");
        let actor_id = text(&comment["user"], "id");
        let created = comment_timestamp(comment)?;
        if id.is_empty() || actor_id.is_empty() || actor_id == user_id || created < oldest {
            return None;
        }
        let parent = text(comment, "parent_id");
        // The REST response does not identify the target of a mention.
        let is_participating_reply = !parent.is_empty()
            && participating
                .get(parent)
                .is_some_and(|first| *first <= created);
        let includes_name = names.is_some_and(|pattern| {
            let message = text(comment, "message");
            if unicode_normalization::is_nfc(message) {
                pattern.is_match(message)
            } else {
                pattern.is_match(&message.nfc().collect::<String>())
            }
        });
        if !includes_name && !is_participating_reply && !all_comments {
            return None;
        }
        let actor = actor_name(&comment["user"]);
        let (event_type, title) = if includes_name {
            (
                "name_match",
                format!("{actor}님이 Figma 댓글에서 내 이름을 언급했습니다"),
            )
        } else if is_participating_reply {
            (
                "reply",
                format!("{actor}님이 Figma 스레드에 답글을 남겼습니다"),
            )
        } else if parent.is_empty() {
            ("comment", format!("{actor}님이 Figma에 댓글을 남겼습니다"))
        } else {
            (
                "comment",
                format!("{actor}님이 Figma 스레드에 답글을 남겼습니다"),
            )
        };
        let thread = if parent.is_empty() { id } else { parent };
        Some(json!({
            "id": format!("figma:{file_key}:{id}"),
            "accountId": account_id,
            "product": "figma",
            "actorId": actor_id,
            "actorName": actor,
            "eventType": event_type,
            "title": title,
            "description": comment_preview(comment),
            "timestamp": comment["created_at"],
            "url": thread_url(file_key, thread)?.as_str(),
            "read": false
        }))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn account() -> Value {
        json!({
            "id": "a",
            "provider": "figma",
            "baseUrl": "https://unrelated.test",
            "figmaFiles": ["Alpha", "Beta"],
            "userId": "1024"
        })
    }

    fn comment(id: &str, parent: &str, author: &str, at: &str, message: &str) -> Value {
        json!({
            "id": id,
            "parent_id": parent,
            "user": { "id": author, "handle": "합성 사용자" },
            "created_at": at,
            "message": message
        })
    }

    #[test]
    fn feed_selects_replies_after_prior_participation() {
        let old = "2026-11-29T10:00:00Z";
        let before_joining = "2026-12-05T10:00:00Z";
        let after_joining = "2026-12-06T12:00:00Z";
        let comments = vec![
            comment("after", "thread", "2048", after_joining, "답글"),
            comment("before", "thread", "2048", before_joining, "참여 전 답글"),
            comment("thread", "", "2048", old, "다른 사람이 연 스레드"),
            comment("mine", "thread", "1024", "2026-12-05T12:00:00Z", "참여"),
            comment("own-thread", "", "1024", old, "내가 연 스레드"),
            comment(
                "own-reply",
                "own-thread",
                "2048",
                after_joining,
                "내 스레드 답글",
            ),
            comment(
                "old-reply",
                "own-thread",
                "2048",
                old,
                "연결 전에 달린 답글",
            ),
            comment("plain", "", "2048", after_joining, "@1024"),
            comment(
                "irrelevant",
                "elsewhere",
                "2048",
                after_joining,
                "참여하지 않은 스레드 답글",
            ),
        ];
        let cutoff = "2026-12-01T00:00:00Z"
            .parse::<chrono::DateTime<chrono::Utc>>()
            .unwrap();
        let items: Vec<_> = relevant_comments(
            &comments,
            "Alpha",
            "a",
            "1024",
            cutoff.timestamp_millis() as u64,
            false,
            None,
        )
        .collect();
        assert_eq!(
            items
                .iter()
                .map(|item| (text(item, "id"), text(item, "eventType")))
                .collect::<Vec<_>>(),
            [
                ("figma:Alpha:after", "reply"),
                ("figma:Alpha:own-reply", "reply"),
            ]
        );
        assert_eq!(
            items[0]["url"],
            "https://www.figma.com/file/Alpha?comment-id=thread"
        );
        assert_eq!(items[0]["read"], false);

        let all: Vec<_> = relevant_comments(
            &comments,
            "Alpha",
            "a",
            "1024",
            cutoff.timestamp_millis() as u64,
            true,
            None,
        )
        .collect();
        assert_eq!(
            all.iter()
                .filter(|item| item["eventType"] == "comment")
                .map(|item| (text(item, "id"), text(item, "url")))
                .collect::<Vec<_>>(),
            [
                (
                    "figma:Alpha:before",
                    "https://www.figma.com/file/Alpha?comment-id=thread"
                ),
                (
                    "figma:Alpha:plain",
                    "https://www.figma.com/file/Alpha?comment-id=plain"
                ),
                (
                    "figma:Alpha:irrelevant",
                    "https://www.figma.com/file/Alpha?comment-id=elsewhere"
                ),
            ],
        );
    }

    #[test]
    fn feed_matches_profile_and_aliases_without_duplicating_a_thread_reply() {
        let before = "2026-12-08T09:00:00Z";
        let recent = "2026-12-08T10:00:00Z";
        let comments = [
            comment("own", "", "1024", before, "합성 계정"),
            comment("name", "", "2048", recent, "김예시 확인 부탁해요"),
            comment(
                "alias",
                "own",
                "2048",
                recent,
                "@CAFE\u{301}님 확인 부탁해요",
            ),
            comment("literal", "", "2048", recent, "개발(디자인) 확인 부탁해요"),
            comment(
                "other",
                "unrelated",
                "2048",
                recent,
                "김예시연구 님 확인 부탁해요",
            ),
            comment("partial", "", "2048", recent, "Cafezzz"),
            comment("self", "", "1024", recent, "김예시"),
        ];
        let mut provider = super::super::tests::provider(move |_, endpoint, method, _, _, _| {
            assert_eq!(method, Method::GET);
            assert_eq!(endpoint, "/v1/files/Alpha/comments?as_md=true");
            Ok(json!({"comments":comments}))
        });
        provider.test_clock = Some(Arc::new(|| {
            comment_timestamp(&json!({"created_at":"2026-12-09T00:00:00Z"})).unwrap()
        }));
        let mut account = account();
        account["figmaFiles"] = json!(["Alpha"]);
        account["name"] = json!("김예시");

        let ids_and_types = |options| {
            provider.notifications(&account, &options).unwrap()["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| (item["id"].clone(), item["eventType"].clone()))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            ids_and_types(Value::Null),
            [
                (json!("figma:Alpha:name"), json!("name_match")),
                (json!("figma:Alpha:alias"), json!("reply")),
            ],
        );
        assert_eq!(
            ids_and_types(json!({"figmaCommentAliases":" Café, 개발(디자인) "})),
            [
                (json!("figma:Alpha:name"), json!("name_match")),
                (json!("figma:Alpha:alias"), json!("name_match")),
                (json!("figma:Alpha:literal"), json!("name_match")),
            ],
        );
    }

    #[test]
    fn feed_uses_inline_reactions_on_own_comments_without_an_extra_request() {
        let connection = "2026-12-07T00:00:00Z";
        let recent = "2026-12-08T10:00:00Z";
        let reaction = |author: &str, emoji: &str, at: &str| json!({"user":{"id":author,"handle":"합성 사용자"},"emoji":emoji,"created_at":at});
        let own_comment = "2026-10-01T00:00:00Z";
        let mut root = comment("root", "", "1024", own_comment, " 내 댓글 ");
        root["reactions"] = json!([
            reaction("2048", ":heart:", recent),
            reaction("2048", ":+1::skin-tone-2:", recent),
            reaction("1024", ":heart:", recent),
            reaction("2048", ":heart:", "2026-12-06T10:00:00Z"),
            reaction("2048", ":heart:", "invalid"),
            reaction("", ":heart:", recent)
        ]);
        let mut reply = comment("reply", "root", "1024", own_comment, " 내 답글 ");
        reply["reactions"] = json!([reaction("2048", ":heart:", recent)]);
        let mut other = comment("other", "root", "2048", recent, "다른 사람의 답글");
        other["reactions"] = json!([reaction("4096", ":heart:", recent)]);
        let requests = Arc::new(Mutex::new(Vec::new()));
        let actual = requests.clone();
        let mut provider = super::super::tests::provider(move |_, path, method, body, base, _| {
            assert_eq!(method, Method::GET);
            assert_eq!(base, Some(API));
            assert!(body.is_none());
            actual.lock().unwrap().push(path.to_owned());
            Ok(json!({"comments":[&root, &reply, &other]}))
        });
        provider.test_clock = Some(Arc::new(|| {
            comment_timestamp(&json!({"created_at":"2026-12-09T00:00:00Z"})).unwrap()
        }));
        let mut account = account();
        account["figmaFiles"] = json!(["Alpha"]);
        account["figmaConnectedAt"] = json!(comment_timestamp(&json!({"created_at":connection})));

        let feed = provider.notifications(&account, &Value::Null).unwrap();
        assert_eq!(
            provider.notifications(&account, &Value::Null).unwrap(),
            feed
        );
        assert_eq!(
            *requests.lock().unwrap(),
            ["/v1/files/Alpha/comments?as_md=true"; 2]
        );
        let items = feed["items"].as_array().unwrap();
        assert_eq!(items.len(), 4);
        assert_eq!(items[0]["id"], "figma:Alpha:other");
        assert_eq!(items[0]["eventType"], "reply");
        assert!(items[1..].iter().all(|item| item["eventType"] == "reaction"
            && item["accountId"] == "a"
            && item["timestamp"] == recent
            && item["actorId"] == "2048"
            && item["read"] == false
            && item["url"] == "https://www.figma.com/file/Alpha?comment-id=root"));
        assert_eq!(
            items[1]["title"],
            "합성 사용자님이 내 Figma 댓글에 ❤️ 반응을 남겼습니다"
        );
        assert_eq!(
            items[2]["title"],
            "합성 사용자님이 내 Figma 댓글에 👍🏻 반응을 남겼습니다"
        );
        assert_eq!(
            items[3]["title"],
            "합성 사용자님이 내 Figma 답글에 ❤️ 반응을 남겼습니다"
        );
        assert_eq!(items[3]["description"], "내 답글");
        assert_ne!(items[1]["id"], items[2]["id"]);
        assert_ne!(items[1]["id"], items[3]["id"]);
        account["figmaFileAddedAt"] =
            json!({"Alpha": comment_timestamp(&json!({"created_at":"2026-12-09T00:00:00Z"}))});
        let after_adding_file = provider.notifications(&account, &Value::Null).unwrap();
        assert!(after_adding_file["items"].as_array().unwrap().is_empty());
    }

    #[test]
    fn figma_profile_checks_file_access_and_uses_fixed_origin_and_get_only() {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let actual = requests.clone();
        let provider = super::super::tests::provider(move |_, path, method, body, base, _| {
            assert_eq!(base, Some(API));
            assert_eq!(method, Method::GET);
            assert!(body.is_none());
            actual.lock().unwrap().push(path.to_owned());
            Ok(if path == "/v1/me" {
                json!({"id":"1024","handle":"합성 사용자"})
            } else {
                json!({"comments":[]})
            })
        });
        let mut account = account();
        account.as_object_mut().unwrap().remove("id");
        assert_eq!(provider.profile(&account).unwrap()["userId"], "1024");
        assert_eq!(
            *requests.lock().unwrap(),
            [
                "/v1/me",
                "/v1/files/Alpha/comments?as_md=true",
                "/v1/files/Beta/comments?as_md=true"
            ]
        );
        account["figmaFiles"] = json!(["//unrelated.test"]);
        assert!(provider.profile(&account).is_err());
        assert_eq!(requests.lock().unwrap().len(), 3);
    }

    #[test]
    fn figma_feed_keeps_working_files_when_another_file_denies_access() {
        let provider = super::super::tests::provider(|_, path, _, _, _, _| {
            if path.contains("/Alpha/") {
                return Err(ProviderError {
                    message: "synthetic forbidden".into(),
                    status: Some(403),
                    retry_after_ms: None,
                });
            }
            if path.contains("/Missing/") {
                return Err(ProviderError {
                    message: "synthetic missing".into(),
                    status: Some(404),
                    retry_after_ms: None,
                });
            }
            assert!(path.contains("/Beta/"));
            Ok(json!({"comments":[
                comment("root", "", "1024", "2026-12-01T00:00:00Z", "내 댓글"),
                comment("reply", "root", "2048", "2026-12-08T00:00:00Z", "새 답글")
            ]}))
        });
        let mut provider = provider;
        provider.test_clock = Some(Arc::new(|| {
            comment_timestamp(&json!({"created_at":"2026-12-09T00:00:00Z"})).unwrap()
        }));
        let mut account = account();
        account["figmaFiles"] = json!(["Alpha", "Missing", "Beta"]);
        let feed = provider.notifications(&account, &Value::Null).unwrap();
        assert_eq!(
            feed["figmaFileIssues"],
            json!({"Alpha":"forbidden","Missing":"notFound"})
        );
        assert_eq!(feed["items"].as_array().unwrap().len(), 1);
        assert_eq!(feed["items"][0]["id"], "figma:Beta:reply");
    }

    #[test]
    fn figma_feed_preserves_server_backoff_and_does_not_send_read_mutations() {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let actual = requests.clone();
        let provider = super::super::tests::provider(move |_, path, _, _, _, _| {
            actual.lock().unwrap().push(path.to_owned());
            Err(ProviderError {
                message: "rate limited".into(),
                status: Some(429),
                retry_after_ms: Some(120_000),
            })
        });
        assert!(provider
            .mark_read(&account(), &[json!("figma:Alpha:42")], false)
            .is_ok());
        assert!(requests.lock().unwrap().is_empty());
        let error = provider.notifications(&account(), &json!({})).unwrap_err();
        assert_eq!(error.status, Some(429));
        assert_eq!(error.retry_after_ms, Some(120_000));
        assert_eq!(
            *requests.lock().unwrap(),
            ["/v1/files/Alpha/comments?as_md=true"]
        );
    }
}
