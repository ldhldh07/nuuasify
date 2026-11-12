use super::tests::{jira, provider};
use super::*;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};

fn comment(id: usize, read: bool, settled: bool) -> Value {
    let mut item = json!({
        "id":format!("notification-{id}"),
        "product":"jira",
        "read":read,
        "url":format!("https://team.atlassian.net/browse/DEMO-1?focusedCommentId={id}")
    });
    if settled {
        item["commentText"] = json!("Previously resolved comment");
        item["commentTextUnavailable"] = json!(false);
    }
    item
}

#[test]
fn unresolved_unread_comment_precedes_three_hundred_settled_read_comments() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let captured = calls.clone();
    let p = provider(move |_, path, _, _, _, _| {
        let id = path.rsplit('/').next().unwrap().to_owned();
        captured.lock().unwrap().push(id.clone());
        Ok(json!({"id":id,"body":"Fetched comment"}))
    });
    let mut items = (1..=300)
        .map(|id| comment(id, true, true))
        .collect::<Vec<_>>();
    items.push(comment(301, false, false));

    let result = p.enrich_notification_comments(&jira(), items).unwrap();

    assert_eq!(result[300]["commentText"], "Fetched comment");
    assert_eq!(result[300]["commentTextUnavailable"], false);
    let calls = calls.lock().unwrap();
    assert!(
        calls.len() <= 8,
        "unread priority keeps the existing request bound"
    );
    assert_eq!(
        calls[0], "301",
        "an unread body cannot wait behind settled read history"
    );
}

#[test]
fn missing_unread_backlog_advances_before_settled_bodies_are_revalidated() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let captured = calls.clone();
    let p = provider(move |_, path, _, _, _, _| {
        let id = path.rsplit('/').next().unwrap().to_owned();
        captured.lock().unwrap().push(id.clone());
        Ok(json!({"id":id,"body":"Fetched comment"}))
    });
    // The body already carried by a notification survives cache eviction. It
    // still may be revalidated, but must not consume the unresolved queue's turn.
    let mut items = (1..=300)
        .map(|id| comment(id, false, true))
        .collect::<Vec<_>>();
    items.extend((301..=317).map(|id| comment(id, false, false)));
    for _ in 0..3 {
        let before = calls.lock().unwrap().len();
        items = p.enrich_notification_comments(&jira(), items).unwrap();
        assert!(calls.lock().unwrap().len() - before <= 8);
    }

    assert!(items[300..].iter().all(|item| {
        item["commentText"] == "Fetched comment" && item["commentTextUnavailable"] == false
    }), "bounded passes must make progress on missing unread bodies despite an empty cache for settled rows");
    assert!(calls.lock().unwrap().len() <= 24);
}

#[test]
fn new_notification_identity_revalidates_and_replaces_carried_successful_body() {
    for status in [200, 403, 404] {
        let calls = Arc::new(Mutex::new(0));
        let captured = calls.clone();
        let p = provider(move |_, path, _, _, _, _| {
            let id = path.rsplit('/').next().unwrap();
            let mut calls = captured.lock().unwrap();
            *calls += 1;
            if *calls == 1 {
                return Ok(json!({"id":id,"body":"Original comment"}));
            }
            if status != 200 {
                return Err(http_error(status, "application/json", None));
            }
            Ok(json!({"id":id,"body":"Edited comment"}))
        });
        let mut resolved = p
            .enrich_notification_comments(&jira(), vec![comment(1, false, false)])
            .unwrap();
        assert_eq!(resolved[0]["commentText"], "Original comment");
        assert_eq!(resolved[0]["commentTextUnavailable"], false);
        resolved[0]["id"] = json!("edited-notification");

        let changed = p.enrich_notification_comments(&jira(), resolved).unwrap();

        assert_eq!(
            *calls.lock().unwrap(),
            2,
            "new identity must invalidate old body, status {status}"
        );
        assert_eq!(
            changed[0]["commentText"],
            if status == 200 { "Edited comment" } else { "" }
        );
        assert_eq!(changed[0]["commentTextUnavailable"], status != 200);
    }
}

