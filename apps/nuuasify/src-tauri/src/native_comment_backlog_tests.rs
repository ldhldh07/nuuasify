fn wait_for_comment_backlog(predicate: impl Fn() -> bool) {
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !predicate() {
        assert!(
            std::time::Instant::now() < deadline,
            "comment backlog did not settle"
        );
        thread::yield_now();
    }
}

struct BacklogGateRelease(Arc<Gate>);
impl Drop for BacklogGateRelease {
    fn drop(&mut self) {
        self.0.release();
    }
}

#[test]
fn scheduled_comment_backlog_drains_without_another_poll_or_historical_banners() {
    let (f, trace, _) = detail_fixture(plain_comment);
    trace.comments(40);
    f.service.running.store(true, Ordering::SeqCst);
    f.service.schedule_poll();
    wait_for_comment_backlog(|| f.service.snapshot()["accounts"][0]["unreadComplete"] == true);
    assert_eq!(trace.body_calls.load(Ordering::SeqCst), 40);
    assert_eq!(trace.feed_calls.load(Ordering::SeqCst), 1);
    assert_eq!(trace.profile_calls.load(Ordering::SeqCst), 1);
    assert_eq!(f.clock.load(Ordering::SeqCst), 1000);
    assert!(arrivals(&f).is_empty());
}

#[test]
fn scheduled_comment_backlog_has_one_owner_and_does_not_block_regular_poll() {
    let gate = Arc::new(Gate::default());
    let incoming = gate.clone();
    let (f, trace, id) = detail_fixture(move |id| {
        if id == 17 {
            incoming.enter();
        }
        plain_comment(id)
    });
    let _release = BacklogGateRelease(gate.clone());
    trace.comments(40);
    f.service.running.store(true, Ordering::SeqCst);
    f.service.schedule_poll();
    gate.wait(1);
    assert!(!f
        .service
        .state
        .lock()
        .unwrap()
        .scheduled_notifications
        .contains(&id));
    for _ in 0..8 {
        f.service.schedule_comment_backlog(&id);
    }
    assert_eq!(f.service.state.lock().unwrap().scheduled_comments.len(), 1);
    f.advance(POLL_MS);
    f.service.schedule_poll();
    wait_for_comment_backlog(|| {
        trace.feed_calls.load(Ordering::SeqCst) == 2
            && !f
                .service
                .state
                .lock()
                .unwrap()
                .scheduled_notifications
                .contains(&id)
    });
    assert_eq!(gate.state.lock().unwrap().0, 1);
    assert_eq!(trace.body_calls.load(Ordering::SeqCst), 17);
    gate.release();
    wait_for_comment_backlog(|| {
        f.service
            .state
            .lock()
            .unwrap()
            .scheduled_comments
            .is_empty()
    });
    assert_eq!(f.service.snapshot()["accounts"][0]["unreadComplete"], true);
    assert!(arrivals(&f).is_empty());
}

#[test]
fn scheduled_comment_backlog_stops_at_server_backoff_without_hot_retry() {
    let (f, trace, id) = detail_fixture(|id| {
        if id >= 17 {
            Err(ProviderError {
                message: "private server response".into(),
                status: Some(429),
                retry_after_ms: Some(180_000),
            })
        } else {
            plain_comment(id)
        }
    });
    trace.comments(40);
    f.service.running.store(true, Ordering::SeqCst);
    f.service.schedule_poll();
    wait_for_comment_backlog(|| {
        trace.body_calls.load(Ordering::SeqCst) == 17
            && f.service
                .state
                .lock()
                .unwrap()
                .scheduled_comments
                .is_empty()
    });
    for _ in 0..8 {
        f.service.schedule_comment_backlog(&id);
    }
    assert_eq!(trace.body_calls.load(Ordering::SeqCst), 17);
    let snapshot = f.service.snapshot();
    assert_eq!(snapshot["accounts"][0]["unreadFailedComments"], 1);
    assert_eq!(snapshot["accounts"][0]["loadingUnread"], false);
    assert!(!serde_json::to_string(&snapshot)
        .unwrap()
        .contains("private server response"));
}

