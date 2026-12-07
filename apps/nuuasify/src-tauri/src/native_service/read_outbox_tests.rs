// Included in NativeService's fixture module. These expectations replace the
// former "one fast retry, then roll back" contract at the user's request.
#[test]
fn outbox_transient_failure_stays_read_until_the_server_acknowledges() {
    let failing = Arc::new(AtomicBool::new(true));
    let fail = failing.clone();
    let server_read = Arc::new(AtomicBool::new(false));
    let read = server_read.clone();
    let calls = Arc::new(AtomicU64::new(0));
    let writes = calls.clone();
    let f = Fixture::new(move |request| match text(&request, "method") {
        "markRead" => {
            writes.fetch_add(1, Ordering::SeqCst);
            if fail.load(Ordering::SeqCst) { return error("temporary failure", Some(503), None); }
            read.store(request["read"] == true, Ordering::SeqCst);
            ok(Value::Null)
        }
        "notifications" => ok(json!({"items":[item(&request,"one",read.load(Ordering::SeqCst))]})),
        _ => default_response(&request),
    });
    let id = f.account("atlassian");
    f.service.refresh(0);
    f.events.lock().unwrap().clear();
    f.service.mark_read(&json!({"accountId":id,"ids":["one"],"read":true})).unwrap();
    let pending = f.service.snapshot();
    assert_eq!(pending["notifications"][0]["read"], true);
    assert_eq!(pending["accounts"][0]["pendingReadCount"], 1);
    assert_eq!(pending["accounts"][0]["readSyncNeedsAttention"], true);
    f.service.refresh(0); // A stale server response must not resurrect the row.
    assert_eq!(f.service.snapshot()["notifications"][0]["read"], true);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    failing.store(false, Ordering::SeqCst);
    f.advance(300_001);
    f.service.refresh(0);
    let result = f.service.snapshot();
    let no_rollback = f.events.lock().unwrap().iter().filter(|(name, _)| name == "changed")
        .all(|(_, snapshot)| snapshot["notifications"][0]["read"] == true);
    let actual = json!({"pendingRead":pending["notifications"][0]["read"],"pendingCount":pending["accounts"][0]["pendingReadCount"],"read":result["notifications"][0]["read"],"pendingAfter":result["accounts"][0]["pendingReadCount"],"noRollback":no_rollback,"writes":calls.load(Ordering::SeqCst)});
    println!("OUTBOX_OBSERVATION {}", json!({"id":"READ-RECOVERY","actual":actual}));
    assert_eq!(actual, json!({"pendingRead":true,"pendingCount":1,"read":true,"pendingAfter":0,"noRollback":true,"writes":2}));
    assert!(f.service.read_outbox.lock().unwrap().entries.is_empty());
    assert_eq!(result["accounts"][0]["readSyncNeedsAttention"], false);
}

#[test]
fn outbox_notice_hides_ordinary_inflight_writes_but_shows_offline_changes() {
    let gate = Arc::new(Gate::default());
    let incoming = gate.clone();
    let f = Fixture::new(move |request| {
        if request["method"] == "markRead" { incoming.enter(); }
        default_response(&request)
    });
    let _release = BacklogGateRelease(gate.clone());
    let id = f.account("atlassian");
    f.service.refresh(0);
    assert_eq!(f.service.snapshot()["accounts"][0]["readSyncNeedsAttention"], false);
    let service = f.service.clone(); let account_id = id.clone();
    let write = thread::spawn(move || service.mark_read(&json!({"accountId":account_id,"ids":["one"],"read":true})).unwrap());
    gate.wait(1);
    let inflight = f.service.snapshot();
    assert_eq!(inflight["accounts"][0]["pendingReadCount"], 1);
    assert_eq!(inflight["accounts"][0]["readSyncNeedsAttention"], false);
    assert_eq!(inflight["notifications"][0]["read"], true);
    gate.release(); write.join().unwrap();
    assert_eq!(f.service.snapshot()["accounts"][0]["readSyncNeedsAttention"], false);
    assert!(f.events.lock().unwrap().iter().filter(|(name,_)| name == "changed")
        .all(|(_,s)| s["accounts"][0]["readSyncNeedsAttention"] == false));
    f.service.set_online(false, false);
    f.service.mark_read(&json!({"accountId":id,"ids":["one"],"read":false})).unwrap();
    assert_eq!(f.service.snapshot()["accounts"][0]["readSyncNeedsAttention"], true);
    f.service.set_online(true, false);
    assert_eq!(f.service.snapshot()["accounts"][0]["readSyncNeedsAttention"], false);
}