#[test]
fn explicit_retry_recovers_restricted_comments_without_clearing_unrelated_cache() {
    for status in [400, 403, 404] {
        let calls = Arc::new(Mutex::new(HashMap::<(String, String), usize>::new()));
        let captured = calls.clone();
        let mut p = provider(move |account, path, _, _, _, _| {
            let id = path.rsplit('/').next().unwrap().to_owned();
            let mut calls = captured.lock().unwrap();
            let attempts = calls
                .entry((text(account, "id").into(), id.clone()))
                .or_default();
            *attempts += 1;
            if id == "2" && *attempts == 1 {
                return Err(http_error(status, "application/json", None));
            }
            Ok(json!({"id":id,"body":"Fetched comment"}))
        });
        p.test_clock = Some(Arc::new(|| 1000));
        let account = jira();
        let mut other_account = account.clone();
        other_account["id"] = json!("another-account");
        let successful = p
            .enrich_notification_comments(&account, vec![comment(1, false, false)])
            .unwrap();
        let unavailable = p
            .enrich_notification_comments(&account, vec![comment(2, false, false)])
            .unwrap();
        let other_unavailable = p
            .enrich_notification_comments(&other_account, vec![comment(2, false, false)])
            .unwrap();
        assert_eq!(unavailable[0]["commentTextUnavailableStatus"], status);

        p.retry_failed_comments(text(&account, "id"));
        let successful = p
            .enrich_notification_comments(&account, successful)
            .unwrap();
        let other_unavailable = p
            .enrich_notification_comments(&other_account, other_unavailable)
            .unwrap();
        let recovered = p
            .enrich_notification_comments(&account, unavailable)
            .unwrap();

        assert_eq!(successful[0]["commentText"], "Fetched comment");
        assert_eq!(other_unavailable[0]["commentTextUnavailable"], true);
        assert_eq!(other_unavailable[0]["commentTextUnavailableStatus"], status);
        assert_eq!(recovered[0]["commentText"], "Fetched comment");
        assert_eq!(recovered[0]["commentTextUnavailable"], false);
        assert!(recovered[0]["commentTextUnavailableStatus"].is_null());
        let calls = calls.lock().unwrap();
        assert_eq!(calls[&("a".into(), "1".into())], 1);
        assert_eq!(calls[&("another-account".into(), "2".into())], 1);
        assert_eq!(calls[&("a".into(), "2".into())], 2);
        assert_eq!(calls.values().sum::<usize>(), 4);
    }
}

#[test]
fn attempted_comment_failures_report_retryable_details_and_recover() {
    for scenario in [0, 200, 201, 400, 429, 500] {
        let clock = Arc::new(AtomicU64::new(1000));
        let calls = Arc::new(Mutex::new(0));
        let captured = calls.clone();
        let mut p = provider(move |_, path, _, _, _, _| {
            let mut calls = captured.lock().unwrap();
            *calls += 1;
            let id = path.rsplit('/').next().unwrap();
            if *calls > 1 {
                return Ok(json!({"id":id,"body":"Recovered comment"}));
            }
            match scenario {
                0 => Err(ProviderError::new("private timeout diagnostics")),
                200 => Ok(json!({"id":"wrong-id","body":"private malformed body"})),
                201 => Ok(json!({"id":id,"body":null})),
                status => Err(http_error(
                    status,
                    "application/json",
                    (status == 429).then_some(90_000),
                )),
            }
        });
        let now = clock.clone();
        p.test_clock = Some(Arc::new(move || now.load(Ordering::SeqCst)));
        let mut updates = Vec::new();
        let first = p
            .stream_comment_details(
                &jira(),
                vec![comment(1, false, false)],
                &CommentDetailPass::default(),
                &mut |items| updates.extend_from_slice(items),
                &|| true,
            )
            .unwrap();
        assert_eq!(
            first.items[0]["commentTextUnavailable"], true,
            "scenario {scenario}"
        );
        assert_eq!(first.items[0]["commentText"], "");
        assert_eq!(
            first.items[0]["commentTextUnavailableStatus"],
            if scenario >= 400 {
                json!(scenario)
            } else {
                Value::Null
            }
        );
        assert_eq!(
            updates, first.items,
            "failed attempts must publish detail state"
        );
        assert!(!serde_json::to_string(&first.items)
            .unwrap()
            .contains("private"));
        let deadline = first
            .schedule
            .next_eligible_at
            .expect("failure must schedule a retry");
        assert!(!first.schedule.eligible_remaining);
        if scenario == 429 {
            assert_eq!(deadline, 91_000);
        }
        clock.store(deadline - 1, Ordering::SeqCst);
        let waiting = p
            .enrich_notification_comments(&jira(), first.items)
            .unwrap();
        assert_eq!(*calls.lock().unwrap(), 1);
        assert_eq!(waiting[0]["commentTextUnavailable"], true);
        clock.store(deadline, Ordering::SeqCst);
        let recovered = p.enrich_notification_comments(&jira(), waiting).unwrap();
        assert_eq!(*calls.lock().unwrap(), 2);
        assert_eq!(recovered[0]["commentText"], "Recovered comment");
        assert_eq!(recovered[0]["commentTextUnavailable"], false);
        assert!(recovered[0]["commentTextUnavailableStatus"].is_null());
    }
}