#[test]
fn scheduled_comment_backlog_observes_feed_server_deadlines_between_requests() {
    for rate_limited in [false, true] {
        let gate = Arc::new(Gate::default());
        let incoming = gate.clone();
        let (f, trace, id) = detail_fixture(move |id| {
            if id == 17 {
                incoming.enter();
            }
            plain_comment(id)
        });
        let _release = BacklogGateRelease(gate.clone());
        trace.comments(40);
        f.service.running.store(true, Ordering::SeqCst);
        f.service.schedule_poll();
        gate.wait(1);
        {
            let mut state = f.service.state.lock().unwrap();
            let request = state.notification_requests.get_mut(&id).unwrap();
            request.rate_limited = rate_limited;
            request.next_retry_at = 91_000;
            request.retry_after_until = if rate_limited { 0 } else { 91_000 };
        }
        gate.release();
        wait_for_comment_backlog(|| {
            f.service
                .state
                .lock()
                .unwrap()
                .scheduled_comments
                .is_empty()
        });
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 17);
        f.clock.store(90_999, Ordering::SeqCst);
        f.service.schedule_comment_backlog(&id);
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 17);
        f.clock.store(91_000, Ordering::SeqCst);
        f.service.schedule_comment_backlog(&id);
        wait_for_comment_backlog(|| f.service.snapshot()["accounts"][0]["unreadComplete"] == true);
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 40);
        assert_eq!(trace.feed_calls.load(Ordering::SeqCst), 1);
    }
}

#[test]
fn scheduled_comment_backlog_does_not_wait_for_ordinary_feed_error_backoff() {
    let gate = Arc::new(Gate::default());
    let incoming = gate.clone();
    let (f, trace, id) = detail_fixture(move |id| {
        if id == 17 {
            incoming.enter();
        }
        plain_comment(id)
    });
    let _release = BacklogGateRelease(gate.clone());
    trace.comments(40);
    f.service.running.store(true, Ordering::SeqCst);
    f.service.schedule_poll();
    gate.wait(1);
    f.service
        .state
        .lock()
        .unwrap()
        .notification_requests
        .get_mut(&id)
        .unwrap()
        .next_retry_at = 91_000;
    gate.release();
    wait_for_comment_backlog(|| f.service.snapshot()["accounts"][0]["unreadComplete"] == true);
    assert_eq!(trace.body_calls.load(Ordering::SeqCst), 40);
    assert_eq!(f.clock.load(Ordering::SeqCst), 1000);
}

#[test]
fn scheduled_comment_backlog_stops_when_fixture_cannot_make_progress() {
    let details = Arc::new(AtomicU64::new(0));
    let calls = details.clone();
    let f = Fixture::new(move |request| match text(&request, "method") {
        "notifications" => ok(json!({"items":[comment_item(&request,"pending",1,false)]})),
        "enrichNotificationComments" => {
            calls.fetch_add(1, Ordering::SeqCst);
            ok(request["items"].clone())
        }
        _ => default_response(&request),
    });
    f.account("atlassian");
    f.service.running.store(true, Ordering::SeqCst);
    f.service.schedule_poll();
    wait_for_comment_backlog(|| {
        details.load(Ordering::SeqCst) == 4
            && f.service
                .state
                .lock()
                .unwrap()
                .scheduled_comments
                .is_empty()
    });
    assert_eq!(details.load(Ordering::SeqCst), 4);
    assert_eq!(
        f.service.snapshot()["accounts"][0]["unreadPendingComments"],
        1
    );
}

#[test]
fn scheduled_comment_backlog_cancels_late_results_after_stop_or_account_removal() {
    for remove in [false, true] {
        let gate = Arc::new(Gate::default());
        let incoming = gate.clone();
        let (f, trace, id) = detail_fixture(move |id| {
            if id == 17 {
                incoming.enter();
            }
            plain_comment(id)
        });
        let _release = BacklogGateRelease(gate.clone());
        trace.comments(40);
        f.service.running.store(true, Ordering::SeqCst);
        f.service.schedule_poll();
        gate.wait(1);
        if remove {
            f.service.remove_account(&id).unwrap();
        } else {
            f.service.stop();
        }
        let published = f.events.lock().unwrap().len();
        gate.release();
        wait_for_comment_backlog(|| {
            f.service
                .state
                .lock()
                .unwrap()
                .scheduled_comments
                .is_empty()
        });
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 17);
        assert_eq!(f.events.lock().unwrap().len(), published);
        assert!(arrivals(&f).is_empty());
    }
}