#[test]
fn outbox_restarts_from_disk_and_keeps_only_the_latest_choice() {
    let state = Arc::new(AtomicBool::new(false));
    let read = state.clone();
    let f = Fixture::new(move |request| match text(&request, "method") {
        "markRead" => { read.store(request["read"] == true, Ordering::SeqCst); ok(Value::Null) }
        "notifications" => ok(json!({"items":[item(&request,"one",read.load(Ordering::SeqCst))]})),
        _ => default_response(&request),
    });
    let cipher = || crate::storage::Cipher::with_key("AAAAAAAAAAAAAAAAAAAAAA==").unwrap();
    *f.store.lock().unwrap() = AccountStore::with_cipher(f.path.clone(), cipher()).unwrap();
    let id = crate::account_store::add(&f.store,
        &json!({"provider":"gitlab","baseUrl":"https://git.example.com","token":"synthetic-private-token","storage":"keychain"}),
        &json!({"userId":"self","name":"Sample"})).unwrap();
    f.service.refresh(0);
    f.service.set_online(false, false);
    for read in [true, false, true] {
        f.service.mark_read(&json!({"accountId":id,"ids":["one"],"read":read})).unwrap();
    }
    f.service.stop();
    let reopened_store = Arc::new(Mutex::new(AccountStore::with_cipher(f.path.clone(), cipher()).unwrap()));
    let clock = f.clock.clone();
    let restarted = NativeService::with_backends(reopened_store, f.service.providers.clone(), Arc::new(|_, _| {}), Arc::new(move || clock.load(Ordering::SeqCst)));
    let saved = restarted.read_outbox.lock().unwrap().value();
    assert_eq!(saved.as_array().unwrap().len(), 1);
    assert!(!saved.to_string().contains("synthetic-private-token"));
    restarted.refresh(0);
    let result = restarted.snapshot();
    let actual = json!({"savedCount":saved.as_array().unwrap().len(),"savedRead":saved[0]["read"],"read":result["notifications"][0]["read"],"pendingAfter":result["accounts"][0]["pendingReadCount"]});
    println!("OUTBOX_OBSERVATION {}",json!({"id":"READ-RESTART","actual":actual}));
    assert_eq!(actual,json!({"savedCount":1,"savedRead":true,"read":true,"pendingAfter":0}));
    restarted.stop();
}

#[test]
fn outbox_late_reply_cannot_overwrite_a_newer_unread_choice() {
    let gate = Arc::new(Gate::default());
    let incoming = gate.clone();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let writes = calls.clone();
    let f = Fixture::new(move |request| {
        if request["method"] == "markRead" {
            let first = { let mut writes = writes.lock().unwrap(); writes.push(request["read"].clone()); writes.len() == 1 };
            if first { incoming.enter(); }
        }
        default_response(&request)
    });
    let _release = BacklogGateRelease(gate.clone());
    let id = f.account("gitlab");
    f.service.refresh(0);
    let service = f.service.clone(); let first_id = id.clone();
    let first = thread::spawn(move || service.mark_read(&json!({"accountId":first_id,"ids":["one"],"read":true})).unwrap());
    gate.wait(1);
    let latest = f.service.mark_read(&json!({"accountId":id,"ids":["one"],"read":false})).unwrap();
    assert_eq!(latest["notifications"][0]["read"],false);
    gate.release(); first.join().unwrap();
    let after_old = f.service.snapshot()["notifications"][0]["read"].clone();
    f.service.flush_read_outbox(&id);
    let actual = json!({"afterOld":after_old,"read":f.service.snapshot()["notifications"][0]["read"],"writes":*calls.lock().unwrap()});
    println!("OUTBOX_OBSERVATION {}",json!({"id":"READ-LATEST","actual":actual}));
    assert_eq!(actual,json!({"afterOld":false,"read":false,"writes":[true,false]}));
}

