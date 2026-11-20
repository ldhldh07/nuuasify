use super::*;
use model::ClientError;
use std::{fs, sync::atomic::AtomicUsize};

#[derive(Default)]
struct Source {
    values: Mutex<(Value, Value)>,
    refreshes: AtomicUsize,
}
impl WorkSource for Source {
    fn snapshot(&self) -> (Value, Value) {
        self.values.lock().unwrap().clone()
    }
    fn refresh(&self) {
        self.refreshes.fetch_add(1, Ordering::SeqCst);
    }
}
#[derive(Default)]
struct Client {
    calls: AtomicUsize,
    uncertain: AtomicBool,
    before_permit: Mutex<Option<Box<dyn Fn() + Send>>>,
}
impl OrcaClient for Client {
    fn repositories(&self) -> Result<Vec<Repository>, String> {
        Ok(vec![repo()])
    }
    fn execute(
        &self,
        _: &Job,
        _: &Repository,
        _: &str,
        permit: &(dyn Fn() -> bool + Sync),
    ) -> Result<Receipt, ClientError> {
        if let Some(before) = self.before_permit.lock().unwrap().take() {
            before();
        }
        if !permit() {
            return Err(ClientError {
                message: "permission changed".into(),
                uncertain: false,
            });
        }
        self.calls.fetch_add(1, Ordering::SeqCst);
        if self.uncertain.load(Ordering::SeqCst) {
            return Err(ClientError {
                message: "unknown mutation".into(),
                uncertain: true,
            });
        }
        Ok(Receipt {
            worktree_id: format!("{}::/tmp/synthetic", repo().id),
            worktree_path: "/tmp/synthetic".into(),
            agent_handle: String::new(),
            prompt_outcome: String::new(),
            reused: false,
        })
    }
}
fn repo() -> Repository {
    Repository {
        id: "12345678-1234-4234-8234-123456789abc".into(),
        name: "Synthetic".into(),
        path: "/tmp/synthetic".into(),
        remote: "git.example.test/team/app".into(),
        remote_name: "origin".into(),
    }
}
fn config() -> Config {
    Config {
        enabled: true,
        jira_routes: vec![model::JiraRoute {
            host: "jira.example.test".into(),
            project: "QA".into(),
            repo_id: repo().id,
            title_prefix: String::new(),
        }],
        ..Config::default()
    }
}
fn values(at: u64, keys: &[&str]) -> (Value, Value) {
    (
        json!({"online":true,"accounts":[{"accountId":"a","lastSyncAt":at,"issues":keys.iter().map(|key|json!({"accountId":"a","key":key,"url":format!("https://jira.example.test/browse/{key}"),"title":"Synthetic","assignedToMe":true,"statusCategory":"new"})).collect::<Vec<_>>()}]}),
        json!([{"id":"a","provider":"atlassian","siteHostname":"jira.example.test"}]),
    )
}
struct Fixture {
    path: std::path::PathBuf,
    coordinator: Arc<Coordinator>,
    source: Arc<Source>,
    client: Arc<Client>,
    events: Arc<Mutex<Vec<(String, Value)>>>,
}
impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("nuuasify-orca-{}", uuid::Uuid::new_v4()));
        let source = Arc::new(Source::default());
        let client = Arc::new(Client::default());
        let events = Arc::new(Mutex::new(vec![]));
        let capture = events.clone();
        let coordinator = Coordinator::with_source(
            &path,
            client.clone(),
            source.clone(),
            Arc::new(move |e, v| capture.lock().unwrap().push((e.into(), v))),
        )
        .unwrap();
        Self {
            path,
            coordinator,
            source,
            client,
            events,
        }
    }
    fn enable(&self) {
        self.coordinator
            .request(
                "orca-configure",
                json!({"expectedConfigRevision":1,"config":config()}),
            )
            .unwrap();
    }
    fn set(&self, at: u64, keys: &[&str]) {
        *self.source.values.lock().unwrap() = values(at, keys);
    }
    fn ingest(&self) {
        let (w, a) = self.source.snapshot();
        self.coordinator.ingest(&w, &a, None).unwrap();
    }
    fn job(&self) -> Job {
        self.coordinator
            .state
            .lock()
            .unwrap()
            .journal
            .jobs
            .last()
            .unwrap()
            .clone()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.coordinator.stop();
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn cold_baseline_dedup_and_restart_do_not_recreate_jobs() {
    let f = Fixture::new();
    f.enable();
    f.set(1, &["QA-1"]);
    f.ingest();
    assert_eq!(
        f.coordinator.snapshot()["jobs"].as_array().unwrap().len(),
        0
    );
    f.set(2, &["QA-1", "QA-2"]);
    f.ingest();
    f.ingest();
    assert_eq!(
        f.coordinator.snapshot()["jobs"].as_array().unwrap().len(),
        1
    );
    let job = f.job();
    f.coordinator.execute(job);
    assert_eq!(f.client.calls.load(Ordering::SeqCst), 1);
    assert_eq!(f.job().status, "prepared");
    let restarted = Coordinator::with_source(
        &f.path,
        f.client.clone(),
        f.source.clone(),
        Arc::new(|_, _| {}),
    )
    .unwrap();
    let (w, a) = values(3, &["QA-1", "QA-2"]);
    restarted.ingest(&w, &a, None).unwrap();
    assert_eq!(restarted.snapshot()["jobs"].as_array().unwrap().len(), 1);
    assert_eq!(restarted.snapshot()["jobs"][0]["status"], "prepared");
    restarted.stop();
}
#[test]
fn incomplete_offline_and_failed_queries_never_establish_or_advance_baseline() {
    let f = Fixture::new();
    f.enable();
    let (mut w, a) = values(1, &["QA-1"]);
    for field in ["loading", "truncated"] {
        w["accounts"][0][field] = json!(true);
        f.coordinator.ingest(&w, &a, None).unwrap();
        assert!(f
            .coordinator
            .state
            .lock()
            .unwrap()
            .journal
            .baselines
            .is_empty());
        w["accounts"][0].as_object_mut().unwrap().remove(field);
    }
    w["accounts"][0]["error"] = json!("failed");
    f.coordinator.ingest(&w, &a, None).unwrap();
    assert!(f
        .coordinator
        .state
        .lock()
        .unwrap()
        .journal
        .baselines
        .is_empty());
    w["accounts"][0]["error"] = Value::Null;
    w["online"] = json!(false);
    f.coordinator.ingest(&w, &a, None).unwrap();
    assert!(f
        .coordinator
        .state
        .lock()
        .unwrap()
        .journal
        .baselines
        .is_empty());
    w["online"] = json!(true);
    f.coordinator.ingest(&w, &a, None).unwrap();
    assert!(f.coordinator.snapshot()["jobs"]
        .as_array()
        .unwrap()
        .is_empty());
}
#[test]
fn configuration_revision_conflict_preserves_saved_policy_and_rebaselines_new_triggers() {
    let f = Fixture::new();
    f.enable();
    f.set(1, &["QA-1"]);
    f.ingest();
    let before = f.coordinator.snapshot();
    assert!(f
        .coordinator
        .request(
            "orca-configure",
            json!({"expectedConfigRevision":1,"config":Config::default()})
        )
        .is_err());
    assert_eq!(f.coordinator.snapshot()["config"], before["config"]);
    let mut changed = config();
    changed.assignment_action = Action::Agent;
    f.coordinator
        .request(
            "orca-configure",
            json!({"expectedConfigRevision":2,"config":changed}),
        )
        .unwrap();
    f.set(2, &["QA-1", "QA-2"]);
    f.ingest();
    assert!(f.coordinator.snapshot()["jobs"]
        .as_array()
        .unwrap()
        .is_empty());
}
#[test]
fn missing_route_blocks_until_explicit_safe_retry() {
    let f = Fixture::new();
    f.enable();
    f.set(1, &[]);
    f.ingest();
    f.set(2, &["QA-1"]);
    f.ingest();
    f.coordinator
        .state
        .lock()
        .unwrap()
        .journal
        .config
        .jira_routes
        .clear();
    f.coordinator.state.lock().unwrap().repositories.clear();
    f.coordinator.execute(f.job());
    assert_eq!(f.job().status, "blocked");
    assert_eq!(
        f.coordinator.snapshot()["repositories"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(f.client.calls.load(Ordering::SeqCst), 0);
    f.coordinator.state.lock().unwrap().journal.config = config();
    let id = f.job().id;
    f.coordinator
        .request("orca-retry", json!({"jobId":id}))
        .unwrap();
    f.coordinator.execute(f.job());
    assert_eq!(f.job().status, "prepared");
    assert_eq!(f.client.calls.load(Ordering::SeqCst), 1);
    assert!(f
        .coordinator
        .request("orca-retry", json!({"jobId":id}))
        .is_err());
}
#[test]
fn removed_account_disabled_policy_or_stop_never_dispatch_old_queue() {
    let f = Fixture::new();
    f.enable();
    f.set(1, &[]);
    f.ingest();
    f.set(2, &["QA-1"]);
    f.ingest();
    let job = f.job();
    f.source.values.lock().unwrap().1 = json!([]);
    f.coordinator.execute(job.clone());
    assert_eq!(f.job().status, "failed");
    assert_eq!(f.client.calls.load(Ordering::SeqCst), 0);
    *f.source.values.lock().unwrap() = values(3, &["QA-1"]);
    f.coordinator.state.lock().unwrap().journal.config.enabled = false;
    f.coordinator.execute(job.clone());
    assert_eq!(f.client.calls.load(Ordering::SeqCst), 0);
    f.coordinator.state.lock().unwrap().journal.config.enabled = true;
    f.coordinator.stop();
    f.coordinator.execute(job);
    assert_eq!(f.client.calls.load(Ordering::SeqCst), 0);
}
#[test]
fn unknown_mutation_and_interrupted_journal_never_auto_retry() {
    let f = Fixture::new();
    f.enable();
    f.set(1, &[]);
    f.ingest();
    f.set(2, &["QA-1"]);
    f.ingest();
    f.client.uncertain.store(true, Ordering::SeqCst);
    f.coordinator.execute(f.job());
    assert_eq!(f.job().status, "uncertain");
    assert!(f
        .coordinator
        .request("orca-retry", json!({"jobId":f.job().id}))
        .is_err());
    {
        let mut s = f.coordinator.state.lock().unwrap();
        s.journal.jobs[0].status = "dispatching".into();
        f.coordinator.persist(&mut s).unwrap();
    }
    let restarted = Coordinator::with_source(
        &f.path,
        f.client.clone(),
        f.source.clone(),
        Arc::new(|_, _| {}),
    )
    .unwrap();
    assert_eq!(restarted.snapshot()["jobs"][0]["status"], "uncertain");
    restarted.stop();
}
#[test]
fn reverse_reports_are_idempotent_bounded_and_cannot_restart_failed_agents() {
    let f = Fixture::new();
    f.enable();
    f.set(1, &[]);
    f.ingest();
    f.set(2, &["QA-1"]);
    f.ingest();
    let id = f.job().id;
    {
        let mut s = f.coordinator.state.lock().unwrap();
        let j = &mut s.journal.jobs[0];
        j.action = Action::Agent;
        j.status = "dispatching".into();
    }
    let report = json!({"jobId":id,"outcome":"needs-input","message":"Synthetic question"});
    f.coordinator
        .request("orca-report", report.clone())
        .unwrap();
    let revision = f.coordinator.snapshot()["revision"].clone();
    f.coordinator.request("orca-report", report).unwrap();
    assert_eq!(f.coordinator.snapshot()["revision"], revision);
    assert_eq!(
        f.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(e, _)| e == "orca-result")
            .count(),
        1
    );
    f.coordinator.finish(
        &id,
        "started",
        "late receipt",
        Some(Receipt {
            prompt_outcome: "journaled".into(),
            ..Receipt::default()
        }),
    );
    assert_eq!(f.job().status, "needs-input");
    f.coordinator
        .request(
            "orca-report",
            json!({"jobId":id,"outcome":"failed","message":"Synthetic failure"}),
        )
        .unwrap();
    assert!(f
        .coordinator
        .request("orca-retry", json!({"jobId":id}))
        .is_err());
    assert!(f
        .coordinator
        .request(
            "orca-report",
            json!({"jobId":uuid::Uuid::new_v4().to_string(),"outcome":"completed"})
        )
        .is_err());
    assert!(f
        .coordinator
        .request(
            "orca-report",
            json!({"jobId":id,"outcome":"completed","message":"x".repeat(2001)})
        )
        .is_err());
    assert_eq!(f.client.calls.load(Ordering::SeqCst), 0);
}
#[test]
fn corrupt_or_insecure_journal_is_preserved_and_disables_automation() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new();
    f.enable();
    let path = f.path.join("orca-workflow.json");
    fs::write(&path, b"corrupt").unwrap();
    let closed = Coordinator::with_source(
        &f.path,
        f.client.clone(),
        f.source.clone(),
        Arc::new(|_, _| {}),
    )
    .unwrap();
    assert_eq!(closed.snapshot()["config"]["enabled"], false);
    assert!(!closed.snapshot()["error"].as_str().unwrap().is_empty());
    assert!(closed
        .request(
            "orca-configure",
            json!({"expectedConfigRevision":1,"config":config()})
        )
        .is_err());
    assert_eq!(fs::read(&path).unwrap(), b"corrupt");
    closed.stop();
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(File::new(&f.path).unwrap().read().is_err());
}
#[test]
fn ignored_events_do_not_enqueue_or_refresh_and_burst_work_is_coalesced() {
    let f = Fixture::new();
    f.coordinator
        .observe("changed", &json!({"notifications":[1]}));
    f.coordinator.observe("new-notifications", &json!([]));
    assert!(!f.coordinator.pending.lock().unwrap().wake);
    for i in 1..100 {
        f.coordinator.observe("work-changed", &json!({"seq":i}));
    }
    assert!(f.coordinator.pending.lock().unwrap().wake);
    assert!(!f.coordinator.pending.lock().unwrap().refresh);
}

#[test]
fn unavailable_authority_defers_without_failure_and_resumes_after_success() {
    let f = Fixture::new();
    f.enable();
    f.set(1, &[]);
    f.ingest();
    f.set(2, &["QA-1"]);
    f.ingest();
    for field in ["loading", "truncated"] {
        f.source.values.lock().unwrap().0["accounts"][0][field] = json!(true);
        assert!(!f.coordinator.execute(f.job()));
        assert_eq!(f.job().status, "queued");
        f.source.values.lock().unwrap().0["accounts"][0]
            .as_object_mut()
            .unwrap()
            .remove(field);
    }
    f.source.values.lock().unwrap().0["online"] = json!(false);
    assert!(!f.coordinator.execute(f.job()));
    assert_eq!(f.job().status, "queued");
    f.source.values.lock().unwrap().0["online"] = json!(true);
    f.source.values.lock().unwrap().0["accounts"][0]["error"] = json!("provider failed");
    assert!(!f.coordinator.execute(f.job()));
    assert_eq!(f.job().status, "queued");
    f.source.values.lock().unwrap().0["accounts"][0]["error"] = Value::Null;
    assert!(f.coordinator.execute(f.job()));
    assert_eq!(f.job().status, "prepared");
    assert_eq!(f.client.calls.load(Ordering::SeqCst), 1);
}
#[test]
fn configuration_revoked_during_lookup_is_rechecked_without_locking_settings() {
    let f = Fixture::new();
    f.enable();
    f.set(1, &[]);
    f.ingest();
    f.set(2, &["QA-1"]);
    f.ingest();
    let coordinator = Arc::downgrade(&f.coordinator);
    *f.client.before_permit.lock().unwrap() = Some(Box::new(move || {
        let coordinator = coordinator.upgrade().unwrap();
        let mut disabled = config();
        disabled.enabled = false;
        coordinator
            .request(
                "orca-configure",
                json!({"config":disabled,"expectedConfigRevision":2}),
            )
            .unwrap();
    }));
    assert!(!f.coordinator.execute(f.job()));
    assert_eq!(f.client.calls.load(Ordering::SeqCst), 0);
    assert_eq!(f.job().status, "queued");
}
#[test]
fn account_removed_during_lookup_prevents_create() {
    let f = Fixture::new();
    f.enable();
    f.set(1, &[]);
    f.ingest();
    f.set(2, &["QA-1"]);
    f.ingest();
    let source = f.source.clone();
    *f.client.before_permit.lock().unwrap() = Some(Box::new(move || {
        source.values.lock().unwrap().1 = json!([])
    }));
    f.coordinator.execute(f.job());
    assert_eq!(f.client.calls.load(Ordering::SeqCst), 0);
    assert_eq!(f.job().status, "failed");
}
#[test]
fn changed_title_route_during_lookup_prevents_create() {
    let f = Fixture::new();
    f.enable();
    f.coordinator
        .state
        .lock()
        .unwrap()
        .journal
        .config
        .jira_routes
        .push(model::JiraRoute {
            host: "jira.example.test".into(),
            project: "QA".into(),
            repo_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".into(),
            title_prefix: "[Other]".into(),
        });
    f.set(1, &[]);
    f.ingest();
    f.set(2, &["QA-1"]);
    f.ingest();
    let source = f.source.clone();
    *f.client.before_permit.lock().unwrap() = Some(Box::new(move || {
        source.values.lock().unwrap().0["accounts"][0]["issues"][0]["title"] =
            json!("[Other] Synthetic");
    }));
    f.coordinator.execute(f.job());
    assert_eq!(f.client.calls.load(Ordering::SeqCst), 0);
    assert_eq!(f.job().status, "failed");
}
#[test]
fn interrupted_agent_can_report_after_restart_without_a_second_launch() {
    let f = Fixture::new();
    f.enable();
    f.set(1, &[]);
    f.ingest();
    f.set(2, &["QA-1"]);
    f.ingest();
    let id = f.job().id;
    {
        let mut s = f.coordinator.state.lock().unwrap();
        s.journal.jobs[0].action = Action::Agent;
        s.journal.jobs[0].status = "dispatching".into();
        f.coordinator.persist(&mut s).unwrap();
    }
    let restarted = Coordinator::with_source(
        &f.path,
        f.client.clone(),
        f.source.clone(),
        Arc::new(|_, _| {}),
    )
    .unwrap();
    assert_eq!(restarted.snapshot()["jobs"][0]["status"], "uncertain");
    let report = json!({"jobId":id,"outcome":"completed","message":"Recovered completion"});
    restarted.request("orca-report", report.clone()).unwrap();
    restarted.request("orca-report", report).unwrap();
    assert_eq!(restarted.snapshot()["jobs"][0]["status"], "completed");
    assert_eq!(f.client.calls.load(Ordering::SeqCst), 0);
    restarted.stop();
}

#[test]
fn unavailable_account_does_not_block_other_queued_accounts() {
    let f = Fixture::new();
    f.enable();
    f.set(1, &[]);
    f.ingest();
    f.set(2, &["QA-1"]);
    f.ingest();
    {
        let mut s = f.coordinator.state.lock().unwrap();
        let mut blocked = s.journal.jobs[0].clone();
        blocked.id = uuid::Uuid::new_v4().to_string();
        blocked.candidate.account_id = "bad".into();
        blocked.candidate.key = "bad:assignment:QA-9".into();
        s.journal.jobs.insert(0, blocked);
    }
    {
        let mut source = f.source.values.lock().unwrap();
        source.0["accounts"]
            .as_array_mut()
            .unwrap()
            .push(json!({"accountId":"bad","loading":true}));
        source
            .1
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"bad","provider":"gitlab"}));
    }
    f.coordinator.tick(Pending {
        wake: true,
        ..Pending::default()
    });
    let s = f.coordinator.state.lock().unwrap();
    assert_eq!(s.journal.jobs[0].status, "queued");
    assert_eq!(s.journal.jobs[1].status, "prepared");
    assert_eq!(f.client.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn stale_event_payload_or_config_revision_cannot_baseline_old_work() {
    let f = Fixture::new();
    f.enable();
    f.set(2, &["QA-1", "QA-2"]);
    let (old, accounts) = values(1, &["QA-1"]);
    // Old frames only wake the coordinator; current source establishes baseline.
    f.coordinator.observe("work-changed", &old);
    f.coordinator.tick(Pending {
        wake: true,
        ..Pending::default()
    });
    f.set(3, &["QA-1", "QA-2"]);
    f.ingest();
    assert!(f.coordinator.snapshot()["jobs"]
        .as_array()
        .unwrap()
        .is_empty());
    let before = f.coordinator.snapshot();
    f.coordinator.ingest(&old, &accounts, Some(1)).unwrap();
    assert_eq!(f.coordinator.snapshot(), before);
}

#[test]
fn immediate_stop_releases_waiting_worker_and_its_service_owner() {
    for _ in 0..20 {
        let f = Fixture::new();
        let weak = Arc::downgrade(&f.coordinator);
        f.coordinator.start();
        f.coordinator.stop();
        drop(f);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        while weak.upgrade().is_some() && std::time::Instant::now() < deadline {
            std::thread::yield_now();
        }
        assert!(
            weak.upgrade().is_none(),
            "stopped worker must release coordinator/source"
        );
    }
}
