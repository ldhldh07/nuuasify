#[test]
fn unread_pages_are_automatic_progressive_and_separate_from_history() {
    let gate = Arc::new(Gate::default());
    let incoming = gate.clone();
    let f = Fixture::new(move |request| match text(&request, "method") {
        "notifications" => {
            if request["options"]["continuation"].is_null() {
                ok(
                    json!({"items":[item(&request,"recent",true)],"continuation":{"pending":6,"done":6}}),
                )
            } else {
                ok(json!({"items":[item(&request,"history",true)],"continuation":null}))
            }
        }
        "unreadNotifications" => {
            if request["continuation"].is_null() {
                ok(json!({"items":[item(&request,"old-one",false)],"continuation":{"pending":2}}))
            } else {
                incoming.enter();
                ok(json!({"items":[item(&request,"old-two",false)],"continuation":null}))
            }
        }
        _ => default_response(&request),
    });
    let id = f.account("gitlab");
    let service = f.service.clone();
    let worker = thread::spawn(move || service.refresh(0));
    gate.wait(1);
    let progressive = f.service.snapshot();
    assert!(progressive["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["id"] == "old-one"));
    assert_eq!(progressive["accounts"][0]["loadingUnread"], true);
    assert_eq!(progressive["accounts"][0]["unreadComplete"], false);
    assert_eq!(progressive["accounts"][0]["hasOlder"], true);
    gate.release();
    worker.join().unwrap();
    let complete = f.service.snapshot();
    assert_eq!(complete["notifications"].as_array().unwrap().len(), 3);
    assert_eq!(complete["accounts"][0]["unreadComplete"], true);
    assert_eq!(complete["accounts"][0]["loadingUnread"], false);
    assert_eq!(
        f.service.state.lock().unwrap().notifications[&id]
            .feed
            .continuation,
        json!({"pending":6,"done":6})
    );
    f.service.load_older(&id).unwrap();
    f.service.refresh(0);
    assert!(f.service.snapshot()["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["id"] == "old-two"));
    assert!(!f
        .events
        .lock()
        .unwrap()
        .iter()
        .any(|(event, _)| event == "new-notifications"));
}

#[test]
fn unread_failure_retains_rows_and_resumes_after_server_backoff() {
    let calls = Arc::new(AtomicU64::new(0));
    let count = calls.clone();
    let f = Fixture::new(move |request| match text(&request, "method") {
        "notifications" => {
            ok(json!({"items":[item(&request,"recent",false)],"continuation":{"pending":6}}))
        }
        "unreadNotifications" => {
            let attempt = count.fetch_add(1, Ordering::SeqCst);
            if attempt == 0 {
                ok(json!({"items":[item(&request,"old",false)],"continuation":{"pending":2}}))
            } else if attempt == 1 {
                json!({"ok":false,"error":{"message":"서버 대기","status":429,"retryAfterMs":120000}})
            } else {
                assert!(
                    request["continuation"].is_null(),
                    "retry must refresh shifted pending offsets"
                );
                ok(json!({"items":[item(&request,"oldest",false)]}))
            }
        }
        _ => default_response(&request),
    });
    let id = f.account("gitlab");
    f.service.refresh(0);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    let failed = f.service.snapshot();
    assert_eq!(failed["accounts"][0]["unreadComplete"], false);
    assert_eq!(failed["accounts"][0]["unreadError"], "서버 대기");
    assert_eq!(failed["notifications"].as_array().unwrap().len(), 2);
    assert!(f.service.retry_account(&id).is_err());
    f.service.refresh(0);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    f.advance(120000);
    f.service.retry_account(&id).unwrap();
    assert_eq!(f.service.snapshot()["accounts"][0]["unreadComplete"], true);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
}

#[test]
fn completed_unread_scans_reconcile_remote_reads_without_old_alerts() {
    let scans = Arc::new(AtomicU64::new(0));
    let count = scans.clone();
    let f = Fixture::new(move |request| match text(&request, "method") {
        "notifications" => {
            ok(json!({"items":[item(&request,"recent",true)],"continuation":{"pending":6}}))
        }
        "unreadNotifications" => {
            if count.fetch_add(1, Ordering::SeqCst) == 0 {
                ok(json!({"items":[item(&request,"old",false)]}))
            } else {
                ok(json!({"items":[]}))
            }
        }
        _ => default_response(&request),
    });
    f.account("gitlab");
    f.service.refresh(0);
    f.service.refresh(0);
    let snapshot = f.service.snapshot();
    assert_eq!(
        snapshot["notifications"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == "old")
            .unwrap()["read"],
        true
    );
    assert_eq!(snapshot["accounts"][0]["hasOlder"], true);
    assert!(!f
        .events
        .lock()
        .unwrap()
        .iter()
        .any(|(event, _)| event == "new-notifications"));
}

#[test]
fn unread_reconciliation_finishes_when_the_recent_feed_no_longer_has_a_pending_cursor() {
    let scans = Arc::new(AtomicU64::new(0));
    let count = scans.clone();
    let f = Fixture::new(move |request| match text(&request, "method") {
        "notifications" => ok(
            json!({"items":[item(&request,"recent",true)],"continuation":if count.load(Ordering::SeqCst)==0 {json!({"pending":6})} else {Value::Null}}),
        ),
        "unreadNotifications" => {
            if count.fetch_add(1, Ordering::SeqCst) == 0 {
                ok(json!({"items":[item(&request,"old",false)]}))
            } else {
                ok(json!({"items":[]}))
            }
        }
        _ => default_response(&request),
    });
    f.account("gitlab");
    f.service.refresh(0);
    f.service.refresh(0);
    let snapshot = f.service.snapshot();
    assert!(snapshot["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .all(|item| item["read"] == true));
    assert_eq!(scans.load(Ordering::SeqCst), 2);
    f.service.refresh(0);
    assert_eq!(
        scans.load(Ordering::SeqCst),
        2,
        "a complete recent feed with no retained unread needs no extra scan"
    );
}

#[test]
fn stopped_unread_worker_cannot_commit_or_fetch_another_page() {
    let gate = Arc::new(Gate::default());
    let incoming = gate.clone();
    let calls = Arc::new(AtomicU64::new(0));
    let count = calls.clone();
    let f = Fixture::new(move |request| match text(&request, "method") {
        "notifications" => {
            ok(json!({"items":[item(&request,"recent",true)],"continuation":{"pending":6}}))
        }
        "unreadNotifications" => {
            count.fetch_add(1, Ordering::SeqCst);
            incoming.enter();
            ok(json!({"items":[item(&request,"late",false)],"continuation":{"pending":2}}))
        }
        _ => default_response(&request),
    });
    f.account("gitlab");
    let service = f.service.clone();
    let worker = thread::spawn(move || service.refresh(0));
    gate.wait(1);
    f.service.stop();
    f.events.lock().unwrap().clear();
    gate.release();
    worker.join().unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        f.service.snapshot()["notifications"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(f.events.lock().unwrap().is_empty());
}

#[test]
fn unread_pagination_rejects_a_cursor_that_does_not_advance() {
    let calls = Arc::new(AtomicU64::new(0));
    let count = calls.clone();
    let f = Fixture::new(move |request| match text(&request, "method") {
        "notifications" => ok(json!({"items":[],"continuation":{"pending":6}})),
        "unreadNotifications" => {
            count.fetch_add(1, Ordering::SeqCst);
            ok(json!({"items":[],"continuation":{"pending":2}}))
        }
        _ => default_response(&request),
    });
    f.account("gitlab");
    f.service.refresh(0);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(f.service.snapshot()["accounts"][0]["unreadComplete"], false);
    assert!(f.service.snapshot()["accounts"][0]["unreadError"]
        .as_str()
        .unwrap()
        .contains("페이지"));
}

#[test]
fn inaccessible_comment_uses_neutral_row_without_blocking_other_unread() {
    for status in [401, 403, 404] {
        let f = Fixture::new(move |request| match text(&request, "method") {
            "notifications" => ok(json!({"items":[],"continuation":{"after":"history"}})),
            "unreadNotifications" => {
                let mut comment = item(&request, "missing-comment", false);
                comment["url"] = json!("https://team.atlassian.net/browse/DEMO-1?focusedCommentId=101");
                comment["title"] = json!("Unverified actor added raw comment");
                comment["description"] = json!("Unverified private body");
                comment["subjectTitle"] = json!("Synthetic ticket");
                comment["actorName"] = json!("Unverified actor");
                let mut duplicate = comment.clone();
                duplicate["id"] = json!("another-notification-for-the-same-comment");
                ok(json!({"items":[comment, duplicate, item(&request,"available",false)]}))
            }
            "enrichNotificationComments" => {
                let mut items = request["items"].clone();
                for item in items.as_array_mut().unwrap() {
                    if item["url"].as_str().is_some_and(|url| url.contains("focusedCommentId")) {
                        item["commentText"] = json!("");
                        item["commentTextUnavailable"] = json!(true);
                        item["commentTextUnavailableStatus"] = json!(status);
                    }
                }
                ok(items)
            }
            _ => default_response(&request),
        });
        let id = f.account("atlassian");
        f.service.refresh(0);
        let state = f.service.snapshot();
        assert_eq!(state["accounts"][0]["unreadComplete"], status == 404);
        assert_eq!(state["accounts"][0]["loadingUnread"], false);
        assert_eq!(state["accounts"][0]["unreadUnavailableComments"], if status == 404 { 1 } else { 0 });
        assert_eq!(state["accounts"][0]["unreadError"].is_null(), status == 404);
        let rows = state["notifications"].as_array().unwrap();
        assert_eq!(rows.len(), if status == 404 { 3 } else { 1 });
        assert!(rows.iter().any(|row| row["id"] == "available"));
        if status == 404 {
            for row in rows.iter().filter(|row| row["id"] != "available") {
                assert_eq!(row["title"], "Synthetic ticket");
                assert_eq!(row["description"], "삭제되었거나 접근할 수 없는 댓글이에요.");
                assert_eq!(row["commentTextUnavailableStatus"], 404);
                for field in ["actorName", "actorId", "commentText", "commentRuleId", "eventType"] {
                    assert!(row.get(field).is_none(), "unverified field {field} must not leak");
                }
            }
        }
        assert!(!f.events.lock().unwrap().iter().any(|(event, _)| event == "new-notifications"));
        if status == 404 {
            let read = f.service.mark_read(&json!({"accountId":id,"ids":["missing-comment"],"read":true})).unwrap();
            let row = read["notifications"].as_array().unwrap().iter().find(|row| row["id"] == "missing-comment").unwrap();
            assert_eq!(row["read"], true);
            assert_eq!(row["commentTextUnavailableStatus"], 404);
        }
    }
}

#[test]
fn unavailable_comment_notice_recovers_without_historical_banner() {
    let calls = Arc::new(AtomicU64::new(0));
    let count = calls.clone();
    let f = Fixture::new(move |request| match text(&request, "method") {
        "notifications" => ok(json!({"items":[],"continuation":{"after":"history"}})),
        "unreadNotifications" => {
            let mut comment = item(&request, "old-comment", false);
            comment["url"] = json!("https://team.atlassian.net/browse/DEMO-1?focusedCommentId=101");
            ok(json!({"items":[comment]}))
        }
        "enrichNotificationComments" if request["items"].as_array().is_some_and(|items| !items.is_empty()) => {
            let unavailable = count.fetch_add(1, Ordering::SeqCst) == 0;
            let mut items = request["items"].clone();
            for item in items.as_array_mut().unwrap() {
                item["commentText"] = json!(if unavailable { "" } else { "Recovered ordinary comment" });
                item["commentTextUnavailable"] = json!(unavailable);
                item["commentTextUnavailableStatus"] = if unavailable { json!(404) } else { Value::Null };
            }
            ok(items)
        }
        _ => default_response(&request),
    });
    let id = f.account("atlassian");
    f.service.refresh(0);
    assert_eq!(f.service.snapshot()["accounts"][0]["unreadUnavailableComments"], 1);
    f.service.retry_account(&id).unwrap();
    let state = f.service.snapshot();
    assert_eq!(state["accounts"][0]["unreadUnavailableComments"], 0);
    assert_eq!(state["accounts"][0]["unreadComplete"], true);
    assert_eq!(state["notifications"][0]["commentText"], "Recovered ordinary comment");
    assert!(state["notifications"][0]["commentTextUnavailableStatus"].is_null());
    assert!(!f.events.lock().unwrap().iter().any(|(event, _)| event == "new-notifications"));
}

#[test]
fn unread_is_not_complete_while_old_comment_filtering_is_unresolved() {
    let gate = Arc::new(Gate::default());
    let incoming = gate.clone();
    let f = Fixture::new(move |request| match text(&request, "method") {
        "notifications" => ok(json!({"items":[],"continuation":{"after":"history"}})),
        "unreadNotifications" => {
            let mut comment = item(&request, "old-comment", false);
            comment["url"] = json!("https://team.atlassian.net/browse/DEMO-1?focusedCommentId=101");
            ok(json!({"items":[comment]}))
        }
        "enrichNotificationComments"
            if request["items"]
                .as_array()
                .is_some_and(|items| items.iter().any(|item| item["id"] == "old-comment")) =>
        {
            incoming.enter();
            let mut items = request["items"].clone();
            for item in items.as_array_mut().unwrap() {
                item["commentText"] = json!("normal synthetic comment");
            }
            ok(items)
        }
        _ => default_response(&request),
    });
    f.account("atlassian");
    let service = f.service.clone();
    let worker = thread::spawn(move || service.refresh(0));
    gate.wait(1);
    let pending = f.service.snapshot();
    assert_eq!(pending["accounts"][0]["unreadComplete"], false);
    assert_eq!(pending["accounts"][0]["loadingUnread"], true);
    assert!(pending["notifications"].as_array().unwrap().is_empty());
    gate.release();
    worker.join().unwrap();
    let ready = f.service.snapshot();
    assert_eq!(ready["accounts"][0]["unreadComplete"], true);
    assert_eq!(ready["notifications"][0]["id"], "old-comment");
    assert!(!f
        .events
        .lock()
        .unwrap()
        .iter()
        .any(|(event, _)| event == "new-notifications"));
}

#[test]
fn unavailable_comment_notices_preserve_own_filter_and_read_identity() {
    let account = json!({"id":"a", "provider":"atlassian", "siteCloudId":"cloud", "siteHostname":"team.atlassian.net", "userId":"self"});
    let comment = json!({"id":"404", "accountId":"a", "product":"jira", "actorId":"self", "actorName":"Unverified actor", "title":"Raw title", "description":"Raw body", "url":"https://team.atlassian.net/browse/DEMO-1?focusedCommentId=101", "commentTextUnavailable":true, "commentTextUnavailableStatus":404, "read":false});
    assert!(unavailable_comment_notices(std::slice::from_ref(&comment), std::slice::from_ref(&account), &json!({"hideOwnActivity":true})).is_empty());
    let notices = unavailable_comment_notices(std::slice::from_ref(&comment), &[account], &json!({"hideOwnActivity":false}));
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0]["id"], "404");
    assert_eq!(notices[0]["accountId"], "a");
    assert_eq!(notices[0]["title"], "Jira 댓글");
    assert_eq!(notices[0]["url"], comment["url"]);
    assert_eq!(notices[0]["read"], false);
}

#[test]
fn known_missing_comment_remains_neutral_when_comment_rules_are_disabled() {
    let account = json!({"id":"a", "provider":"atlassian", "siteCloudId":"cloud", "siteHostname":"team.atlassian.net"});
    let comment = json!({"id":"404", "accountId":"a", "product":"jira", "title":"Unverified title", "description":"Unverified body", "actorName":"Unverified actor", "url":"https://team.atlassian.net/browse/DEMO-1?focusedCommentId=101", "commentTextUnavailable":true, "commentTextUnavailableStatus":404, "read":false});
    for settings in [json!({"notificationRules":[]}), json!({"notificationRules":[{"enabled":false}]})] {
        let notices = unavailable_comment_notices(std::slice::from_ref(&comment), std::slice::from_ref(&account), &settings);
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0]["title"], "Jira 댓글");
        assert!(notices[0].get("actorName").is_none());
        assert!(visible_activities(vec![comment.clone()], std::slice::from_ref(&account), &settings).is_empty(), "known 404 must never enter formatted body or new-notification candidates");
    }
}

#[test]
fn known_missing_new_arrival_is_not_a_desktop_notification_with_rules_disabled() {
    let calls = Arc::new(AtomicU64::new(0));
    let count = calls.clone();
    let f = Fixture::new(move |request| match text(&request, "method") {
        "notifications" if count.fetch_add(1, Ordering::SeqCst) > 0 => {
            let mut comment = comment_item(&request, "new-unavailable", 101, false);
            comment["commentTextUnavailable"] = json!(true);
            comment["commentTextUnavailableStatus"] = json!(404);
            comment["description"] = json!("Unverified raw body");
            ok(json!({"items":[comment]}))
        }
        "notifications" | "unreadNotifications" => ok(json!({"items":[]})),
        _ => default_response(&request),
    });
    f.account("atlassian");
    f.service.store_update_settings(&json!({"notificationRules":[]})).unwrap();
    f.service.refresh(0);
    f.events.lock().unwrap().clear();
    f.service.refresh(0);
    let state = f.service.snapshot();
    assert_eq!(state["notifications"][0]["commentTextUnavailableStatus"], 404);
    assert_eq!(state["accounts"][0]["unreadUnavailableComments"], 1);
    assert_ne!(state["notifications"][0]["description"], "Unverified raw body");
    assert!(!f.events.lock().unwrap().iter().any(|(event, _)| event == "new-notifications"));
}