#[test]
fn outbox_auth_failures_pause_but_online_recovery_retries_transient_failures() {
    for status in [None,Some(401),Some(403),Some(503)] {
        let calls=Arc::new(AtomicU64::new(0)); let writes=calls.clone();
        let f=Fixture::new(move |request| {
            if request["method"]=="markRead" { writes.fetch_add(1,Ordering::SeqCst); return error("rejected",status,None); }
            default_response(&request)
        });
        let id=f.account("atlassian"); f.service.refresh(0);
        f.service.mark_read(&json!({"accountId":id,"ids":["one"],"read":true})).unwrap();
        f.service.set_online(false,false); f.advance(300_001); f.service.refresh(0);
        assert_eq!(calls.load(Ordering::SeqCst),1);
        f.service.set_online(true,true);
        let paused=matches!(status,Some(401|403));
        assert_eq!(calls.load(Ordering::SeqCst),if paused {1} else {2});
        assert_eq!(f.service.snapshot()["notifications"][0]["read"],true);
        assert_eq!(f.service.snapshot()["accounts"][0]["readSyncError"].is_string(),paused);
    }
}

#[test]
fn outbox_storage_failure_does_not_accept_a_read_and_removed_accounts_never_replay() {
    use std::os::unix::fs::PermissionsExt;
    let calls=Arc::new(AtomicU64::new(0)); let writes=calls.clone();
    let f=Fixture::new(move |request| { if request["method"]=="markRead" { writes.fetch_add(1,Ordering::SeqCst); } default_response(&request) });
    let id=f.account("gitlab"); f.service.refresh(0);
    // Fail durable storage without deleting or replacing any existing file.
    std::fs::create_dir_all(&f.path).unwrap();
    std::fs::set_permissions(&f.path, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::write(f.path.join("blocked-directory"),b"not a directory").unwrap();
    f.store.lock().unwrap().directory=f.path.join("blocked-directory");
    assert!(f.service.mark_read(&json!({"accountId":id,"ids":["one"],"read":true})).is_err());
    assert_eq!(f.service.snapshot()["notifications"][0]["read"],false);
    assert!(f.service.read_outbox.lock().unwrap().entries.is_empty());
    f.store.lock().unwrap().directory=f.path.clone();
    f.service.set_online(false,false);
    f.service.mark_read(&json!({"accountId":id,"ids":["one"],"read":true})).unwrap();
    f.service.remove_account(&id).unwrap(); f.service.set_online(true,true);
    assert!(f.service.read_outbox.lock().unwrap().entries.is_empty());
    assert_eq!(f.store.lock().unwrap().read_outbox(), json!([]));
    f.service.flush_read_outbox(&id);
    assert_eq!(calls.load(Ordering::SeqCst),0);
    assert_eq!(f.service.snapshot()["notifications"],json!([]));
}

#[test]
fn outbox_corrupt_journal_is_not_silently_overwritten() {
    let mut queue=ReadOutbox::load(json!({"unexpected":true}));
    assert!(queue.enqueue("account",&[json!("one")],true).is_err());
    assert!(queue.load_error.is_some());
}

#[test]
fn outbox_server_deadline_survives_restart_reconnect_and_new_intentions() {
    let calls=Arc::new(AtomicU64::new(0)); let writes=calls.clone();
    let f=Fixture::new(move |request| {
        if request["method"]=="markRead" { writes.fetch_add(1,Ordering::SeqCst); return error("server wait",Some(429),Some(90_000)); }
        default_response(&request)
    });
    let id=f.account("gitlab"); f.service.refresh(0);
    f.service.mark_read(&json!({"accountId":id,"ids":["one"],"read":true})).unwrap();
    let clock=f.clock.clone();
    let restarted=NativeService::with_backends(f.store.clone(),f.service.providers.clone(),Arc::new(|_,_|{}),Arc::new(move ||clock.load(Ordering::SeqCst)));
    assert!(restarted.retry_account(&id).is_err());
    restarted.set_online(false,false);restarted.set_online(true,true);
    let mut queue=restarted.read_outbox.lock().unwrap().clone();
    queue.enqueue(&id,&[json!("one")],false).unwrap();
    assert_eq!(queue.entries[0].server_until,91_000);
    assert!(queue.due(&id,90_999).is_empty());
    assert_eq!(calls.load(Ordering::SeqCst),1);
    restarted.stop();
}

#[test]
fn outbox_retained_cache_rows_are_not_server_acknowledgements() {
    let feeds=Arc::new(AtomicU64::new(0));let count=feeds.clone();
    let f=Fixture::new(move |request| {
        if request["method"]=="notifications" {
            let id=if count.fetch_add(1,Ordering::SeqCst)==0 {"one"}else{"recent"};
            return ok(json!({"items":[item(&request,id,false)]}));
        }
        default_response(&request)
    });
    let id=f.account("gitlab"); f.service.refresh(0);
    f.service.mark_read(&json!({"accountId":id,"ids":["one"],"read":true})).unwrap();
    f.service.state.lock().unwrap().notifications.get_mut(&id).unwrap().history_loaded=true;
    f.service.sync_account(&id,0);
    assert_eq!(f.service.read_outbox.lock().unwrap().entries.len(),1,"a locally retained read is not a server receipt");
    feeds.store(0,Ordering::SeqCst);
    let clock=f.clock.clone();
    let restarted=NativeService::with_backends(f.store.clone(),f.service.providers.clone(),Arc::new(|_,_|{}),Arc::new(move||clock.load(Ordering::SeqCst)));
    restarted.refresh(0);
    assert_eq!(restarted.snapshot()["notifications"][0]["read"],true,"a stale old row stays read after restart");
    restarted.stop();
}

#[test]
fn outbox_receipt_is_not_committed_when_the_rest_of_the_feed_fails() {
    let profile_fail=Arc::new(AtomicBool::new(false));let fail=profile_fail.clone();
    let server_read=Arc::new(AtomicBool::new(false));let read=server_read.clone();
    let f=Fixture::new(move |request|match text(&request,"method") {
        "markRead"=>error("timeout after write",None,None),
        "profile" if fail.load(Ordering::SeqCst)=>error("profile unavailable",Some(503),None),
        "notifications"=>ok(json!({"items":[item(&request,"one",read.load(Ordering::SeqCst))]})),
        _=>default_response(&request)
    });
    let id=f.account("gitlab");f.service.refresh(0);
    f.service.mark_read(&json!({"accountId":id,"ids":["one"],"read":true})).unwrap();
    server_read.store(true,Ordering::SeqCst);profile_fail.store(true,Ordering::SeqCst);f.advance(3_600_001);
    f.service.sync_account(&id,0);
    assert_eq!(f.service.snapshot()["notifications"][0]["read"],true);
    assert_eq!(f.service.read_outbox.lock().unwrap().entries.len(),1,"a failed composite refresh keeps the saved intention");
}

#[test]
fn outbox_carries_an_existing_feed_server_deadline_into_its_durable_record() {
    let writes=Arc::new(AtomicU64::new(0));let calls=writes.clone();
    let f=Fixture::new(move |request|{ if request["method"]=="markRead" { calls.fetch_add(1,Ordering::SeqCst); } default_response(&request) });
    let id=f.account("gitlab");f.service.refresh(0);
    f.service.state.lock().unwrap().notification_requests.entry(id.clone()).or_default().fail(1000,&ProviderError {message:"server wait".into(),status:Some(503),retry_after_ms:Some(90_000)});
    f.service.mark_read(&json!({"accountId":id,"ids":["one"],"read":true})).unwrap();
    let clock=f.clock.clone();
    let restarted=NativeService::with_backends(f.store.clone(),f.service.providers.clone(),Arc::new(|_,_|{}),Arc::new(move||clock.load(Ordering::SeqCst)));
    assert_eq!(restarted.read_outbox.lock().unwrap().entries[0].server_until,91_000);
    assert!(restarted.retry_account(&id).is_err());
    restarted.set_online(false,false);restarted.set_online(true,true);
    assert_eq!(writes.load(Ordering::SeqCst),0);
    restarted.stop();
}