#[test]
fn retryable_comment_failure_preserves_carried_body_availability() {
    let clock = Arc::new(AtomicU64::new(1000));
    let mut p = provider(|_, _, _, _, _, _| Err(http_error(500, "application/json", None)));
    let now = clock.clone();
    p.test_clock = Some(Arc::new(move || now.load(Ordering::SeqCst)));
    let original = vec![comment(1, false, true)];
    let failed = p
        .enrich_notification_comments(&jira(), original.clone())
        .unwrap();
    assert_eq!(failed, original);
    clock.store(61_000, Ordering::SeqCst);
    let retried = p.enrich_notification_comments(&jira(), failed).unwrap();
    assert_eq!(retried, original);
}

#[test]
fn shared_comment_failure_preserves_settled_identity_and_marks_unresolved_identity() {
    let p = provider(|_, _, _, _, _, _| Err(http_error(500, "application/json", None)));
    let settled = comment(1, false, true);
    let mut pending = comment(1, false, false);
    pending["id"] = json!("new-comment-notification");
    let failed = p
        .enrich_notification_comments(&jira(), vec![settled.clone(), pending])
        .unwrap();
    assert_eq!(failed[0], settled);
    assert_eq!(failed[1]["commentTextUnavailable"], true);
    assert_eq!(failed[1]["commentTextUnavailableStatus"], 500);
}

#[test]
fn explicit_comment_retry_keeps_server_deadlines_after_negative_cache_expiry() {
    for status in [403, 404, 429] {
        let clock = Arc::new(AtomicU64::new(1000));
        let calls = Arc::new(Mutex::new(0));
        let captured = calls.clone();
        let mut p = provider(move |_, path, _, _, _, _| {
            let mut calls = captured.lock().unwrap();
            *calls += 1;
            if *calls == 1 {
                return Err(http_error(status, "application/json", Some(180_000)));
            }
            Ok(json!({"id":path.rsplit('/').next().unwrap(),"body":"Recovered comment"}))
        });
        let now = clock.clone();
        p.test_clock = Some(Arc::new(move || now.load(Ordering::SeqCst)));
        let account = jira();
        let mut items = p
            .enrich_notification_comments(&account, vec![comment(1, false, false)])
            .unwrap();

        p.retry_failed_comments(text(&account, "id"));
        for at in [1000, 121_000, 180_999] {
            clock.store(at, Ordering::SeqCst);
            items = p.enrich_notification_comments(&account, items).unwrap();
            assert_eq!(*calls.lock().unwrap(), 1, "status {status}, time {at}");
            assert_eq!(
                p.comment_schedule(&account, &items, 0).next_eligible_at,
                Some(181_000)
            );
        }
        clock.store(181_000, Ordering::SeqCst);
        let recovered = p.enrich_notification_comments(&account, items).unwrap();

        assert_eq!(*calls.lock().unwrap(), 2, "status {status}");
        assert_eq!(recovered[0]["commentText"], "Recovered comment");
        assert_eq!(recovered[0]["commentTextUnavailable"], false);
        assert!(recovered[0]["commentTextUnavailableStatus"].is_null());
    }
}
