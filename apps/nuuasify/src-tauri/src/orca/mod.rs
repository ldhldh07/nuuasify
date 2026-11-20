//! Local workflow automation. Policy is pure; one background coordinator owns
//! arrival coalescing and durable dispatch. Provider publication never runs IO.
pub mod client;
mod journal;
pub mod model;
mod policy;

use crate::native_service::NativeService;
use journal::{File, Journal};
use model::{Action, Config, Job, OrcaClient, Receipt, Repository};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex,
    },
};

type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;
trait WorkSource: Send + Sync {
    fn snapshot(&self) -> (Value, Value);
    fn refresh(&self);
}
impl WorkSource for NativeService {
    fn snapshot(&self) -> (Value, Value) {
        (self.work_snapshot(), json!(self.store_accounts()))
    }
    fn refresh(&self) {
        let _ = self.dispatch("work", json!(true));
    }
}
struct State {
    journal: Journal,
    repositories: Vec<Repository>,
    error: String,
    warning: String,
}
#[derive(Default)]
struct Pending {
    refresh: bool,
    wake: bool,
}
pub struct Coordinator {
    state: Mutex<State>,
    file: File,
    client: Arc<dyn OrcaClient>,
    source: Arc<dyn WorkSource>,
    pending: Mutex<Pending>,
    wake: Condvar,
    stopped: AtomicBool,
    started: AtomicBool,
    emit: Emit,
}
impl Coordinator {
    pub fn new(
        directory: &Path,
        client: Arc<dyn OrcaClient>,
        service: Arc<NativeService>,
        emit: Emit,
    ) -> Result<Arc<Self>, String> {
        Self::with_source(directory, client, service, emit)
    }
    fn with_source(
        directory: &Path,
        client: Arc<dyn OrcaClient>,
        source: Arc<dyn WorkSource>,
        emit: Emit,
    ) -> Result<Arc<Self>, String> {
        let file = File::new(directory)?;
        // A damaged automation journal must not prevent ordinary notifications.
        // Keep the original file, disable dispatch, and surface the error.
        let (journal, error) = match file.read() {
            Ok(j) => (j, String::new()),
            Err(e) => (Journal::default(), e),
        };
        Ok(Arc::new(Self {
            state: Mutex::new(State {
                journal,
                repositories: vec![],
                error,
                warning: String::new(),
            }),
            file,
            client,
            source,
            pending: Mutex::new(Pending::default()),
            wake: Condvar::new(),
            stopped: AtomicBool::new(false),
            started: AtomicBool::new(false),
            emit,
        }))
    }
    pub fn start(self: &Arc<Self>) {
        if self.started.swap(true, Ordering::AcqRel) {
            return;
        }
        let weak = Arc::downgrade(self);
        std::thread::spawn(move || loop {
            let Some(this) = weak.upgrade() else {
                return;
            };
            let mut pending = this.pending.lock().unwrap();
            while !pending.wake && !this.stopped.load(Ordering::Acquire) {
                pending = this.wake.wait(pending).unwrap();
            }
            if this.stopped.load(Ordering::Acquire) {
                return;
            }
            let next = std::mem::take(&mut *pending);
            drop(pending);
            if !next.wake {
                continue;
            }
            this.tick(next);
        });
        self.signal_refresh();
    }
    pub fn observe(&self, event: &str, value: &Value) {
        let mut pending = self.pending.lock().unwrap();
        match event {
            "work-changed" => {}
            "new-notifications" if value.as_array().is_some_and(|v| !v.is_empty()) => {
                pending.refresh = true
            }
            _ => return,
        }
        pending.wake = true;
        self.wake.notify_one();
    }
    fn signal_refresh(&self) {
        let mut p = self.pending.lock().unwrap();
        p.refresh = true;
        p.wake = true;
        self.wake.notify_one();
    }
    pub fn stop(&self) {
        {
            // Pair the predicate change with wait's mutex so shutdown cannot
            // notify between the worker's condition check and its sleep.
            let mut pending = self.pending.lock().unwrap();
            self.stopped.store(true, Ordering::Release);
            pending.wake = true;
            self.wake.notify_all();
        }
        self.client.cancel();
    }
    pub fn snapshot(&self) -> Value {
        snapshot(&self.state.lock().unwrap())
    }
    fn publish(&self) {
        (self.emit)("orca-changed", self.snapshot());
    }
    fn persist(&self, state: &mut State) -> Result<(), String> {
        if !state.error.is_empty() {
            return Err(state.error.clone());
        }
        state.journal.revision += 1;
        if let Err(e) = self.file.write(&state.journal) {
            state.error = e.clone();
            return Err(e);
        }
        Ok(())
    }
    pub fn request(&self, method: &str, input: Value) -> Result<Value, String> {
        if self.stopped.load(Ordering::Acquire) {
            return Err("앱이 종료 중이에요.".into());
        }
        match method {
            "orca-state" => Ok(self.snapshot()),
            "orca-discover" => {
                let repositories = self.client.repositories()?;
                let mut s = self.state.lock().unwrap();
                s.repositories = repositories;
                s.journal.revision += 1;
                drop(s);
                self.publish();
                Ok(self.snapshot())
            }
            "orca-configure" => self.configure(input),
            "orca-retry" => self.retry(input),
            "orca-report" => self.report(input),
            _ => Err("지원하지 않는 Orca 요청이에요.".into()),
        }
    }
    fn configure(&self, input: Value) -> Result<Value, String> {
        exact_fields(&input, &["config", "expectedConfigRevision"])?;
        let config = policy::validate_config(
            serde_json::from_value::<Config>(input["config"].clone())
                .map_err(|_| "Orca 설정 형식을 확인해 주세요.")?,
        )?;
        let revision = input["expectedConfigRevision"]
            .as_u64()
            .ok_or("최신 Orca 설정을 다시 불러와 주세요.")?;
        // Discovery is outside the state lock; stale writers still fail below.
        let repositories = if config.enabled {
            Some(self.client.repositories()?)
        } else {
            None
        };
        let mut s = self.state.lock().unwrap();
        if s.journal.config_revision != revision {
            return Err(
                "다른 곳에서 설정이 변경됐어요. 최신 설정을 확인하고 다시 저장해 주세요.".into(),
            );
        }
        if !s.error.is_empty() {
            return Err(s.error.clone());
        }
        if let Some(repos) = repositories {
            s.repositories = repos;
        }
        if s.journal.config != config {
            s.journal.config = config;
            s.journal.config_revision += 1;
            // Changing trigger policy must not treat existing assignments as new.
            s.journal.baselines.clear();
            self.persist(&mut s)?;
        }
        drop(s);
        self.publish();
        self.signal_refresh();
        Ok(self.snapshot())
    }
    fn retry(&self, input: Value) -> Result<Value, String> {
        exact_fields(&input, &["jobId"])?;
        let id = job_id(&input)?;
        let mut s = self.state.lock().unwrap();
        if !s.journal.config.enabled {
            return Err("Orca 연결을 먼저 켜 주세요.".into());
        }
        let job = s
            .journal
            .jobs
            .iter_mut()
            .find(|j| j.id == id)
            .ok_or("해당 작업을 찾을 수 없어요.")?;
        if !["blocked", "failed"].contains(&job.status.as_str())
            || job.report_received
            || !job.receipt.worktree_id.is_empty()
        {
            return Err(
                "실행 여부가 불분명하거나 이미 시작한 작업은 다시 실행할 수 없어요.".into(),
            );
        }
        job.status = "queued".into();
        job.message.clear();
        self.persist(&mut s)?;
        drop(s);
        self.publish();
        self.signal_refresh();
        Ok(self.snapshot())
    }
    fn report(&self, input: Value) -> Result<Value, String> {
        exact_fields(&input, &["jobId", "outcome", "message"])?;
        let id = job_id(&input)?;
        let outcome = input["outcome"]
            .as_str()
            .filter(|s| ["completed", "failed", "needs-input"].contains(s))
            .ok_or("작업 결과를 확인해 주세요.")?;
        let message = input
            .get("message")
            .map_or(Some(""), Value::as_str)
            .filter(|s| s.len() <= 2000 && !s.contains('\0'))
            .ok_or("결과 메시지는 2000바이트 이내로 입력해 주세요.")?;
        let mut s = self.state.lock().unwrap();
        let job = s
            .journal
            .jobs
            .iter_mut()
            .find(|j| j.id == id)
            .ok_or("해당 작업을 찾을 수 없어요.")?;
        if job.status == outcome && job.message == message {
            return Ok(snapshot(&s));
        }
        if job.action != Action::Agent
            || !["dispatching", "started", "needs-input", "uncertain"]
                .contains(&job.status.as_str())
        {
            return Err("결과를 받을 수 있는 에이전트 작업이 아니에요.".into());
        }
        job.status = outcome.into();
        job.message = message.into();
        job.report_received = true;
        let payload =
            json!({"jobId":id,"outcome":outcome,"title":job.candidate.title,"message":message});
        self.persist(&mut s)?;
        drop(s);
        self.publish();
        (self.emit)("orca-result", payload);
        Ok(self.snapshot())
    }
    fn tick(&self, pending: Pending) {
        {
            let s = self.state.lock().unwrap();
            if !s.error.is_empty() || !s.journal.config.enabled {
                return;
            }
        }
        if pending.refresh {
            // Existing service flights and cooldowns merge burst arrivals. This
            // is the sole automation refresh path and never runs in callbacks.
            self.source.refresh();
        }
        if self.stopped.load(Ordering::Acquire) {
            return;
        }
        let revision = self.state.lock().unwrap().journal.config_revision;
        let (work, accounts) = self.source.snapshot();
        if let Err(e) = self.ingest(&work, &accounts, Some(revision)) {
            let mut s = self.state.lock().unwrap();
            s.error = e;
            drop(s);
            self.publish();
            return;
        }
        // Visit a bounded queue once. An unavailable account must not block
        // independent accounts behind it, or spin by selecting itself again.
        let queued = {
            let s = self.state.lock().unwrap();
            s.journal
                .jobs
                .iter()
                .filter(|j| j.status == "queued")
                .cloned()
                .collect::<Vec<_>>()
        };
        for job in queued {
            if self.stopped.load(Ordering::Acquire) {
                return;
            }
            {
                let s = self.state.lock().unwrap();
                if !s.journal.config.enabled || !s.error.is_empty() {
                    return;
                }
            }
            self.execute(job);
        }
    }
    fn ingest(
        &self,
        work: &Value,
        accounts: &Value,
        expected_revision: Option<u64>,
    ) -> Result<(), String> {
        let mut s = self.state.lock().unwrap();
        if !s.journal.config.enabled || work["online"] != true {
            return Ok(());
        }
        if expected_revision.is_some_and(|revision| revision != s.journal.config_revision) {
            return Ok(());
        }
        let candidates = policy::candidates(work, accounts, &s.journal.config);
        let previous = s.journal.baselines.clone();
        let incomplete = work["accounts"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|a| a["truncated"] == true)
            .count();
        let warning = if incomplete > 0 {
            format!("{incomplete}개 계정의 업무 목록이 일부만 조회되어 해당 계정의 자동 실행을 기다리고 있어요.")
        } else {
            String::new()
        };
        let mut updated = s.warning != warning;
        s.warning = warning;
        for account in work["accounts"].as_array().into_iter().flatten() {
            let id = account["accountId"].as_str().unwrap_or("");
            let Some(at) = account["lastSyncAt"].as_u64() else {
                continue;
            };
            if id.is_empty()
                || account["loading"] == true
                || account["error"].as_str().is_some()
                || account["truncated"] == true
                || previous.get(id).is_some_and(|last| *last >= at)
            {
                continue;
            }
            s.journal.baselines.insert(id.into(), at);
            updated = true;
            for candidate in candidates.iter().filter(|c| c.account_id == id) {
                if s.journal.seen.contains(&seen_key(candidate)) {
                    continue;
                }
                if s.journal.seen.len() >= 10_000 {
                    return Err("자동 실행 중복 방지 기록이 가득 찼어요. 기존 기록을 보존하고 자동 실행을 중단했어요.".into());
                }
                // First successful snapshot establishes a baseline, never jobs.
                if previous.contains_key(id) {
                    while s.journal.jobs.len() >= 200 {
                        let Some(index) =
                            s.journal.jobs.iter().position(|j| {
                                ["completed", "prepared"].contains(&j.status.as_str())
                            })
                        else {
                            return Err(
                                "진행 중인 Orca 작업이 너무 많아요. 기존 작업을 확인해 주세요."
                                    .into(),
                            );
                        };
                        s.journal.jobs.remove(index);
                    }
                    let action = policy::action(&s.journal.config, candidate).clone();
                    s.journal.jobs.push(Job {
                        id: uuid::Uuid::new_v4().to_string(),
                        candidate: candidate.clone(),
                        status: "queued".into(),
                        message: String::new(),
                        action,
                        repo_id: String::new(),
                        report_received: false,
                        receipt: Receipt::default(),
                    });
                }
                s.journal.seen.insert(seen_key(candidate));
            }
        }
        if updated {
            self.persist(&mut s)?;
        }
        drop(s);
        if updated {
            self.publish();
        }
        Ok(())
    }
    fn execute(&self, queued: Job) -> bool {
        // Re-check current account/assignment/config immediately before dispatch.
        let (work, accounts) = self.source.snapshot();
        let (config, known) = {
            let s = self.state.lock().unwrap();
            (s.journal.config.clone(), s.repositories.clone())
        };
        if !config.enabled || self.stopped.load(Ordering::Acquire) {
            return false;
        }
        if !authority_available(&queued.candidate, &work, &accounts) {
            return false;
        }
        let current = policy::candidates(&work, &accounts, &config)
            .into_iter()
            .find(|c| c.key == queued.candidate.key);
        let Some(candidate) = current else {
            self.finish(
                &queued.id,
                "failed",
                "현재 계정의 할당이나 리뷰 요청을 확인할 수 없어요.",
                None,
            );
            return true;
        };
        let repos = if known.is_empty() {
            match self.client.repositories() {
                Ok(r) => r,
                Err(e) => {
                    self.finish(&queued.id, "blocked", &e, None);
                    return true;
                }
            }
        } else {
            known
        };
        {
            let mut s = self.state.lock().unwrap();
            if !s.journal.config.enabled
                || s.journal.config != config
                || self.stopped.load(Ordering::Acquire)
            {
                return false;
            }
            // Discovery succeeded independently of whether this ticket has a route.
            s.repositories = repos.clone();
        }
        let repo = match policy::repository(&candidate, &config, &repos) {
            Ok(r) => r.clone(),
            Err(e) => {
                self.finish(&queued.id, "blocked", &e, None);
                return true;
            }
        };
        let job = {
            let mut s = self.state.lock().unwrap();
            if !s.journal.config.enabled
                || s.journal.config != config
                || self.stopped.load(Ordering::Acquire)
            {
                return false;
            }
            let Some(job) = s
                .journal
                .jobs
                .iter_mut()
                .find(|j| j.id == queued.id && j.status == "queued")
            else {
                return false;
            };
            job.candidate = candidate;
            job.status = "dispatching".into();
            job.repo_id = repo.id.clone();
            job.action = policy::action(&config, &job.candidate).clone();
            let job = job.clone();
            if self.persist(&mut s).is_err() {
                return false;
            }
            job
        };
        self.publish();
        let deferred = AtomicBool::new(false);
        let permit = || {
            if self.stopped.load(Ordering::Acquire) {
                return false;
            }
            {
                let s = self.state.lock().unwrap();
                if !s.error.is_empty() || s.journal.config != config || !s.journal.config.enabled {
                    deferred.store(true, Ordering::Release);
                    return false;
                }
            }
            let (work, accounts) = self.source.snapshot();
            if !authority_available(&job.candidate, &work, &accounts) {
                deferred.store(true, Ordering::Release);
                return false;
            }
            policy::candidates(&work, &accounts, &config)
                .iter()
                .any(|candidate| {
                    candidate.key == job.candidate.key
                        && candidate.head_sha == job.candidate.head_sha
                        && policy::repository(candidate, &config, &repos)
                            .is_ok_and(|current| current.id == repo.id)
                })
        };
        match self.client.execute(&job, &repo, &config.agent, &permit) {
            Ok(receipt) => {
                let status = if receipt.prompt_outcome == "journaled"
                    || receipt.prompt_outcome == "handed-to-terminal"
                {
                    "started"
                } else {
                    "prepared"
                };
                self.finish(
                    &job.id,
                    status,
                    if receipt.reused {
                        "기존 Orca 작업을 연결했어요. 기존 에이전트에 새 입력은 보내지 않았어요."
                    } else if status == "started" {
                        "Orca가 실행 요청을 받았어요. 완료 결과는 별도로 수신해요."
                    } else {
                        "워크트리를 준비했어요."
                    },
                    Some(receipt),
                );
            }
            Err(e) if !e.uncertain && deferred.load(Ordering::Acquire) => {
                self.finish(&job.id, "queued", "최신 할당 정보를 기다리고 있어요.", None);
                return false;
            }
            Err(e) => self.finish(
                &job.id,
                if e.uncertain { "uncertain" } else { "failed" },
                &e.message,
                None,
            ),
        }
        true
    }
    fn finish(&self, id: &str, status: &str, message: &str, receipt: Option<Receipt>) {
        let mut s = self.state.lock().unwrap();
        if let Some(job) = s.journal.jobs.iter_mut().find(|j| j.id == id) {
            // An agent callback can win the race with its launch receipt.
            if ["queued", "dispatching"].contains(&job.status.as_str()) {
                job.status = status.into();
                job.message = message.into();
            }
            if let Some(receipt) = receipt {
                job.receipt = receipt;
            }
            let _ = self.persist(&mut s);
        }
        drop(s);
        self.publish();
    }
}
fn snapshot(s: &State) -> Value {
    json!({"revision":s.journal.revision,"configRevision":s.journal.config_revision,"config":s.journal.config,"repositories":s.repositories,"jobs":s.journal.jobs.iter().rev().collect::<Vec<_>>(),"error":if s.error.is_empty(){&s.warning}else{&s.error}})
}
fn exact_fields(input: &Value, fields: &[&str]) -> Result<(), String> {
    if !input
        .as_object()
        .is_some_and(|o| o.keys().all(|k| fields.contains(&k.as_str())))
    {
        return Err("지원하지 않는 Orca 요청 인수예요.".into());
    }
    Ok(())
}
fn job_id(input: &Value) -> Result<String, String> {
    input["jobId"]
        .as_str()
        .filter(|id| uuid::Uuid::parse_str(id).is_ok())
        .map(str::to_owned)
        .ok_or("올바른 Orca 작업 ID를 지정해 주세요.".into())
}

#[cfg(test)]
mod tests;

fn seen_key(candidate: &model::Candidate) -> String {
    use sha1::{Digest, Sha1};
    format!("{:x}", Sha1::digest(candidate.key.as_bytes()))
}

fn authority_available(candidate: &model::Candidate, work: &Value, accounts: &Value) -> bool {
    // A positively removed account can be rejected; unavailable provider data
    // must keep a queued job waiting for a successful authoritative snapshot.
    if !accounts
        .as_array()
        .is_some_and(|rows| rows.iter().any(|a| a["id"] == candidate.account_id))
    {
        return true;
    }
    work["online"] == true
        && work["accounts"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|a| a["accountId"] == candidate.account_id)
            .is_some_and(|a| {
                a["lastSyncAt"].as_u64().is_some()
                    && a["loading"] != true
                    && a["error"].as_str().is_none()
                    && a["truncated"] != true
            })
}
