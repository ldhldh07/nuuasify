struct UnreadRaceGateRelease(Arc<Gate>);

impl Drop for UnreadRaceGateRelease {
    fn drop(&mut self) {
        self.0.release();
    }
}

#[test]
fn unread_repeat_scan_restarts_pending_offsets_after_a_read_between_pages() {
    let pending = Arc::new(Mutex::new(vec!["a", "b", "c", "d"]));
    let server_pending = pending.clone();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let server_requests = requests.clone();
    let mut f = Fixture::new(move |request| match text(&request, "method") {
        "notifications" => ok(json!({
            "items":[item(&request,"recent",true)],"continuation":{"pending":6}
        })),
        "unreadNotifications" => {
            server_requests
                .lock()
                .unwrap()
                .push(request["continuation"].clone());
            let page = request["continuation"]["pending"].as_u64().unwrap_or(1) as usize;
            let pending = server_pending.lock().unwrap();
            let start = ((page - 1) * 2).min(pending.len());
            let end = (start + 2).min(pending.len());
            let items = pending[start..end]
                .iter()
                .map(|id| item(&request, id, false))
                .collect::<Vec<_>>();
            ok(json!({
                "items":items,
                "continuation":if end < pending.len() { json!({"pending":page+1}) } else { Value::Null }
            }))
        }
        "markRead" => {
            let ids = request["ids"].as_array().unwrap();
            server_pending
                .lock()
                .unwrap()
                .retain(|id| !ids.iter().any(|value| value.as_str() == Some(*id)));
            ok(Value::Null)
        }
        _ => default_response(&request),
    });

    let published_page = Arc::new(Gate::default());
    let hold_page = published_page.clone();
    let page_requests = requests.clone();
    let events = f.events.clone();
    let clock = f.clock.clone();
    let hold_once = AtomicBool::new(true);
    f.service = NativeService::with_backends(
        f.store.clone(),
        f.service.providers.clone(),
        Arc::new(move |event, value| {
            let hold = event == "changed"
                && page_requests.lock().unwrap().len() == 3
                && value["accounts"][0]["loadingUnread"] == true
                && value["accounts"][0]["syncing"] == false
                && hold_once.swap(false, Ordering::SeqCst);
            events.lock().unwrap().push((event.into(), value));
            if hold {
                hold_page.enter();
            }
        }),
        Arc::new(move || clock.load(Ordering::SeqCst)),
    );
    let id = f.account("gitlab");
    f.service.refresh(0);
    assert_eq!(requests.lock().unwrap().len(), 2);
    assert_eq!(f.service.snapshot()["accounts"][0]["unreadComplete"], true);

    let _release_page = UnreadRaceGateRelease(published_page.clone());
    let service = f.service.clone();
    let (refresh_tx, refresh_rx) = mpsc::channel();
    let refresh = thread::spawn(move || {
        service.refresh(0);
        refresh_tx.send(()).unwrap();
    });
    published_page.wait(1);

    let service = f.service.clone();
    let read_id = id.clone();
    let (read_tx, read_rx) = mpsc::channel();
    let read = thread::spawn(move || {
        let result = service.mark_read(&json!({"accountId":read_id,"ids":["a"],"read":true}));
        read_tx.send(result).unwrap();
    });
    // The actual read command enters its mutation before publishing. Hold the
    // prior page publication so this race is deterministic without changing state.
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !f.service.state.lock().unwrap().mutations.contains(&id) {
        assert!(
            std::time::Instant::now() < deadline,
            "read never entered its mutation"
        );
        thread::yield_now();
    }
    published_page.release();
    read_rx
        .recv_timeout(Duration::from_secs(5))
        .unwrap()
        .unwrap();
    refresh_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    read.join().unwrap();
    refresh.join().unwrap();

    let requests = requests.lock().unwrap();
    assert!(
        requests[3].is_null(),
        "a read shifts pending offsets; restart from the first page"
    );
    assert_eq!(*pending.lock().unwrap(), vec!["b", "c", "d"]);
    let snapshot = f.service.snapshot();
    let unread = snapshot["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["read"] == false)
        .map(|item| text(item, "id"))
        .collect::<HashSet<_>>();
    assert_eq!(unread, HashSet::from(["b", "c", "d"]));
    assert_eq!(snapshot["accounts"][0]["unreadComplete"], true);
    assert!(!f
        .events
        .lock()
        .unwrap()
        .iter()
        .any(|(event, _)| event == "new-notifications"));
}

#[test]
fn unread_inflight_page_cannot_restore_removed_or_offline_account_state() {
    for remove_account in [false, true] {
        let page = Arc::new(Gate::default());
        let incoming = page.clone();
        let calls = Arc::new(AtomicU64::new(0));
        let server_calls = calls.clone();
        let f = Fixture::new(move |request| match text(&request, "method") {
            "notifications" => ok(json!({
                "items":[item(&request,"recent",true)],"continuation":{"pending":6}
            })),
            "unreadNotifications" => {
                server_calls.fetch_add(1, Ordering::SeqCst);
                incoming.enter();
                ok(json!({"items":[item(&request,"late",false)],"continuation":{"pending":2}}))
            }
            _ => default_response(&request),
        });
        let id = f.account("gitlab");
        let _release_page = UnreadRaceGateRelease(page.clone());
        let service = f.service.clone();
        let (done_tx, done_rx) = mpsc::channel();
        let worker = thread::spawn(move || {
            service.refresh(0);
            done_tx.send(()).unwrap();
        });
        page.wait(1);
        if remove_account {
            f.service.remove_account(&id).unwrap();
        } else {
            f.service.set_online(false, false);
        }
        page.release();
        done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        worker.join().unwrap();
        let snapshot = f.service.snapshot();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(!snapshot["notifications"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["id"] == "late"));
        if remove_account {
            assert!(snapshot["accounts"].as_array().unwrap().is_empty());
            assert!(snapshot["notifications"].as_array().unwrap().is_empty());
        } else {
            assert_eq!(snapshot["online"], false);
            assert_eq!(snapshot["accounts"][0]["unreadComplete"], false);
            assert_eq!(snapshot["accounts"][0]["loadingUnread"], false);
        }
        assert!(!f
            .events
            .lock()
            .unwrap()
            .iter()
            .any(|(event, _)| event == "new-notifications"));
    }
}

fn assert_completed_rescan_keeps_read_coverage(fail_read: bool) {
    let pending = Arc::new(Mutex::new(vec!["a", "b", "c", "d"]));
    let server_pending = pending.clone();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let server_requests = requests.clone();
    let writes = Arc::new(AtomicU64::new(0));
    let server_writes = writes.clone();
    let mut f = Fixture::new(move |request| match text(&request, "method") {
        "notifications" => ok(json!({
            "items":[item(&request,"recent",true)],"continuation":{"after":"history"}
        })),
        "unreadNotifications" => {
            server_requests
                .lock()
                .unwrap()
                .push(request["continuation"].clone());
            let page = request["continuation"]["after"]
                .as_str()
                .unwrap_or("1")
                .parse::<usize>()
                .unwrap();
            let pending = server_pending.lock().unwrap();
            let start = ((page - 1) * 2).min(pending.len());
            let end = (start + 2).min(pending.len());
            let items = pending[start..end]
                .iter()
                .map(|id| item(&request, id, false))
                .collect::<Vec<_>>();
            ok(
                json!({"items":items,"continuation":if end < pending.len() { json!({"after":(page+1).to_string()}) } else { Value::Null }}),
            )
        }
        "markRead" => {
            server_writes.fetch_add(1, Ordering::SeqCst);
            if fail_read {
                return error("synthetic read server failure", Some(500), None);
            }
            let ids = request["ids"].as_array().unwrap();
            server_pending
                .lock()
                .unwrap()
                .retain(|id| !ids.iter().any(|value| value.as_str() == Some(*id)));
            ok(Value::Null)
        }
        _ => default_response(&request),
    });
    let published_page = Arc::new(Gate::default());
    let hold_page = published_page.clone();
    let page_requests = requests.clone();
    let events = f.events.clone();
    let clock = f.clock.clone();
    let hold_once = AtomicBool::new(true);
    f.service = NativeService::with_backends(
        f.store.clone(),
        f.service.providers.clone(),
        Arc::new(move |event, value| {
            let hold = event == "changed"
                && page_requests.lock().unwrap().len() == 3
                && value["accounts"][0]["loadingUnread"] == true
                && value["accounts"][0]["syncing"] == false
                && hold_once.swap(false, Ordering::SeqCst);
            events.lock().unwrap().push((event.into(), value));
            if hold {
                hold_page.enter();
            }
        }),
        Arc::new(move || clock.load(Ordering::SeqCst)),
    );
    let waits = f.capture_read_retry_waits();
    let id = f.account("atlassian");
    f.service.refresh(0);
    assert_eq!(
        f.service.snapshot()["accounts"][0]["unreadScanComplete"],
        true
    );
    assert_eq!(requests.lock().unwrap().len(), 2);
    pending.lock().unwrap().push("new");
    f.events.lock().unwrap().clear();
    let _release_page = UnreadRaceGateRelease(published_page.clone());
    let service = f.service.clone();
    let refresh = thread::spawn(move || service.refresh(0));
    published_page.wait(1);
    assert_eq!(
        f.service.snapshot()["accounts"][0]["unreadScanComplete"],
        true,
        "a rescan retains prior complete coverage"
    );
    let service = f.service.clone();
    let read_id = id.clone();
    let read = thread::spawn(move || {
        service.mark_read(&json!({"accountId":read_id,"ids":["a"],"read":true}))
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !f.service.state.lock().unwrap().mutations.contains(&id) {
        assert!(
            std::time::Instant::now() < deadline,
            "read did not enter its mutation"
        );
        thread::yield_now();
    }
    let during_mutation = f.service.snapshot();
    published_page.release();
    let read_result = read.join().unwrap();
    refresh.join().unwrap();
    assert_eq!(
        during_mutation["accounts"][0]["unreadScanComplete"], true,
        "read activity must not invalidate previously complete coverage"
    );
    assert_eq!(during_mutation["accounts"][0]["unreadComplete"], true);
    assert!(
        requests.lock().unwrap()[3].is_null(),
        "read-shifted offsets must restart from page one"
    );
    let snapshot = f.service.snapshot();
    let unread = snapshot["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["read"] == false)
        .map(|item| text(item, "id"))
        .collect::<HashSet<_>>();
    assert_eq!(
        unread,
        if fail_read {
            HashSet::from(["a", "b", "c", "d", "new"])
        } else {
            HashSet::from(["b", "c", "d", "new"])
        }
    );
    assert_eq!(snapshot["accounts"][0]["unreadScanComplete"], true);
    assert_eq!(snapshot["accounts"][0]["unreadError"], Value::Null);
    assert_eq!(snapshot["accounts"][0]["checkingUnread"], false);
    assert_eq!(writes.load(Ordering::SeqCst), if fail_read { 2 } else { 1 });
    assert_eq!(
        *waits.lock().unwrap(),
        if fail_read {
            vec![Duration::from_secs(1)]
        } else {
            vec![]
        }
    );
    if fail_read {
        assert_eq!(read_result.unwrap_err(), "synthetic read server failure");
    } else {
        assert!(read_result.is_ok());
    }
    assert!(f
        .events
        .lock()
        .unwrap()
        .iter()
        .filter(|(name, _)| name == "changed")
        .all(|(_, value)| value["accounts"][0]["unreadScanComplete"] == true));
    assert!(arrivals(&f).is_empty());
}

#[test]
fn completed_unread_rescan_keeps_coverage_during_successful_read() {
    assert_completed_rescan_keeps_read_coverage(false);
}

#[test]
fn completed_unread_rescan_keeps_coverage_after_failed_read() {
    assert_completed_rescan_keeps_read_coverage(true);
}

#[test]
fn completed_unread_rescan_error_invalidates_previous_coverage() {
    let scans = Arc::new(AtomicU64::new(0));
    let server_scans = scans.clone();
    let f = Fixture::new(move |request| match text(&request, "method") {
        "notifications" => {
            ok(json!({"items":[item(&request,"recent",true)],"continuation":{"after":"history"}}))
        }
        "unreadNotifications" => {
            if server_scans.fetch_add(1, Ordering::SeqCst) == 0 {
                ok(json!({"items":[item(&request,"old",false)]}))
            } else {
                error("synthetic unread server failure", Some(500), None)
            }
        }
        _ => default_response(&request),
    });
    f.account("atlassian");
    f.service.refresh(0);
    assert_eq!(
        f.service.snapshot()["accounts"][0]["unreadScanComplete"],
        true
    );
    f.service.refresh(0);
    let snapshot = f.service.snapshot();
    assert_eq!(snapshot["accounts"][0]["unreadScanComplete"], false);
    assert_eq!(snapshot["accounts"][0]["unreadComplete"], false);
    assert_eq!(snapshot["accounts"][0]["checkingUnread"], false);
    assert_eq!(
        snapshot["accounts"][0]["unreadError"],
        "synthetic unread server failure"
    );
    assert!(snapshot["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["id"] == "old" && item["read"] == false));
    f.service.refresh(0);
    assert_eq!(
        scans.load(Ordering::SeqCst),
        2,
        "ordinary retries keep the scan error backoff"
    );
}
