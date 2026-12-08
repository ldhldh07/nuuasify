use super::tests::{gitlab, jira, provider};
use super::*;
use std::sync::{Arc, Mutex};

fn atlassian_page(id: &str, read_state: &str, cursor: Value) -> Value {
    json!({"data":{"notifications":{"notificationFeed":{
        "nodes":[{"headNotification":{
            "notificationId":id,"timestamp":"2026-11-04T00:00:00Z","readState":read_state,
            "content":{"type":"jira-issue-comment","message":"합성 댓글 알림",
                "entity":{"title":"합성 티켓","url":"https://team.atlassian.net/browse/DEMO-1"}}
        }}],
        "pageInfo":{"hasNextPage":!cursor.is_null(),"endCursor":cursor}
    }}}})
}

#[test]
fn atlassian_feed_resolves_the_first_view_page_from_its_same_tenant_entity_model() {
    let provider = provider(|_, _, _, body, _, _| {
        let body = body.unwrap();
        assert!(text(&body, "query").contains("actions { url }"));
        assert!(text(&body, "query").contains("entityModel { cloudId objectId }"));
        let mut response = atlassian_page("first-view", "UNREAD", Value::Null);
        let item = &mut response["data"]["notifications"]["notificationFeed"]["nodes"][0]
            ["headNotification"];
        item["entityModel"] = json!({
            "cloudId":"cloud",
            "objectId":"ari:cloud:confluence:cloud:content/123"
        });
        item["content"] = json!({
            "type":"viewed",
            "message":"페이지가 처음으로 조회되었습니다 🎉",
            "entity":{"title":"합성 페이지","url":null},
            "url":null,
            "actions":[],
            "path":[{"title":"합성 스페이스","url":null}]
        });
        Ok(response)
    });
    let page = provider
        .unread_notifications(&jira(), &Value::Null)
        .unwrap();
    assert_eq!(page["items"][0]["product"], "confluence");
    assert_eq!(
        page["items"][0]["url"],
        "https://team.atlassian.net/wiki/pages/viewpage.action?pageId=123"
    );
    assert!(page["items"][0].get("searchUrl").is_none());
}

#[test]
fn unread_atlassian_pages_send_verified_filter_and_keep_history_cursor_independent() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let captured = calls.clone();
    let p = provider(move |_, path, method, body, _, _| {
        assert_eq!(path, "/gateway/api/graphql");
        assert_eq!(method, Method::POST);
        let body = body.unwrap();
        let variables = &body["variables"];
        assert_eq!(variables["first"], 100);
        assert_eq!(variables["site"], "ari:cloud:platform::site/cloud");
        assert!(text(&body, "query").contains("$filter: InfluentsNotificationFilter"));
        assert!(text(&body, "query").contains("filter: $filter"));
        captured.lock().unwrap().push(variables.clone());
        if variables["filter"].is_null() {
            assert_eq!(variables["after"], "history-cursor");
            return Ok(atlassian_page("history", "READ", json!("history-next")));
        }
        assert_eq!(variables["filter"], json!({"readStateFilter":"unread"}));
        if variables["after"].is_null() {
            Ok(atlassian_page(
                "unread-first",
                "UNREAD",
                json!("unread-next"),
            ))
        } else {
            assert_eq!(variables["after"], "unread-next");
            Ok(atlassian_page("unread-old", "UNREAD", Value::Null))
        }
    });
    let unread = p.unread_notifications(&jira(), &Value::Null).unwrap();
    assert_eq!(
        calls.lock().unwrap().len(),
        1,
        "one unread page must publish before continuation IO"
    );
    assert_eq!(unread["items"][0]["id"], "unread-first");
    assert_eq!(unread["items"][0]["read"], false);
    assert_eq!(unread["continuation"], json!({"after":"unread-next"}));
    let history = p
        .notifications(
            &jira(),
            &json!({
                "continuation":{"after":"history-cursor"},"includeCommentDetails":false
            }),
        )
        .unwrap();
    assert_eq!(history["items"][0]["read"], true);
    assert_eq!(history["continuation"], json!({"after":"history-next"}));
    let older_unread = p
        .unread_notifications(&jira(), &unread["continuation"])
        .unwrap();
    assert_eq!(older_unread["items"][0]["id"], "unread-old");
    assert_eq!(older_unread["continuation"], Value::Null);
    assert_eq!(calls.lock().unwrap().len(), 3);
}

#[test]
fn unread_atlassian_missing_empty_and_repeated_continuations_are_errors() {
    for (continuation, cursor) in [
        (Value::Null, Value::Null),
        (Value::Null, json!("")),
        (json!({"after":"same"}), json!("same")),
    ] {
        let p = provider(move |_, _, _, body, _, _| {
            assert_eq!(
                body.unwrap()["variables"]["filter"]["readStateFilter"],
                "unread"
            );
            Ok(json!({"data":{"notifications":{"notificationFeed":{
                "nodes":[],"pageInfo":{"hasNextPage":true,"endCursor":cursor}
            }}}}))
        });
        assert!(p
            .unread_notifications(&jira(), &continuation)
            .unwrap_err()
            .message
            .contains("페이지"));
    }
}

#[test]
fn unread_gitlab_reads_only_pending_and_returns_one_page_at_a_time() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let captured = calls.clone();
    let p = provider(move |_, path, method, body, _, _| {
        assert_eq!(method, Method::GET);
        assert!(body.is_none());
        captured.lock().unwrap().push(path.to_owned());
        match path {
            "/api/v4/todos?state=pending&per_page=100&page=1" => Ok(json!((0..100).map(|id| json!({
                "id":id,"state":"pending","action_name":"mentioned",
                "target":{"title":"합성 MR","web_url":"https://git.example.com/sample/app/-/merge_requests/1"}
            })).collect::<Vec<_>>())),
            "/api/v4/todos?state=pending&per_page=100&page=2" => Ok(json!([{
                "id":100,"state":"pending","action_name":"review_requested",
                "target":{"title":"오래된 합성 MR","web_url":"https://git.example.com/sample/app/-/merge_requests/2"}
            }])),
            _ => panic!("unread lookup must never fetch done history: {path}"),
        }
    });
    let first = p.unread_notifications(&gitlab(), &Value::Null).unwrap();
    assert_eq!(calls.lock().unwrap().len(), 1);
    assert_eq!(first["items"].as_array().unwrap().len(), 100);
    assert!(first["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|item| item["read"] == false));
    assert_eq!(first["continuation"], json!({"pending":2}));
    let second = p
        .unread_notifications(&gitlab(), &first["continuation"])
        .unwrap();
    assert_eq!(second["items"].as_array().unwrap().len(), 1);
    assert_eq!(second["items"][0]["read"], false);
    assert_eq!(second["continuation"], Value::Null);
    assert_eq!(calls.lock().unwrap().len(), 2);
}
