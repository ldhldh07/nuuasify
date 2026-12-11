//! Stateful application services. Network work never runs while a state/store lock is held.
use crate::account_store::AccountStore;
use crate::providers::{figma, CommentDetailPass, ProviderError, Providers};
use crate::rules;
use crate::service_models::{
    valid_ticket_key, AccountWork, ContextFreshness, NotificationFeed, TicketContextRequest,
    WorkSnapshot,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

mod jira_status;
mod read_outbox;
use read_outbox::ReadOutbox;
mod reconciliation;
mod unread;
use reconciliation::{merge_feed_items, merge_older_items, preserve_comment_bodies};
use unread::UnreadScan;

const POLL_MS: u64 = 30_000;
const FIGMA_POLL_MS: u64 = 120_000;
const WORK_MS: u64 = 120_000;
const COMMENT_FIELDS: [&str; 4] = [
    "commentText",
    "commentTextTruncated",
    "commentTextUnavailable",
    "commentTextUnavailableStatus",
];
type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;
type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;

#[derive(Default, Clone)]
struct RequestState {
    last_attempt_at: Option<u64>,
    failures: u32,
    next_retry_at: u64,
    rate_limited: bool,
    retry_after_until: u64,
}
impl RequestState {
    fn server_wait_active(&self, now: u64) -> bool {
        (self.rate_limited && now < self.next_retry_at) || now < self.retry_after_until
    }
    fn fail(&mut self, now: u64, cause: &ProviderError) {
        self.failures = self.failures.saturating_add(1);
        let backoff = (60_000 * 2_u64.pow(self.failures.saturating_sub(1).min(3))).min(300_000);
        let server = cause.retry_after_ms.unwrap_or(0);
        self.next_retry_at = now.saturating_add(backoff.max(server));
        self.rate_limited = cause.status == Some(429);
        self.retry_after_until = now.saturating_add(server);
    }
    fn reset(&mut self) {
        self.failures = 0;
        self.next_retry_at = 0;
        self.rate_limited = false;
        self.retry_after_until = 0;
    }
    fn reopen(&mut self, now: u64) {
        self.last_attempt_at = None;
        if !self.server_wait_active(now) {
            self.reset();
        }
    }
}

#[derive(Default)]
struct Flight {
    result: Mutex<Option<Result<Value, String>>>,
    completed: Condvar,
}
impl Flight {
    fn wait(&self) -> Result<Value, String> {
        let mut result = self.result.lock().unwrap();
        while result.is_none() {
            result = self.completed.wait(result).unwrap();
        }
        result.clone().unwrap()
    }
    fn finish(&self, result: Result<Value, String>) {
        *self.result.lock().unwrap() = Some(result);
        self.completed.notify_all();
    }
}

#[derive(Clone, Default)]
struct NotificationEntry {
    feed: NotificationFeed,
    pending_arrivals: HashSet<String>,
    last_sync_at: Option<u64>,
    profile_at: Option<u64>,
    history_loaded: bool,
    loading_older: bool,
    older_error: Option<String>,
    error: Option<String>,
    unread: UnreadScan,
}
#[derive(Clone, Default)]
struct ContextEntry {
    account_id: String,
    value: Option<Value>,
    last_attempt_at_ms: Option<u64>,
    retry: RequestState,
    error: Option<String>,
    touched: u64,
}

struct State {
    online: bool,
    notifications: HashMap<String, NotificationEntry>,
    notification_requests: HashMap<String, RequestState>,
    notification_flights: HashMap<String, Arc<Flight>>,
    mutations: HashSet<String>,
    refresh_after_mutation: HashSet<String>,
    generations: HashMap<String, u64>,
    work: HashMap<String, AccountWork>,
    work_requests: HashMap<String, RequestState>,
    work_flights: HashMap<String, Arc<Flight>>,
    work_refresh: Option<Arc<Flight>>,
    work_started: bool,
    work_polled_at: u64,
    scheduled_notifications: HashSet<String>,
    scheduled_jira_status: HashSet<String>,
    jira_status_requests: HashMap<String, RequestState>,
    scheduled_comments: HashSet<String>,
    comment_checks: HashMap<(String, u64), usize>,
    scheduled_work: bool,
    contexts: HashMap<String, ContextEntry>,
    context_flights: HashMap<String, Arc<Flight>>,
    context_sequence: u64,
}
impl Default for State {
    fn default() -> Self {
        Self {
            online: true,
            notifications: HashMap::new(),
            notification_requests: HashMap::new(),
            notification_flights: HashMap::new(),
            mutations: HashSet::new(),
            refresh_after_mutation: HashSet::new(),
            generations: HashMap::new(),
            work: HashMap::new(),
            work_requests: HashMap::new(),
            work_flights: HashMap::new(),
            work_refresh: None,
            work_started: false,
            work_polled_at: 0,
            scheduled_notifications: HashSet::new(),
            scheduled_jira_status: HashSet::new(),
            jira_status_requests: HashMap::new(),
            scheduled_comments: HashSet::new(),
            comment_checks: HashMap::new(),
            scheduled_work: false,
            contexts: HashMap::new(),
            context_flights: HashMap::new(),
            context_sequence: 0,
        }
    }
}

struct ScheduledCommentLease<'a> {
    state: &'a Mutex<State>,
    account_id: &'a str,
}
impl Drop for ScheduledCommentLease<'_> {
    fn drop(&mut self) {
        self.state
            .lock()
            .unwrap()
            .scheduled_comments
            .remove(self.account_id);
    }
}

// Detail hydration also runs outside the background backlog scheduler. Track
// each invocation so a coalesced pass cannot clear another pass's activity.
struct CommentCheckLease<'a> {
    service: &'a NativeService,
    account_id: &'a str,
    generation: u64,
}
impl Drop for CommentCheckLease<'_> {
    fn drop(&mut self) {
        let current = {
            let mut state = self.service.state.lock().unwrap();
            let key = (self.account_id.to_owned(), self.generation);
            if let Some(owners) = state.comment_checks.get_mut(&key) {
                *owners -= 1;
                if *owners == 0 {
                    state.comment_checks.remove(&key);
                }
            }
            *state.generations.get(self.account_id).unwrap_or(&0) == self.generation
        };
        // A no-op, failed or cancelled pass may not merge any body. Its terminal
        // activity state still needs publication, after releasing the state lock.
        // Account replacement/removal already published its own terminal state.
        if current {
            self.service.publish();
        }
    }
}

pub struct NativeService {
    store: Arc<Mutex<AccountStore>>,
    providers: Arc<Providers>,
    notification_rules: rules::RuleFormatter,
    emit: Emit,
    now: Clock,
    state: Mutex<State>,
    read_outbox: Mutex<ReadOutbox>,
    publication: Mutex<()>,
    persistence: Mutex<()>,
    running: AtomicBool,
    stopped: AtomicBool,
    poll_generation: AtomicU64,
    wake: (Mutex<()>, Condvar),
}

impl NativeService {
    pub fn new(
        store: Arc<Mutex<AccountStore>>,
        providers: Arc<Providers>,
        emit: Emit,
    ) -> Arc<Self> {
        Self::with_backends(
            store,
            providers,
            emit,
            Arc::new(|| {
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64
            }),
        )
    }
    fn with_backends(
        store: Arc<Mutex<AccountStore>>,
        providers: Arc<Providers>,
        emit: Emit,
        now: Clock,
    ) -> Arc<Self> {
        let read_outbox = ReadOutbox::load(store.lock().unwrap().read_outbox());
        let mut state = State::default();
        for entry in read_outbox
            .entries
            .iter()
            .filter(|e| !e.sent && e.server_until > now())
        {
            let retry = state
                .notification_requests
                .entry(entry.account_id.clone())
                .or_default();
            retry.next_retry_at = retry.next_retry_at.max(entry.server_until);
            retry.retry_after_until = retry.retry_after_until.max(entry.server_until);
        }
        Arc::new(Self {
            read_outbox: Mutex::new(read_outbox),
            store,
            providers,
            notification_rules: rules::RuleFormatter::default(),
            emit,
            now,
            state: Mutex::new(state),
            publication: Mutex::new(()),
            persistence: Mutex::new(()),
            running: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            poll_generation: AtomicU64::new(0),
            wake: (Mutex::new(()), Condvar::new()),
        })
    }
    pub(crate) fn store_accounts(&self) -> Vec<Value> {
        self.store.lock().unwrap().accounts()
    }
    fn store_credentials(&self, id: &str) -> Result<Value, String> {
        crate::account_store::credentials(&self.store, id)
    }
    fn store_add(&self, input: &Value, profile: &Value) -> Result<String, String> {
        self.with_store_write(|| crate::account_store::add(&self.store, input, profile))
    }
    fn store_remove(&self, id: &str) -> Result<(), String> {
        self.with_store_write(|| self.store.lock().unwrap().remove(id))
    }
    fn store_update_profile(&self, id: &str, profile: &Value) -> Result<(), String> {
        self.with_store_write(|| self.store.lock().unwrap().update_profile(id, profile))
    }
    fn store_settings(&self) -> Value {
        self.store.lock().unwrap().settings()
    }
    fn store_update_settings(&self, patch: &Value) -> Result<Value, String> {
        self.with_store_write(|| self.store.lock().unwrap().update_settings(patch))
    }
    fn with_store_write<T>(&self, write: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        // A service worker can outlive its Runtime/CLI lease. Serialize the
        // persisted mutation with stop so that worker can never commit an old
        // AccountStore snapshot after another runtime opens this profile.
        let _guard = self.persistence.lock().unwrap();
        if self.stopped.load(Ordering::SeqCst) {
            return Err("앱이 종료 중이에요.".into());
        }
        write()
    }
    fn account_exists(&self, id: &str) -> bool {
        self.store_accounts().iter().any(|a| a["id"] == id)
    }
    fn generation(&self, id: &str) -> u64 {
        *self.state.lock().unwrap().generations.get(id).unwrap_or(&0)
    }
    fn active(&self, id: &str, generation: u64) -> bool {
        self.account_exists(id) && self.generation(id) == generation
    }
    pub fn online(&self) -> bool {
        self.state.lock().unwrap().online
    }
    pub fn snapshot(&self) -> Value {
        let accounts = self.store_accounts();
        let settings = self.store_settings();
        let include_comments = comment_rules_enabled(&settings);
        let outbox = self.read_outbox.lock().unwrap().clone();
        let state = self.state.lock().unwrap();
        let mut public_accounts = Vec::new();
        let mut items = Vec::new();
        for account in &accounts {
            let id = text(account, "id");
            let cached = state.notifications.get(id);
            let mut value = account.clone();
            let queued: Vec<_> = outbox
                .entries
                .iter()
                .filter(|e| e.account_id == id && !e.sent)
                .collect();
            value["pendingReadCount"] = json!(queued.len());
            // An ordinary in-flight write is not a recovery problem.
            value["readSyncNeedsAttention"] = json!(
                !queued.is_empty() && (!state.online || queued.iter().any(|e| e.attempts > 0))
            );
            value["readSyncError"] = json!(outbox.load_error.as_ref().or_else(|| queued
                .iter()
                .find(|e| e.blocked)
                .and_then(|e| e.error.as_ref())));
            value["syncing"] = json!(state.notification_flights.contains_key(id));
            value["lastSyncAt"] = json!(cached.and_then(|e| e.last_sync_at));
            value["error"] = json!(cached.and_then(|e| e.error.as_ref()));
            if account["provider"] == "figma" {
                value["figmaFileIssues"] = json!(cached.map(|entry| &entry.feed.figma_file_issues));
            }
            value["truncated"] = cached
                .map(|e| json!(e.feed.truncated))
                .unwrap_or(json!(false));
            value["hasOlder"] = json!(cached.is_some_and(|e| has_value(&e.feed.continuation)));
            value["loadingOlder"] = json!(cached.is_some_and(|e| e.loading_older));
            value["olderError"] = json!(cached.and_then(|e| e.older_error.as_ref()));
            let mut pending_comments = HashSet::new();
            let mut failed_comments = HashSet::new();
            let mut unavailable_comments = HashSet::new();
            let mut displayed_items = cached
                .map(|entry| entry.feed.items.clone())
                .unwrap_or_default();
            outbox.overlay(id, &mut displayed_items);
            if account["provider"] == "figma" {
                self.store
                    .lock()
                    .unwrap()
                    .overlay_figma_reads(id, &mut displayed_items);
            }
            if account["provider"] == "atlassian" {
                if let Some(inbox) = self.store.lock().unwrap().jira_status_inbox(id) {
                    inbox.project(&mut displayed_items, text(account, "siteHostname"));
                }
            }
            displayed_items.retain(|item| figma_comment_enabled(item, &settings));
            for item in &displayed_items {
                if item["read"] == true || is_hidden_own_activity(item, account, &settings) {
                    continue;
                }
                if is_unavailable_comment(item, account) {
                    // Jira also uses 404 for inaccessible comments. Keep the
                    // body hidden, but do not report the whole feed as failed.
                    if let Some(reference) = crate::notification_model::comment_reference(
                        item,
                        text(account, "siteHostname"),
                    ) {
                        unavailable_comments.insert(reference);
                    }
                } else if comment_body_pending(item, account, include_comments) {
                    if let Some(reference) = crate::notification_model::comment_reference(
                        item,
                        text(account, "siteHostname"),
                    ) {
                        pending_comments.insert(reference.clone());
                        if item["commentTextUnavailable"] == true {
                            failed_comments.insert(reference);
                        }
                    }
                }
            }
            let has_pending_comments = !pending_comments.is_empty();
            let has_failed_comments = !failed_comments.is_empty();
            value["unreadScanComplete"] = json!(cached.is_some_and(|e| e.unread.complete));
            value["unreadPendingComments"] = json!(pending_comments.len());
            value["unreadFailedComments"] = json!(failed_comments.len());
            value["unreadUnavailableComments"] = json!(unavailable_comments.len());
            value["unreadComplete"] =
                json!(cached.is_some_and(|e| e.unread.complete) && !has_pending_comments);
            let generation = *state.generations.get(id).unwrap_or(&0);
            value["checkingUnread"] = json!(
                state.online
                    && !self.stopped.load(Ordering::SeqCst)
                    && (state.notification_flights.contains_key(id)
                        || cached.is_some_and(|entry| entry.unread.loading)
                        || state
                            .comment_checks
                            .contains_key(&(id.to_owned(), generation)))
            );
            value["loadingUnread"] = json!(
                cached.is_some_and(|e| e.unread.loading)
                    || (has_pending_comments && !has_failed_comments)
            );
            value["unreadError"] =
                json!(cached
                    .and_then(|e| e.unread.error.as_deref())
                    .or(if has_failed_comments {
                        Some("일부 댓글을 확인하지 못해 미읽음 확인을 마치지 못했어요.")
                    } else {
                        None
                    }));
            value["nextRetryAt"] = optional_time(
                state
                    .notification_requests
                    .get(id)
                    .map_or(0, |s| s.next_retry_at),
            );
            public_accounts.push(value);
            items.extend(displayed_items);
        }
        let online = state.online;
        drop(state);
        let notices = unavailable_comment_notices(&items, &accounts, &settings);
        let items = visible_activities(items, &accounts, &settings);
        let mut notifications = self
            .notification_rules
            .format_items(&items, &settings["notificationRules"]);
        notifications.extend(notices);
        let mut notifications = crate::notification_activity::annotate(&notifications);
        notifications.sort_by_key(|item| std::cmp::Reverse(timestamp(item)));
        json!({"accounts":public_accounts,"notifications":notifications,"settings":settings,"online":online})
    }
    fn publish(&self) {
        let _publication = self.publication.lock().unwrap();
        if self.stopped.load(Ordering::SeqCst) {
            return;
        }
        (self.emit)("changed", self.snapshot());
        (self.emit)("work-changed", self.work_snapshot());
    }
    fn publish_work(&self) {
        let _publication = self.publication.lock().unwrap();
        if self.stopped.load(Ordering::SeqCst) {
            return;
        }
        (self.emit)("work-changed", self.work_snapshot());
    }
    pub fn dispatch(&self, method: &str, input: Value) -> Result<Value, String> {
        match method {
            "state" => Ok(self.snapshot()),
            "account-add" => self.add_account(&input),
            "figma-files-update" => self.update_figma_files(&input),
            "account-token-update" => self.update_account_token(&input),
            "account-remove" => self.remove_account(input.as_str().unwrap_or("")),
            "account-retry" => self.retry_account(input.as_str().unwrap_or("")),
            "refresh" => {
                self.refresh(0);
                Ok(self.snapshot())
            }
            "refresh-on-open" => {
                self.refresh(0);
                self.start_work();
                self.refresh_work(0)
            }
            "older-notifications" => self.load_older(input.as_str().unwrap_or("")),
            "work" => {
                self.start_work();
                self.refresh(10_000);
                self.refresh_work(if input == true { 10_000 } else { WORK_MS })
            }
            "ticket-context" | "full-context" => self.ticket_context(&input),
            "settings" => {
                let patch = if input.is_null() { json!({}) } else { input };
                self.store_update_settings(&patch)?;
                self.publish();
                Ok(self.snapshot())
            }
            "read" => self.mark_read(&input),
            "online" => {
                self.set_online(input == true, true);
                Ok(Value::Null)
            }
            _ => Err("지원하지 않는 서비스 요청이에요.".into()),
        }
    }
    pub fn set_online(&self, online: bool, refresh: bool) {
        let was_online = {
            let mut state = self.state.lock().unwrap();
            let previous = state.online;
            state.online = online;
            previous
        };
        if online && !was_online {
            let _ = self.update_read_outbox(|queue| {
                for entry in &mut queue.entries {
                    if !entry.blocked {
                        entry.retry_at = entry.server_until;
                    }
                }
                Ok(())
            });
        }
        self.publish();
        if online && refresh {
            for account in self.store_accounts() {
                self.flush_read_outbox(text(&account, "id"));
            }
            self.refresh(0);
        }
    }
    pub fn start(self: &Arc<Self>) {
        let _guard = self.persistence.lock().unwrap();
        if self.stopped.load(Ordering::SeqCst) || self.running.swap(true, Ordering::SeqCst) {
            return;
        }
        let generation = self.poll_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let weak = Arc::downgrade(self);
        std::thread::spawn(move || loop {
            let Some(service) = weak.upgrade() else { break };
            if !service.running.load(Ordering::SeqCst)
                || service.poll_generation.load(Ordering::SeqCst) != generation
            {
                break;
            }
            service.schedule_poll();
            let guard = service.wake.0.lock().unwrap();
            if !service.running.load(Ordering::SeqCst)
                || service.poll_generation.load(Ordering::SeqCst) != generation
            {
                break;
            }
            let _ = service
                .wake
                .1
                .wait_timeout(guard, Duration::from_millis(POLL_MS))
                .unwrap();
        });
    }
    fn schedule_poll(self: &Arc<Self>) {
        let accounts = self.store_accounts();
        for account in &accounts {
            self.schedule_jira_status(account);
        }
        let (notifications, work) = {
            let mut state = self.state.lock().unwrap();
            let mut notifications = Vec::new();
            for account in accounts {
                let id = text(&account, "id").to_owned();
                if state.scheduled_notifications.insert(id.clone()) {
                    let min_age_ms = if account["provider"] == "figma" {
                        FIGMA_POLL_MS
                    } else {
                        0
                    };
                    notifications.push((id, min_age_ms));
                }
            }
            let now = (self.now)();
            let work = state.work_started
                && !state.scheduled_work
                && now.saturating_sub(state.work_polled_at) >= WORK_MS;
            if work {
                state.scheduled_work = true;
                state.work_polled_at = now;
            }
            (notifications, work)
        };
        // Each account and work refresh has one owned worker. Slow IO cannot delay
        // another account's next fixed tick or accumulate waiting poll workers.
        for (id, min_age_ms) in notifications {
            let service = self.clone();
            std::thread::spawn(move || {
                if service.running.load(Ordering::SeqCst) {
                    service.flush_read_outbox(&id);
                    service.sync_account(&id, min_age_ms);
                }
                service
                    .state
                    .lock()
                    .unwrap()
                    .scheduled_notifications
                    .remove(&id);
                service.schedule_comment_backlog(&id);
            });
        }
        if work {
            let service = self.clone();
            std::thread::spawn(move || {
                if service.running.load(Ordering::SeqCst) {
                    let _ = service.refresh_work(WORK_MS);
                }
                service.state.lock().unwrap().scheduled_work = false;
            });
        }
    }
    fn comment_backlog_input(&self, id: &str, generation: u64) -> Option<(Value, Vec<Value>)> {
        if !self.running.load(Ordering::SeqCst) || !self.comment_details_active(id, generation) {
            return None;
        }
        let account = self.store_credentials(id).ok()?;
        if account["provider"] != "atlassian" {
            return None;
        }
        let settings = self.store_settings();
        let state = self.state.lock().unwrap();
        let items = state
            .notifications
            .get(id)?
            .feed
            .items
            .iter()
            .filter(|item| {
                item["read"] != true
                    && !is_hidden_own_activity(item, &account, &settings)
                    && !is_unavailable_comment(item, &account)
                    && comment_body_pending(item, &account, true)
            })
            .cloned()
            .collect();
        Some((account, items))
    }
    fn schedule_comment_backlog(self: &Arc<Self>, id: &str) {
        let generation = self.generation(id);
        let Some((account, pending)) = self.comment_backlog_input(id, generation) else {
            return;
        };
        if !self
            .providers
            .comment_schedule(&account, &pending, 0)
            .eligible_remaining
        {
            return;
        }
        if !self
            .state
            .lock()
            .unwrap()
            .scheduled_comments
            .insert(id.into())
        {
            return;
        }
        let service = self.clone();
        let id = id.to_owned();
        std::thread::spawn(move || {
            let _lease = ScheduledCommentLease {
                state: &service.state,
                account_id: &id,
            };
            while let Some((account, pending)) = service.comment_backlog_input(&id, generation) {
                if !service
                    .providers
                    .comment_schedule(&account, &pending, 0)
                    .eligible_remaining
                {
                    break;
                }
                let references = |items: &[Value]| {
                    items
                        .iter()
                        .filter_map(|item| {
                            crate::notification_model::comment_reference(
                                item,
                                text(&account, "siteHostname"),
                            )
                        })
                        .collect::<HashSet<_>>()
                };
                let before = references(&pending);
                // Each pass retains the existing 16-request bound and provider
                // lease. Separate ownership lets regular feed polls keep running.
                service.hydrate_comment_details(&id, generation, true);
                let Some((_, remaining)) = service.comment_backlog_input(&id, generation) else {
                    break;
                };
                let after = references(&remaining);
                if before.is_subset(&after) {
                    // Backoff, failed responses or another detail owner must not
                    // turn this background worker into a busy retry loop.
                    break;
                }
            }
        });
    }
    pub fn stop(&self) {
        let _write_guard = self.persistence.lock().unwrap();
        let _guard = self.wake.0.lock().unwrap();
        self.running.store(false, Ordering::SeqCst);
        self.stopped.store(true, Ordering::SeqCst);
        self.poll_generation.fetch_add(1, Ordering::SeqCst);
        self.wake.1.notify_all();
    }
    fn add_account(&self, input: &Value) -> Result<Value, String> {
        let input = validate_account(input)?;
        let mut profile = self.providers.profile(&input).map_err(|e| e.message)?;
        if input["provider"] == "figma" {
            profile["figmaFiles"] = input["figmaFiles"].clone();
            profile["figmaFileLinks"] = input["figmaFileLinks"].clone();
            profile["figmaConnectedAt"] = json!((self.now)());
        }
        let id = self.store_add(&input, &profile)?;
        {
            let mut state = self.state.lock().unwrap();
            *state.generations.entry(id.clone()).or_default() += 1;
        }
        self.publish();
        self.sync_account(&id, 0);
        Ok(self.snapshot())
    }
    fn update_figma_files(&self, input: &Value) -> Result<Value, String> {
        let id = text(input, "accountId");
        let (keys, links) = validate_figma_files(&input["figmaFiles"])?;
        self.with_store_write(|| {
            let mut state = self.state.lock().unwrap();
            let mut store = self.store.lock().unwrap();
            let account = store
                .accounts()
                .into_iter()
                .find(|account| account["id"] == id && account["provider"] == "figma")
                .ok_or("연결된 Figma 계정을 확인해 주세요.")?;
            let previous = &account["figmaFiles"];
            let changed = previous != &json!(keys);
            if !changed && account["figmaFileLinks"] == json!(links) {
                return Ok(());
            }
            let now = (self.now)();
            let starts: serde_json::Map<String, Value> = keys
                .iter()
                .filter_map(|key| {
                    account["figmaFileAddedAt"][key.as_str()]
                        .as_u64()
                        .or_else(|| {
                            (!previous
                                .as_array()
                                .is_some_and(|files| files.contains(&json!(key))))
                            .then_some(now)
                        })
                        .map(|start| (key.clone(), json!(start)))
                })
                .collect();
            store.update_profile(
                id,
                &json!({
                    "figmaFiles": keys, "figmaFileLinks": links, "figmaFileAddedAt": starts,
                }),
            )?;
            if changed {
                // Discard a poll started with the previous file list.
                *state.generations.entry(id.to_owned()).or_default() += 1;
                if let Some(entry) = state.notifications.get_mut(id) {
                    entry.feed.items.retain(|item| {
                        text(item, "id")
                            .split(':')
                            .nth(1)
                            .is_some_and(|key| keys.iter().any(|item| item == key))
                    });
                    entry
                        .feed
                        .figma_file_issues
                        .retain(|key, _| keys.contains(key));
                    entry.error = None;
                }
                let request = state
                    .notification_requests
                    .entry(id.to_owned())
                    .or_default();
                request.last_attempt_at = None;
                if !request.server_wait_active(now) {
                    request.reset();
                }
            }
            Ok(())
        })?;
        self.publish();
        self.wake.1.notify_all();
        Ok(self.snapshot())
    }
    fn update_account_token(&self, input: &Value) -> Result<Value, String> {
        let id = text(input, "accountId");
        let token = text(input, "token").trim();
        if token.is_empty() || token.encode_utf16().count() > 16384 {
            return Err("새 API 토큰을 입력해 주세요.".into());
        }
        let (mut account, generation) = {
            let state = self.state.lock().unwrap();
            if !state.online {
                return Err("오프라인이에요. 연결 후 다시 시도해 주세요.".into());
            }
            if state
                .notification_requests
                .get(id)
                .is_some_and(|request| request.server_wait_active((self.now)()))
            {
                return Err(
                    "서버에서 재시도 대기를 요청했어요. 잠시 후 다시 시도해 주세요.".into(),
                );
            }
            let account = self
                .store_accounts()
                .into_iter()
                .find(|account| {
                    account["id"] == id
                        && matches!(text(account, "provider"), "atlassian" | "gitlab" | "figma")
                })
                .ok_or("연결된 계정을 확인해 주세요.")?;
            (
                account,
                state.generations.get(id).copied().unwrap_or_default(),
            )
        };
        account["token"] = json!(token);
        self.providers
            .verify_account_token(&account)
            .map_err(|error| error.message)?;
        let patch = crate::account_store::token_patch(&self.store, &account, token)?;
        self.with_store_write(|| {
            let mut state = self.state.lock().unwrap();
            if state.generations.get(id).copied().unwrap_or_default() != generation {
                return Err("계정 정보가 변경됐어요. 새 토큰을 다시 저장해 주세요.".into());
            }
            self.store.lock().unwrap().update_token(id, &patch)?;
            *state.generations.entry(id.into()).or_default() += 1;
            if let Some(entry) = state.notifications.get_mut(id) {
                entry.error = None;
                // In-flight responses using the old token no longer own these flags.
                entry.loading_older = false;
                entry.older_error = None;
                entry.unread.loading = false;
                entry.unread.error = None;
                entry.unread.retry.reopen((self.now)());
            }
            if let Some(work) = state.work.get_mut(id) {
                work.error = None;
            }
            state
                .notification_requests
                .entry(id.into())
                .or_default()
                .reopen((self.now)());
            if let Some(request) = state.jira_status_requests.get_mut(id) {
                request.reopen((self.now)());
            }
            if let Some(request) = state.work_requests.get_mut(id) {
                request.reopen((self.now)());
            }
            Ok(())
        })?;
        self.publish();
        self.wake.1.notify_all();
        Ok(self.snapshot())
    }

    fn remove_account(&self, id: &str) -> Result<Value, String> {
        self.store_remove(id)?;
        self.read_outbox
            .lock()
            .unwrap()
            .entries
            .retain(|entry| entry.account_id != id);
        let mut state = self.state.lock().unwrap();
        *state.generations.entry(id.to_owned()).or_default() += 1;
        state.notifications.remove(id);
        state.notification_requests.remove(id);
        state.jira_status_requests.remove(id);
        state
            .comment_checks
            .retain(|(account_id, _), _| account_id != id);
        state.refresh_after_mutation.remove(id);
        state.work.remove(id);
        state.work_requests.remove(id);
        state.contexts.retain(|_, e| e.account_id != id);
        drop(state);
        self.providers.forget_comment_schedule(id);
        self.publish();
        Ok(self.snapshot())
    }
    fn retry_account(&self, id: &str) -> Result<Value, String> {
        if id.is_empty() || !self.account_exists(id) {
            return Err("연결된 계정을 확인해 주세요.".into());
        }
        let mut state = self.state.lock().unwrap();
        if !state.online {
            return Err("오프라인이에요. 연결 후 다시 시도해 주세요.".into());
        }
        let status = state.notification_requests.entry(id.into()).or_default();
        let now = (self.now)();
        if status.server_wait_active(now) {
            return Err("서버에서 재시도 대기를 요청했어요. 잠시 후 다시 시도해 주세요.".into());
        }
        status.next_retry_at = 0;
        if let Some(entry) = state.notifications.get_mut(id) {
            let retry = &mut entry.unread.retry;
            if !retry.server_wait_active(now) {
                retry.next_retry_at = 0;
            }
        }
        drop(state);
        if self
            .store_accounts()
            .iter()
            .any(|account| account["id"] == id && account["provider"] == "figma")
        {
            self.sync_account(id, 0);
            return Ok(self.snapshot());
        }
        self.providers.retry_failed_comments(id);
        self.update_read_outbox(|queue| {
            for entry in &mut queue.entries {
                if entry.account_id == id && !entry.sent {
                    entry.blocked = false;
                    entry.retry_at = entry.server_until;
                }
            }
            Ok(())
        })?;
        self.flush_read_outbox(id);
        self.sync_account(id, 0);
        Ok(self.snapshot())
    }
    pub fn refresh(&self, min_age_ms: u64) {
        let accounts = self.store_accounts();
        std::thread::scope(|scope| {
            for account in &accounts {
                scope.spawn(move || {
                    self.flush_read_outbox(text(account, "id"));
                    let min_age_ms = if account["provider"] == "figma" && min_age_ms != 0 {
                        min_age_ms.max(FIGMA_POLL_MS)
                    } else {
                        min_age_ms
                    };
                    self.sync_account(text(account, "id"), min_age_ms);
                });
            }
        });
    }
    fn read_notifications(
        &self,
        account: &Value,
        continuation: &Value,
        previous: &[Value],
    ) -> Result<(NotificationFeed, Vec<Value>), ProviderError> {
        let settings = self.store_settings();
        let include_comments = comment_rules_enabled(&settings);
        let enrich = account["provider"] == "atlassian" && include_comments;
        let result = self.providers.notifications(account, &json!({"continuation":continuation,"includeCommentDetails":include_comments && !enrich,"figmaAllComments":settings["figmaAllComments"],"figmaCommentAliases":settings["figmaCommentAliases"]}))?;
        let mut result: NotificationFeed = serde_json::from_value(result)
            .map_err(|_| ProviderError::new("알림 응답 형식이 예상과 달라요."))?;
        // Preserve an actual server receipt before cached/retained rows are merged.
        let received = result
            .items
            .iter()
            .map(|item| json!({"id":item["id"],"read":item["read"]}))
            .collect();
        let mut items = result.items;
        // A continuation preserves local reads for duplicates; new poll items get budget first.
        merge_feed_items(&mut items, previous, has_value(continuation));
        if enrich && has_value(continuation) {
            items = self
                .providers
                .enrich_notification_comments(account, items)?;
        }
        result.items = items;
        Ok((result, received))
    }
    fn sync_account(&self, id: &str, min_age_ms: u64) {
        let (flight, previous, generation) = {
            let mut state = self.state.lock().unwrap();
            if let Some(flight) = state.notification_flights.get(id).cloned() {
                drop(state);
                let _ = flight.wait();
                return;
            }
            if !state.online {
                return;
            }
            let now = (self.now)();
            let status = state.notification_requests.entry(id.into()).or_default();
            if now < status.next_retry_at
                || status
                    .last_attempt_at
                    .is_some_and(|at| now.saturating_sub(at) < min_age_ms)
            {
                return;
            }
            if state.mutations.contains(id) {
                state.refresh_after_mutation.insert(id.into());
                return;
            }
            state
                .notification_requests
                .entry(id.into())
                .or_default()
                .last_attempt_at = Some(now);
            let flight = Arc::new(Flight::default());
            state.notification_flights.insert(id.into(), flight.clone());
            (
                flight,
                state.notifications.get(id).cloned(),
                *state.generations.get(id).unwrap_or(&0),
            )
        };
        self.publish();
        let result = (|| {
            let account = self.store_credentials(id).map_err(provider_error)?;
            let profile_due = previous
                .as_ref()
                .and_then(|p| p.profile_at)
                .is_none_or(|at| (self.now)().saturating_sub(at) >= 3_600_000);
            let retained = previous
                .as_ref()
                .filter(|p| p.history_loaded || p.unread.required)
                .map(|p| p.feed.items.clone())
                .unwrap_or_default();
            let (mut result, received) =
                self.read_notifications(&account, &Value::Null, &retained)?;
            let mut sync_error = None;
            if account["provider"] == "figma" && !result.figma_file_issues.is_empty() {
                if let Some(previous) = &previous {
                    // Preserve the last known activity while a file is inaccessible,
                    // including its identity so recovery does not send it again.
                    let failed_file_items: Vec<_> = previous
                        .feed
                        .items
                        .iter()
                        .filter(|item| {
                            text(item, "id")
                                .split(':')
                                .nth(1)
                                .is_some_and(|key| result.figma_file_issues.contains_key(key))
                        })
                        .cloned()
                        .collect();
                    merge_feed_items(&mut result.items, &failed_file_items, false);
                }
                if account["figmaFiles"]
                    .as_array()
                    .is_some_and(|keys| keys.len() == result.figma_file_issues.len())
                {
                    sync_error = Some(
                        if result.figma_file_issues.values().any(|issue| {
                            matches!(issue, crate::service_models::FigmaFileIssue::Forbidden)
                        }) {
                            "Figma 토큰과 댓글 읽기 권한을 확인해 주세요.".into()
                        } else {
                            "Figma 파일을 조회하지 못했어요. 계정에서 등록한 링크를 확인해 주세요."
                                .into()
                        },
                    );
                }
            }
            let unread_required = if account["provider"] == "gitlab" {
                result.continuation["pending"]
                    .as_u64()
                    .is_some_and(|page| page > 0)
            } else {
                has_value(&result.continuation)
            } || previous.as_ref().is_some_and(|entry| {
                !entry.unread.known.is_empty() || (entry.unread.required && !entry.unread.complete)
            });
            let profile = if profile_due && account["provider"] != "figma" {
                Some(self.providers.profile(&account)?)
            } else {
                None
            };
            if !self.active(id, generation) {
                return Ok(None);
            }
            if let Some(profile) = profile {
                self.store_update_profile(id, &profile)
                    .map_err(provider_error)?;
            }
            let mut state = self.state.lock().unwrap();
            if *state.generations.get(id).unwrap_or(&0) != generation {
                return Ok(None);
            }
            let outbox = self.read_outbox.lock().unwrap().clone();
            outbox.overlay(id, &mut result.items);
            // A detail worker may finish while the full feed is in flight.
            // Merge from current state, never its older pre-network snapshot.
            let current = state.notifications.get(id);
            if let Some(current) = current {
                preserve_comment_bodies(&account, &current.feed.items, &mut result.items);
            }
            let now = (self.now)();
            let seen: HashSet<ValueKey> = previous
                .as_ref()
                .map(|p| {
                    p.feed
                        .items
                        .iter()
                        .map(|i| ValueKey(i["id"].to_string()))
                        .collect()
                })
                .unwrap_or_default();
            let mut fresh = Vec::new();
            let mut pending_arrivals = HashSet::new();
            let initialized = previous.as_ref().is_some_and(|p| p.last_sync_at.is_some());
            let include_comments = comment_rules_enabled(&self.store_settings());
            for item in result.items.iter().filter(|item| item["read"] != true) {
                let reference = crate::notification_model::comment_reference(
                    item,
                    text(&account, "siteHostname"),
                );
                let identity = json!([item["id"], reference]).to_string();
                let deferred =
                    current.is_some_and(|entry| entry.pending_arrivals.contains(&identity));
                // Expanding Figma coverage can reveal older comments in one poll.
                // Keep those in the inbox without treating them as new banner arrivals.
                if item["product"] == "figma"
                    && matches!(item["eventType"].as_str(), Some("comment" | "name_match"))
                    && crate::notification_model::timestamp(&item["timestamp"])
                        .and_then(|at| u64::try_from(at).ok())
                        .zip(previous.as_ref().and_then(|entry| entry.last_sync_at))
                        .is_some_and(|(at, last_sync)| at <= last_sync)
                {
                    continue;
                }
                if !initialized || (seen.contains(&ValueKey(item["id"].to_string())) && !deferred) {
                    continue;
                }
                // A missing body can still change the title or hide the captured
                // actor. Keep its arrival eligible until the provider resolves it.
                if comment_body_pending(item, &account, include_comments) {
                    pending_arrivals.insert(identity);
                } else {
                    fresh.push(item.clone());
                }
            }
            // Reuse the existing detail queue only for attachment arrivals whose
            // matching comment is still unresolved. Unrelated arrivals stay prompt.
            let deferred_attachments: HashSet<_> =
                crate::notification_activity::groups(&result.items)
                    .into_iter()
                    .filter(|group| {
                        result.items.iter().any(|item| {
                            item["id"] == group.comment_id
                                && pending_arrivals.contains(&arrival_identity(item, &account))
                        })
                    })
                    .flat_map(|group| {
                        group
                            .member_ids
                            .into_iter()
                            .filter(move |id| id != &group.comment_id)
                    })
                    .collect();
            fresh.retain(|item| {
                if deferred_attachments.contains(text(item, "id")) {
                    pending_arrivals.insert(arrival_identity(item, &account));
                    false
                } else {
                    true
                }
            });
            if let Some(previous) = previous.as_ref().filter(|p| p.history_loaded) {
                result.continuation = previous.feed.continuation.clone();
                result.truncated = has_value(&result.continuation);
            }
            if account["provider"] == "atlassian" {
                if let Some(inbox) = self.store.lock().unwrap().jira_status_inbox(id) {
                    inbox.suppress_duplicate_arrivals(
                        &mut fresh,
                        &result.items,
                        text(&account, "siteHostname"),
                    );
                }
            }
            let entry = NotificationEntry {
                feed: result,
                pending_arrivals,
                last_sync_at: if sync_error.is_none() {
                    Some(now)
                } else {
                    previous.as_ref().and_then(|entry| entry.last_sync_at)
                },
                error: sync_error,
                profile_at: if profile_due {
                    Some(now)
                } else {
                    previous.as_ref().and_then(|p| p.profile_at)
                },
                history_loaded: previous.as_ref().is_some_and(|p| p.history_loaded),
                older_error: previous.as_ref().and_then(|p| p.older_error.clone()),
                unread: {
                    let mut unread = current
                        .map(|entry| entry.unread.clone())
                        .unwrap_or_default();
                    unread.required = unread_required;
                    if !unread_required {
                        unread.complete = true;
                        unread.error = None;
                    }
                    unread
                },
                ..Default::default()
            };
            state.notifications.insert(id.into(), entry);
            state
                .notification_requests
                .entry(id.into())
                .or_default()
                .reset();
            drop(state);
            // Commit the displayed feed first: a later profile/enrichment failure
            // must never remove an override while the old cache is still unread.
            self.update_read_outbox(|queue| {
                queue.observed(id, &received);
                Ok(())
            })
            .map_err(provider_error)?;
            Ok(Some(fresh))
        })();
        let succeeded = matches!(result, Ok(Some(_)));
        let mut arrivals = Vec::new();
        match result {
            Ok(Some(fresh)) if previous.as_ref().is_some_and(|p| p.last_sync_at.is_some()) => {
                let settings = self.store_settings();
                arrivals = self.notification_rules.format_items(
                    &visible_activities(fresh, &self.store_accounts(), &settings),
                    &settings["notificationRules"],
                );
            }
            Err(cause) if self.active(id, generation) => {
                let mut state = self.state.lock().unwrap();
                if *state.generations.get(id).unwrap_or(&0) == generation {
                    state
                        .notification_requests
                        .entry(id.into())
                        .or_default()
                        .fail((self.now)(), &cause);
                    state.notifications.entry(id.into()).or_default().error = Some(cause.message);
                }
            }
            _ => {}
        }
        {
            let mut state = self.state.lock().unwrap();
            if *state.generations.get(id).unwrap_or(&0) == generation {
                state
                    .notification_requests
                    .entry(id.into())
                    .or_default()
                    .last_attempt_at = Some((self.now)());
            }
            state.notification_flights.remove(id);
        }
        if !self.account_exists(id) {
            self.providers.forget_comment_schedule(id);
        }
        flight.finish(Ok(Value::Null));
        let mut arrivals = crate::notification_activity::annotate(&arrivals);
        self.read_outbox.lock().unwrap().overlay(id, &mut arrivals);
        if arrivals.iter().any(|item| item["product"] == "figma") {
            self.store
                .lock()
                .unwrap()
                .overlay_figma_reads(id, &mut arrivals);
        }
        arrivals.retain(|item| item["read"] != true);
        let notified = !arrivals.is_empty()
            && self.online()
            && self.active(id, generation)
            && !self.stopped.load(Ordering::SeqCst);
        if notified {
            (self.emit)("new-notifications", json!(arrivals));
        }
        self.publish();
        if succeeded {
            self.hydrate_comment_details(id, generation, notified);
            self.sync_unread(id, generation);
        }
    }
    fn comment_details_active(&self, id: &str, generation: u64) -> bool {
        !self.stopped.load(Ordering::SeqCst)
            && self.online()
            && self.active(id, generation)
            && comment_rules_enabled(&self.store_settings())
            && self
                .state
                .lock()
                .unwrap()
                .notification_requests
                .get(id)
                .is_none_or(|request| !request.server_wait_active((self.now)()))
    }
    fn begin_comment_check<'a>(
        &'a self,
        id: &'a str,
        generation: u64,
    ) -> Option<CommentCheckLease<'a>> {
        {
            let mut state = self.state.lock().unwrap();
            if !state.online
                || self.stopped.load(Ordering::SeqCst)
                || *state.generations.get(id).unwrap_or(&0) != generation
            {
                return None;
            }
            *state
                .comment_checks
                .entry((id.to_owned(), generation))
                .or_default() += 1;
        }
        let lease = CommentCheckLease {
            service: self,
            account_id: id,
            generation,
        };
        self.publish();
        Some(lease)
    }
    fn hydrate_comment_details(&self, id: &str, generation: u64, mut notified: bool) {
        if !self.comment_details_active(id, generation) {
            return;
        }
        let Ok(account) = self.store_credentials(id) else {
            return;
        };
        if account["provider"] != "atlassian" {
            return;
        }
        let input = || {
            let settings = self.store_settings();
            let state = self.state.lock().unwrap();
            let entry = state.notifications.get(id)?;
            let items = entry
                .feed
                .items
                .iter()
                .filter(|item| !is_hidden_own_activity(item, &account, &settings))
                .cloned()
                .collect::<Vec<_>>();
            let urgent_ids = items
                .iter()
                .filter(|item| {
                    item["read"] != true
                        && entry
                            .pending_arrivals
                            .contains(&arrival_identity(item, &account))
                })
                .map(|item| text(item, "id").to_owned())
                .collect::<HashSet<_>>();
            Some((items, urgent_ids))
        };
        let Some((items, urgent_ids)) = input() else {
            return;
        };
        // Settled/history-only revalidation keeps its existing request policy,
        // but does not add unread lifecycle snapshots to every normal poll.
        let _check = if items.iter().any(|item| {
            item["read"] != true
                && !is_unavailable_comment(item, &account)
                && comment_body_pending(item, &account, true)
        }) {
            let Some(lease) = self.begin_comment_check(id, generation) else {
                return;
            };
            Some(lease)
        } else {
            None
        };
        let mut queued = HashSet::new();
        let mut activity_prompt_available = true;
        let mut resolved = |items: &[Value]| {
            for candidate in self.merge_comment_details(&account, generation, items) {
                queued.insert(arrival_identity(&candidate, &account));
            }
            let ready_activity = activity_prompt_available && {
                let state = self.state.lock().unwrap();
                state.notifications.get(id).is_some_and(|entry| {
                    crate::notification_activity::groups(&entry.feed.items)
                        .iter()
                        .any(|group| {
                            entry.feed.items.iter().any(|item| {
                                item["id"] == group.comment_id
                                    && queued.contains(&arrival_identity(item, &account))
                            })
                        })
                })
            };
            // One ready activity may bypass an earlier ordinary banner. Remaining
            // details share the final digest rather than sending a banner per body.
            if (!notified || ready_activity) && !queued.is_empty() {
                let emitted = self.emit_comment_arrivals(&account, generation, &queued);
                notified |= emitted;
                activity_prompt_available &= !(ready_activity && emitted);
                queued.clear();
            }
        };
        let active = || self.comment_details_active(id, generation);
        let run = || {
            let regular = CommentDetailPass {
                urgent_ids,
                ..Default::default()
            };
            let first = self
                .providers
                .stream_comment_details(&account, items, &regular, &mut resolved, &active)
                .ok()?;
            if !active() {
                return None;
            }
            let (items, urgent_ids) = input()?;
            let pending = items
                .iter()
                .filter(|item| {
                    item["read"] != true
                        && item["commentTextUnavailable"] != true
                        && comment_body_pending(item, &account, true)
                })
                .cloned()
                .collect::<Vec<_>>();
            let schedule =
                self.providers
                    .comment_schedule(&account, &pending, first.schedule.attempted);
            if !schedule.eligible_remaining || schedule.next_eligible_at.is_some() {
                return None;
            }
            // Startup backlog gets the same bounded followup as new arrivals.
            // At most 8 + 8 requests; server deadlines and one rotating slot remain.
            let followup = CommentDetailPass {
                urgent_ids,
                urgent_slots: 7,
                max_requests: 16_usize.saturating_sub(first.schedule.attempted).min(8),
            };
            self.providers
                .stream_comment_details(&account, items, &followup, &mut resolved, &active)
                .ok()
        };
        let _ = run();
        // A failed or budget-limited detail pass must not strand its attachment.
        // The unresolved comment keeps its own retry eligibility.
        {
            let state = self.state.lock().unwrap();
            if let Some(entry) = state.notifications.get(id) {
                queued.extend(
                    entry
                        .feed
                        .items
                        .iter()
                        .filter(|item| item["jiraAttachmentChange"].is_object())
                        .map(|item| arrival_identity(item, &account))
                        .filter(|identity| entry.pending_arrivals.contains(identity)),
                );
            }
        }
        self.emit_comment_arrivals(&account, generation, &queued);
    }
    fn emit_comment_arrivals(
        &self,
        account: &Value,
        generation: u64,
        identities: &HashSet<String>,
    ) -> bool {
        let id = text(account, "id");
        if identities.is_empty() || !self.comment_details_active(id, generation) {
            return false;
        }
        let candidates = {
            let mut state = self.state.lock().unwrap();
            if !state.online || *state.generations.get(id).unwrap_or(&0) != generation {
                return false;
            }
            let Some(entry) = state.notifications.get_mut(id) else {
                return false;
            };
            let mut identities = identities.clone();
            for group in crate::notification_activity::groups(&entry.feed.items) {
                if entry.feed.items.iter().any(|item| {
                    item["id"] == group.comment_id
                        && identities.contains(&arrival_identity(item, account))
                }) {
                    identities.extend(
                        entry
                            .feed
                            .items
                            .iter()
                            .filter(|item| group.member_ids.iter().any(|id| item["id"] == *id))
                            .map(|item| arrival_identity(item, account)),
                    );
                }
            }
            let candidates = entry
                .feed
                .items
                .iter()
                .filter(|item| {
                    let identity = arrival_identity(item, account);
                    item["read"] != true
                        && identities.contains(&identity)
                        && entry.pending_arrivals.contains(&identity)
                })
                .cloned()
                .collect();
            entry
                .pending_arrivals
                .retain(|identity| !identities.contains(identity));
            candidates
        };
        let settings = self.store_settings();
        let arrivals = self.notification_rules.format_items(
            &visible_activities(candidates, &self.store_accounts(), &settings),
            &settings["notificationRules"],
        );
        let mut arrivals = crate::notification_activity::annotate(&arrivals);
        self.read_outbox.lock().unwrap().overlay(id, &mut arrivals);
        arrivals.retain(|item| item["read"] != true);
        if arrivals.is_empty() || !self.comment_details_active(id, generation) {
            return false;
        }
        (self.emit)("new-notifications", json!(arrivals));
        true
    }
    fn merge_comment_details(
        &self,
        account: &Value,
        generation: u64,
        updates: &[Value],
    ) -> Vec<Value> {
        let id = text(account, "id");
        if !self.comment_details_active(id, generation) {
            return Vec::new();
        }
        let settings = self.store_settings();
        let mut candidates = Vec::new();
        let mut changed = false;
        {
            let mut state = self.state.lock().unwrap();
            if !state.online || *state.generations.get(id).unwrap_or(&0) != generation {
                return Vec::new();
            }
            let Some(entry) = state.notifications.get_mut(id) else {
                return Vec::new();
            };
            for update in updates
                .iter()
                .filter(|item| item["commentText"].is_string())
            {
                let reference = crate::notification_model::comment_reference(
                    update,
                    text(account, "siteHostname"),
                );
                if reference.is_none() {
                    continue;
                }
                let Some(item) = entry.feed.items.iter_mut().find(|item| {
                    item["id"] == update["id"]
                        && crate::notification_model::comment_reference(
                            item,
                            text(account, "siteHostname"),
                        ) == reference
                }) else {
                    continue;
                };
                for field in COMMENT_FIELDS {
                    if let Some(value) = update.get(field) {
                        if item.get(field) != Some(value) {
                            item[field] = value.clone();
                            changed = true;
                        }
                    }
                }
                let identity = arrival_identity(item, account);
                if !comment_body_pending(item, account, comment_rules_enabled(&settings))
                    && entry.pending_arrivals.contains(&identity)
                    && item["read"] != true
                {
                    candidates.push(item.clone());
                }
            }
        }
        if changed {
            self.publish();
        }
        candidates
    }
    fn load_older(&self, id: &str) -> Result<Value, String> {
        if id.is_empty() || !self.account_exists(id) {
            return Err("연결된 계정을 확인해 주세요.".into());
        }
        let (flight, previous, generation) = loop {
            let mut state = self.state.lock().unwrap();
            if let Some(flight) = state.notification_flights.get(id).cloned() {
                let loading_older = state.notifications.get(id).is_some_and(|e| e.loading_older);
                drop(state);
                let _ = flight.wait();
                if loading_older {
                    return Ok(self.snapshot());
                }
                continue;
            }
            let Some(previous) = state
                .notifications
                .get(id)
                .cloned()
                .filter(|p| has_value(&p.feed.continuation))
            else {
                return Ok(self.snapshot_unlocked(state));
            };
            if !state.online {
                return Err("오프라인이에요. 연결 후 다시 시도해 주세요.".into());
            }
            if state.mutations.contains(id) {
                return Err("읽음 처리가 끝난 뒤 다시 시도해 주세요.".into());
            }
            if (self.now)()
                < state
                    .notification_requests
                    .entry(id.into())
                    .or_default()
                    .next_retry_at
            {
                return Err("서버 재시도를 기다리는 중이에요. 잠시 후 다시 시도해 주세요.".into());
            }
            let flight = Arc::new(Flight::default());
            state.notification_flights.insert(id.into(), flight.clone());
            let entry = state.notifications.get_mut(id).unwrap();
            entry.loading_older = true;
            entry.older_error = None;
            break (flight, previous, *state.generations.get(id).unwrap_or(&0));
        };
        self.publish();
        let result = self
            .store_credentials(id)
            .map_err(provider_error)
            .and_then(|account| {
                self.read_notifications(&account, &previous.feed.continuation, &previous.feed.items)
                    .map(|(feed, received)| (account, feed, received))
            });
        let mut received = Vec::new();
        if self.active(id, generation) {
            let mut state = self.state.lock().unwrap();
            if *state.generations.get(id).unwrap_or(&0) == generation {
                match result {
                    Ok((account, mut result, receipt)) => {
                        received = receipt;
                        let entry = state.notifications.get_mut(id).unwrap();
                        merge_older_items(
                            &account,
                            &previous.feed.items,
                            &entry.feed.items,
                            &mut result.items,
                        );
                        entry.feed.items = result.items;
                        entry.feed.continuation = result.continuation;
                        entry.feed.truncated = has_value(&entry.feed.continuation);
                        entry.history_loaded = true;
                        entry.older_error = None;
                        state
                            .notification_requests
                            .entry(id.into())
                            .or_default()
                            .reset();
                    }
                    Err(cause) => {
                        state.notifications.get_mut(id).unwrap().older_error =
                            Some(cause.message.clone());
                        state
                            .notification_requests
                            .entry(id.into())
                            .or_default()
                            .fail((self.now)(), &cause);
                    }
                }
                if let Some(entry) = state.notifications.get_mut(id) {
                    entry.loading_older = false;
                }
            }
        }
        if !received.is_empty() && self.active(id, generation) {
            if let Err(error) = self.update_read_outbox(|queue| {
                queue.observed(id, &received);
                Ok(())
            }) {
                if let Some(entry) = self.state.lock().unwrap().notifications.get_mut(id) {
                    entry.older_error = Some(error);
                }
            }
        }
        self.state.lock().unwrap().notification_flights.remove(id);
        if !self.account_exists(id) {
            self.providers.forget_comment_schedule(id);
        }
        flight.finish(Ok(Value::Null));
        self.publish();
        Ok(self.snapshot())
    }
    fn snapshot_unlocked(&self, guard: std::sync::MutexGuard<'_, State>) -> Value {
        drop(guard);
        self.snapshot()
    }
    fn update_read_outbox<T>(
        &self,
        update: impl FnOnce(&mut ReadOutbox) -> Result<T, String>,
    ) -> Result<T, String> {
        self.update_read_outbox_with_jira_reads("", &[], true, update)
    }
    fn update_read_outbox_with_jira_reads<T>(
        &self,
        account_id: &str,
        local_ids: &[Value],
        read: bool,
        update: impl FnOnce(&mut ReadOutbox) -> Result<T, String>,
    ) -> Result<T, String> {
        self.with_store_write(|| {
            let mut queue = self.read_outbox.lock().unwrap();
            if let Some(error) = &queue.load_error {
                return Err(error.clone());
            }
            let before = queue.clone();
            let result = match update(&mut queue) {
                Ok(value) => value,
                Err(error) => {
                    *queue = before;
                    return Err(error);
                }
            };
            let value = queue.value();
            let outbox_change = (value != before.value()).then_some(value);
            if !local_ids.is_empty() || outbox_change.is_some() {
                let mut store = self.store.lock().unwrap();
                if let Err(error) =
                    store.save_notification_reads(account_id, local_ids, read, outbox_change)
                {
                    *queue = before;
                    return Err(error);
                }
            }
            Ok(result)
        })
    }
    fn mark_read(&self, input: &Value) -> Result<Value, String> {
        if !input.is_object() {
            return Err("읽음 요청을 확인해 주세요.".into());
        }
        let ids = input["ids"]
            .as_array()
            .filter(|ids| !ids.is_empty() && ids.len() <= 1000)
            .ok_or("올바르지 않은 읽음 요청이에요.")?;
        let read = match input.get("read") {
            None => true,
            Some(value) => value.as_bool().ok_or("올바르지 않은 읽음 요청이에요.")?,
        };
        let id = text(input, "accountId");
        let account = self
            .store_accounts()
            .into_iter()
            .find(|account| account["id"] == id)
            .ok_or("계정을 찾을 수 없어요.")?;
        let unique = ids.iter().cloned().collect::<HashSetValue>().0;
        if account["provider"] == "figma" {
            let items = {
                let state = self.state.lock().unwrap();
                let feed = &state
                    .notifications
                    .get(id)
                    .ok_or("현재 목록에서 알림을 찾을 수 없어요. 새로고침해 주세요.")?
                    .feed
                    .items;
                unique
                    .iter()
                    .map(|item_id| {
                        let item = feed
                            .iter()
                            .find(|item| item["id"] == *item_id)
                            .ok_or("현재 목록에서 알림을 찾을 수 없어요. 새로고침해 주세요.")?;
                        Ok((
                            item_id
                                .as_str()
                                .ok_or("올바르지 않은 읽음 요청이에요.")?
                                .to_owned(),
                            timestamp(item),
                        ))
                    })
                    .collect::<Result<Vec<_>, &str>>()?
            };
            let oldest = ((self.now)() as i64).saturating_sub(figma::RETENTION_MS as i64);
            self.with_store_write(|| {
                self.store
                    .lock()
                    .unwrap()
                    .set_figma_reads(id, items, read, oldest)
            })?;
            self.publish();
            return Ok(self.snapshot());
        }
        let inbox = self.store.lock().unwrap().jira_status_inbox(id);
        let (local_ids, unique): (Vec<_>, Vec<_>) = unique
            .into_iter()
            .partition(|item_id| inbox.as_ref().is_some_and(|inbox| inbox.contains(item_id)));
        let server_until = {
            let state = self.state.lock().unwrap();
            let items = state.notifications.get(id).map(|e| &e.feed.items);
            if unique
                .iter()
                .any(|id| !items.is_some_and(|items| items.iter().any(|item| item["id"] == *id)))
            {
                return Err("현재 목록에서 알림을 찾을 수 없어요. 새로고침해 주세요.".into());
            }
            state.notification_requests.get(id).map_or(0, |r| {
                if r.rate_limited {
                    r.next_retry_at
                } else {
                    r.retry_after_until
                }
            })
        };
        // Commit before publishing the optimistic projection or touching the network.
        self.update_read_outbox_with_jira_reads(id, &local_ids, read, |queue| {
            if !self.account_exists(id) {
                return Err("계정을 찾을 수 없어요.".into());
            }
            if !unique.is_empty() {
                queue.enqueue(id, &unique, read)?;
            }
            for entry in &mut queue.entries {
                if entry.account_id == id && unique.contains(&entry.id) {
                    entry.server_until = entry.server_until.max(server_until);
                }
            }
            Ok(())
        })?;
        if unique.is_empty() || !self.flush_read_outbox(id) {
            self.publish();
        }
        Ok(self.snapshot())
    }
    fn flush_read_outbox(&self, id: &str) -> bool {
        if self.stopped.load(Ordering::SeqCst) || !self.online() || !self.account_exists(id) {
            return false;
        }
        let batch = self.read_outbox.lock().unwrap().due(id, (self.now)());
        if batch.is_empty() {
            return false;
        }
        let generation = {
            let mut state = self.state.lock().unwrap();
            if state.notification_flights.contains_key(id)
                || state.mutations.contains(id)
                || state
                    .notification_requests
                    .get(id)
                    .is_some_and(|r| r.server_wait_active((self.now)()))
            {
                return false;
            }
            if let Some(entry) = state.notifications.get_mut(id) {
                if !entry.unread.complete || entry.unread.loading {
                    entry.unread.continuation = Value::Null;
                    entry.unread.seen.clear();
                }
                if entry.unread.loading {
                    state.refresh_after_mutation.insert(id.into());
                }
            }
            state.mutations.insert(id.into());
            *state.generations.get(id).unwrap_or(&0)
        };
        self.publish();
        // Each state-setting write is idempotent. Split opposite intentions, keeping
        // their revisions so a late reply cannot acknowledge a newer user choice.
        for read in [true, false] {
            let selected: Vec<_> = batch.iter().filter(|e| e.read == read).cloned().collect();
            if selected.is_empty() {
                continue;
            }
            if self.stopped.load(Ordering::SeqCst) || !self.online() || !self.active(id, generation)
            {
                break;
            }
            let ids: Vec<_> = selected.iter().map(|e| e.id.clone()).collect();
            let (result, credentials_blocked) = match self.store_credentials(id) {
                Ok(account) => (self.providers.mark_read(&account, &ids, read), false),
                Err(message) => (Err(provider_error(message)), true),
            };
            if !self.active(id, generation) {
                break;
            }
            let mut bytes = [0_u8; 8];
            let _ = getrandom::getrandom(&mut bytes);
            let random = u64::from_ne_bytes(bytes);
            let outcome = result.as_ref().map(|_| ()).map_err(|e| {
                let transient = !credentials_blocked
                    && e.status
                        .is_none_or(|status| matches!(status, 408 | 429 | 500 | 502 | 503 | 504));
                (
                    e.message.clone(),
                    !transient,
                    e.retry_after_ms
                        .unwrap_or(if e.status == Some(429) { 60_000 } else { 0 }),
                )
            });
            if let Err(error) = self.update_read_outbox(|queue| {
                queue.finish(&selected, outcome, (self.now)(), random);
                Ok(())
            }) {
                // Keep the saved intention if acknowledgement persistence fails.
                // Never silently lose it or roll back a user's read state.
                if let Some(entry) = self.state.lock().unwrap().notifications.get_mut(id) {
                    entry.error = Some(error);
                }
            }
            let mut state = self.state.lock().unwrap();
            if let Err(cause) = &result {
                if cause.status == Some(429) || cause.retry_after_ms.is_some_and(|ms| ms > 0) {
                    state
                        .notification_requests
                        .entry(id.into())
                        .or_default()
                        .fail((self.now)(), cause);
                }
            } else if let Some(entry) = state.notifications.get_mut(id) {
                for item in &mut entry.feed.items {
                    if ids.contains(&item["id"]) {
                        item["read"] = json!(read);
                    }
                }
                if has_value(&entry.feed.continuation)
                    && self
                        .store_accounts()
                        .iter()
                        .any(|a| a["id"] == id && a["provider"] == "gitlab")
                {
                    entry.feed.continuation = json!({"pending":1,"done":1});
                }
            }
            if result.is_err() {
                break;
            }
        }
        let refresh = {
            let mut state = self.state.lock().unwrap();
            state.mutations.remove(id);
            state.refresh_after_mutation.remove(id)
        };
        self.publish();
        if refresh {
            self.sync_account(id, 0);
        }
        true
    }
}

#[derive(Hash, PartialEq, Eq)]
struct ValueKey(String);
struct HashSetValue(Vec<Value>);
impl FromIterator<Value> for HashSetValue {
    fn from_iter<T: IntoIterator<Item = Value>>(iter: T) -> Self {
        let mut values = Vec::new();
        for value in iter {
            if !values.contains(&value) {
                values.push(value);
            }
        }
        Self(values)
    }
}
fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}
fn array(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}
fn optional_time(at: u64) -> Value {
    if at == 0 {
        Value::Null
    } else {
        json!(at)
    }
}
fn has_value(value: &Value) -> bool {
    !value.is_null() && value != &json!(false)
}
fn provider_error(message: String) -> ProviderError {
    ProviderError {
        message,
        status: None,
        retry_after_ms: None,
    }
}
fn timestamp(item: &Value) -> i64 {
    chrono::DateTime::parse_from_rfc3339(text(item, "timestamp"))
        .map(|t| t.timestamp_millis())
        .unwrap_or(0)
}
fn arrival_identity(item: &Value, account: &Value) -> String {
    json!([
        item["id"],
        crate::notification_model::comment_reference(item, text(account, "siteHostname"))
    ])
    .to_string()
}
fn comment_rules_enabled(settings: &Value) -> bool {
    settings.get("notificationRules").is_none_or(|rules| {
        rules
            .as_array()
            .is_some_and(|rules| rules.iter().any(|rule| rule["enabled"] != false))
    })
}
fn comment_body_pending(item: &Value, account: &Value, include_comments: bool) -> bool {
    include_comments
        && account["provider"] == "atlassian"
        && !text(account, "siteCloudId").is_empty()
        && (!item["commentText"].is_string() || item["commentTextUnavailable"] == true)
        && crate::notification_model::comment_reference(item, text(account, "siteHostname"))
            .is_some()
}
fn visible_activities(items: Vec<Value>, accounts: &[Value], settings: &Value) -> Vec<Value> {
    let include_comments = comment_rules_enabled(settings);
    items
        .into_iter()
        .filter(|item| figma_comment_enabled(item, settings))
        .filter(|item| {
            let Some(account) = accounts.iter().find(|a| a["id"] == item["accountId"]) else {
                return true;
            };
            if is_unavailable_comment(item, account)
                || comment_body_pending(item, account, include_comments)
            {
                return false;
            }
            !is_hidden_own_activity(item, account, settings)
        })
        .collect()
}

fn is_figma_additional_comment(item: &Value) -> bool {
    item["product"] == "figma" && item["eventType"] == "comment"
}

fn figma_comment_enabled(item: &Value, settings: &Value) -> bool {
    settings["figmaAllComments"] == true || !is_figma_additional_comment(item)
}

fn is_hidden_own_activity(item: &Value, account: &Value, settings: &Value) -> bool {
    settings["hideOwnActivity"] != false && is_own_activity(item, account)
}

fn is_own_activity(item: &Value, account: &Value) -> bool {
    let actor = &item["actorId"];
    let user = &account["userId"];
    has_value(actor)
        && actor != ""
        && has_value(user)
        && user != ""
        && actor.as_str()
            == Some(
                user.as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| user.to_string())
                    .as_str(),
            )
}

fn is_unavailable_comment(item: &Value, account: &Value) -> bool {
    account["provider"] == "atlassian"
        && item["commentTextUnavailable"] == true
        && item["commentTextUnavailableStatus"] == 404
        && crate::notification_model::comment_reference(item, text(account, "siteHostname"))
            .is_some()
}

// This neutral display projection is deliberately separate from visible_activities:
// an unverified body must never become a new-notification candidate or a template input.
fn unavailable_comment_notices(
    items: &[Value],
    accounts: &[Value],
    settings: &Value,
) -> Vec<Value> {
    items.iter().filter_map(|item| {
        let account = accounts.iter().find(|a| a["id"] == item["accountId"])?;
        if !is_unavailable_comment(item, account)
            || is_hidden_own_activity(item, account, settings)
        {
            return None;
        }
        let mut notice = json!({
            "title": if text(item, "subjectTitle").is_empty() { "Jira 댓글" } else { text(item, "subjectTitle") },
            "description": "삭제되었거나 접근할 수 없는 댓글이에요.",
            "commentTextUnavailableStatus": 404
        });
        for field in ["id", "accountId", "product", "url", "timestamp", "read"] {
            if let Some(value) = item.get(field) { notice[field] = value.clone(); }
        }
        Some(notice)
    }).collect()
}

pub fn validate_account(input: &Value) -> Result<Value, String> {
    if !matches!(text(input, "provider"), "atlassian" | "gitlab" | "figma") {
        return Err("지원하지 않는 서비스예요.".into());
    }
    let token = input["token"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 16384)
        .ok_or("API 토큰을 입력해 주세요.")?;
    let provider = text(input, "provider");
    let username = input["username"].as_str().unwrap_or("");
    if provider == "atlassian" && !username.contains('@') {
        return Err("Atlassian 계정 이메일을 입력해 주세요.".into());
    }
    let base = match provider {
        "atlassian" => "https://home.atlassian.com",
        "figma" => figma::API,
        _ => text(input, "baseUrl"),
    };
    let url = url::Url::parse(base).map_err(|_| "올바른 서버 주소를 입력해 주세요.")?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !matches!(url.path(), "" | "/")
        || url.host_str().is_none()
    {
        return Err("https://로 시작하는 서버 기본 주소를 입력해 주세요.".into());
    }
    let storage = input
        .get("storage")
        .filter(|v| !v.is_null())
        .and_then(Value::as_str)
        .unwrap_or("keychain");
    if !matches!(storage, "keychain" | "session")
        || input
            .get("storage")
            .is_some_and(|v| !v.is_null() && !v.is_string())
    {
        return Err("토큰 저장 방식을 선택해 주세요.".into());
    }
    let mut validated = json!({"storage":storage,"provider":provider,"username":username.trim(),"baseUrl":url.origin().ascii_serialization(),"token":token.trim()});
    if provider == "figma" {
        let (keys, links) = validate_figma_files(&input["figmaFiles"])?;
        validated["figmaFiles"] = json!(keys);
        validated["figmaFileLinks"] = json!(links);
    }
    Ok(validated)
}

fn validate_figma_files(input: &Value) -> Result<(Vec<String>, Vec<String>), String> {
    let count_error = "Figma 파일 링크를 1개 이상, 최대 5개 입력해 주세요.";
    let link_error = "올바른 Figma 파일 링크를 입력해 주세요.";
    let (links, legacy) = match input {
        Value::String(text) if text.len() <= 8192 => (
            text.split(|c: char| c.is_whitespace() || c == ',')
                .filter(|link| !link.is_empty())
                .collect::<Vec<_>>(),
            true,
        ),
        Value::Array(values) if values.len() <= figma::MAX_FILES => (
            values
                .iter()
                .map(|item| item.as_str().ok_or(link_error))
                .collect::<Result<Vec<_>, _>>()?,
            false,
        ),
        _ => return Err(count_error.into()),
    };
    let mut keys = Vec::new();
    let mut canonical_links = Vec::new();
    for link in links {
        let link = link.trim();
        if link.len() > 8192 || link.contains(char::is_whitespace) {
            return Err(link_error.into());
        }
        let (key, url) = figma_file_link(link).ok_or(link_error)?;
        if keys.contains(&key) {
            if legacy {
                continue;
            }
            return Err("같은 Figma 파일이 두 번 들어 있어요.".into());
        }
        keys.push(key);
        canonical_links.push(url);
    }
    if keys.is_empty() || keys.len() > figma::MAX_FILES {
        return Err(count_error.into());
    }
    Ok((keys, canonical_links))
}

fn figma_file_link(link: &str) -> Option<(String, String)> {
    let mut url = url::Url::parse(link).ok()?;
    if url.scheme() != "https"
        || !matches!(url.host_str(), Some("www.figma.com" | "figma.com"))
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let mut path = url.path_segments()?;
    if !matches!(path.next(), Some("design" | "file" | "board")) {
        return None;
    }
    let key = path
        .next()
        .filter(|key| {
            (1..=figma::MAX_FILE_KEY_LEN).contains(&key.len())
                && key.bytes().all(|b| b.is_ascii_alphanumeric())
        })
        .map(str::to_owned)?;
    url.set_query(None);
    url.set_fragment(None);
    Some((key, url.into()))
}

impl NativeService {
    fn start_work(&self) {
        let mut state = self.state.lock().unwrap();
        if !state.work_started {
            state.work_started = true;
            state.work_polled_at = (self.now)();
        }
    }
    pub fn work_snapshot(&self) -> Value {
        let accounts = self.store_accounts();
        let state = self.state.lock().unwrap();
        let accounts = accounts
            .into_iter()
            .filter(|account| account["provider"] != "figma")
            .map(|account| {
                let id = text(&account, "id");
                let mut cached = state.work.get(id).cloned().unwrap_or_default();
                for (field, value) in [
                    ("accountId", json!(id)),
                    ("provider", account["provider"].clone()),
                    ("name", account["name"].clone()),
                ] {
                    cached.metadata.entry(field).or_insert(value);
                }
                cached
                    .metadata
                    .insert("loading".into(), json!(state.work_flights.contains_key(id)));
                cached.metadata.insert(
                    "nextRetryAt".into(),
                    optional_time(
                        state
                            .work_requests
                            .get(id)
                            .map_or(0, |request| request.next_retry_at),
                    ),
                );
                cached
            })
            .collect();
        json!(WorkSnapshot {
            loaded: true,
            online: state.online,
            accounts
        })
    }

    fn work_keys(&self) -> Vec<String> {
        let accounts = self.store_accounts();
        let mut keys = Vec::new();
        {
            let state = self.state.lock().unwrap();
            for account in &accounts {
                if let Some(entry) = state.work.get(text(account, "id")) {
                    for issue in &entry.issues {
                        push_unique(&mut keys, text(issue, "key").to_owned());
                    }
                }
            }
        }
        for item in array(&self.snapshot()["notifications"]) {
            if item["product"] != "jira" {
                continue;
            }
            if let Ok(url) = url::Url::parse(text(&item, "url")) {
                if let Some(key) = url.path().strip_prefix("/browse/") {
                    let key = key.trim_end_matches('/').to_uppercase();
                    if valid_ticket_key(&key) {
                        push_unique(&mut keys, key);
                    }
                }
            }
        }
        keys
    }
    fn link_context(&self) -> Value {
        let accounts = self.store_accounts();
        let origins: Vec<String> = accounts
            .iter()
            .filter(|a| a["provider"] == "gitlab")
            .filter_map(|a| url::Url::parse(text(a, "baseUrl")).ok())
            .filter(|u| u.scheme() == "https")
            .map(|u| u.origin().ascii_serialization())
            .collect();
        let mut references = Vec::new();
        let state = self.state.lock().unwrap();
        for account in &accounts {
            if let Some(entry) = state.work.get(text(account, "id")) {
                for issue in &entry.issues {
                    for mut link in array(&issue["mergeRequestLinks"]) {
                        link["issueUrl"] = issue["url"].clone();
                        link["key"] = issue["key"].clone();
                        references.push(link);
                    }
                }
            }
        }
        json!({"gitlabOrigins":origins,"references":references})
    }
    fn work_retry_at(&self, id: &str) -> u64 {
        self.state
            .lock()
            .unwrap()
            .work_requests
            .get(id)
            .map_or(0, |s| s.next_retry_at)
    }
    fn defer_work(&self, id: &str, cause: &ProviderError) {
        self.state
            .lock()
            .unwrap()
            .work_requests
            .entry(id.into())
            .or_default()
            .fail((self.now)(), cause);
    }
    pub fn refresh_work(&self, min_age_ms: u64) -> Result<Value, String> {
        let flight = {
            let mut state = self.state.lock().unwrap();
            if let Some(flight) = state.work_refresh.clone() {
                drop(state);
                return flight.wait();
            }
            let flight = Arc::new(Flight::default());
            state.work_refresh = Some(flight.clone());
            flight
        };
        let accounts = self.store_accounts();
        let ids: HashSet<String> = accounts.iter().map(|a| text(a, "id").to_owned()).collect();
        {
            let mut state = self.state.lock().unwrap();
            state.work.retain(|id, _| ids.contains(id));
            state.work_requests.retain(|id, _| ids.contains(id));
        }
        // Jira must complete first: its assigned issue keys/references feed GitLab discovery.
        for provider in ["atlassian", "gitlab"] {
            let accounts = self.store_accounts();
            std::thread::scope(|scope| {
                for account in accounts.iter().filter(|a| a["provider"] == provider) {
                    scope.spawn(move || self.sync_work_account(account, min_age_ms));
                }
            });
        }
        {
            let mut state = self.state.lock().unwrap();
            state.work_refresh = None;
        }
        let result = self.work_snapshot();
        flight.finish(Ok(result.clone()));
        Ok(result)
    }
    fn sync_work_account(&self, account: &Value, min_age_ms: u64) {
        let id = text(account, "id");
        let (flight, generation, failures_at_start) = {
            let mut state = self.state.lock().unwrap();
            if !state.online {
                return;
            }
            if let Some(flight) = state.work_flights.get(id).cloned() {
                drop(state);
                let _ = flight.wait();
                return;
            }
            let now = (self.now)();
            let status = state.work_requests.entry(id.into()).or_default();
            if now < status.next_retry_at
                || status
                    .last_attempt_at
                    .is_some_and(|at| now.saturating_sub(at) < min_age_ms)
            {
                return;
            }
            let failures = status.failures;
            let flight = Arc::new(Flight::default());
            state.work_flights.insert(id.into(), flight.clone());
            (flight, *state.generations.get(id).unwrap_or(&0), failures)
        };
        self.publish_work();
        let result = self
            .store_credentials(id)
            .map_err(provider_error)
            .and_then(|credentials| {
                let value =
                    self.providers
                        .work(&credentials, &self.work_keys(), &self.link_context())?;
                serde_json::from_value::<AccountWork>(value)
                    .map_err(|_| ProviderError::new("업무 응답 형식이 예상과 달라요."))
            });
        if self.active(id, generation) {
            let mut state = self.state.lock().unwrap();
            if *state.generations.get(id).unwrap_or(&0) == generation {
                match result {
                    Ok(mut result) => {
                        result.last_sync_at = Some((self.now)());
                        result.error = None;
                        state.work.insert(id.into(), result);
                        // A context request can install a newer shared server deadline during IO.
                        let status = state.work_requests.entry(id.into()).or_default();
                        if status.failures == failures_at_start {
                            status.reset();
                        }
                    }
                    Err(cause) => {
                        state
                            .work_requests
                            .entry(id.into())
                            .or_default()
                            .fail((self.now)(), &cause);
                        state.work.entry(id.into()).or_default().error = Some(cause.message);
                    }
                }
                state
                    .work_requests
                    .entry(id.into())
                    .or_default()
                    .last_attempt_at = Some((self.now)());
            }
        }
        self.state.lock().unwrap().work_flights.remove(id);
        flight.finish(Ok(Value::Null));
        self.publish_work();
    }
    fn context_account(&self, request: &TicketContextRequest) -> Result<Value, String> {
        let matches: Vec<Value> = self
            .store_accounts()
            .into_iter()
            .filter(|a| {
                a["provider"] == "atlassian"
                    && request
                        .site
                        .as_ref()
                        .is_none_or(|site| text(a, "siteHostname").to_lowercase() == *site)
                    && request.account_id.as_ref().is_none_or(|id| a["id"] == *id)
            })
            .collect();
        match matches.len() {
            0=>Err("조건에 맞는 연결된 Jira 계정이 없어요. 계정 연결과 --site/--account를 확인해 주세요.".into()),
            1=>Ok(matches[0].clone()),
            _=>Err("Jira 계정을 하나로 선택해 주세요. --site HOST 또는 --account ID를 사용하세요.".into()),
        }
    }
    fn cached_context(&self, entry: &ContextEntry, error: Option<&str>, retry_at: u64) -> Value {
        let mut value = entry.value.clone().unwrap_or(Value::Null);
        let accounts = self.store_accounts();
        value["work"]["accounts"] = json!(array(&value["work"]["accounts"])
            .into_iter()
            .filter(|a| accounts.iter().any(|active| active["id"] == a["accountId"]))
            .collect::<Vec<_>>());
        let online = self.online();
        value["work"]["online"] = json!(online);
        value["online"] = json!(online);
        value["stale"] = json!(error.is_some());
        value["error"] = json!(error);
        value["nextRetryAt"] = optional_time(retry_at);
        value
    }
    pub fn ticket_context(&self, input: &Value) -> Result<Value, String> {
        let request = TicketContextRequest::try_from(input)?;
        let key = request.key.as_str();
        let account = self.context_account(&request)?;
        let account_id = text(&account, "id");
        let cache_id = format!("{account_id}:{key}");
        let active_ids: HashSet<String> = self
            .store_accounts()
            .iter()
            .map(|a| text(a, "id").to_owned())
            .collect();
        let (flight, mut entry, generation) = {
            let mut state = self.state.lock().unwrap();
            if let Some(flight) = state.context_flights.get(&cache_id).cloned() {
                drop(state);
                return flight.wait();
            }
            state
                .contexts
                .retain(|_, entry| active_ids.contains(&entry.account_id));
            let mut entry =
                state
                    .contexts
                    .get(&cache_id)
                    .cloned()
                    .unwrap_or_else(|| ContextEntry {
                        account_id: account_id.into(),
                        ..Default::default()
                    });
            let now = (self.now)();
            let retry_at = entry.retry.next_retry_at.max(
                state
                    .work_requests
                    .get(account_id)
                    .map_or(0, |s| s.next_retry_at),
            );
            if !state.online || now < retry_at {
                let message = if !state.online {
                    "오프라인이에요. 연결 후 다시 조회해 주세요."
                } else {
                    "서버 재시도 대기 중이에요. 잠시 후 다시 확인해 주세요."
                };
                drop(state);
                return if entry.value.is_some() {
                    Ok(self.cached_context(&entry, Some(message), retry_at))
                } else {
                    Err(message.into())
                };
            }
            let min_age = if request.freshness == ContextFreshness::Refresh {
                10_000
            } else {
                WORK_MS
            };
            if entry
                .last_attempt_at_ms
                .is_some_and(|at| now.saturating_sub(at) < min_age)
            {
                drop(state);
                return if entry.value.is_some() {
                    Ok(self.cached_context(
                        &entry,
                        entry.error.as_deref(),
                        entry.retry.next_retry_at,
                    ))
                } else {
                    Err(entry
                        .error
                        .unwrap_or("최근 요청이 진행 중이에요. 잠시 후 다시 확인해 주세요.".into()))
                };
            }
            if state.context_flights.len() >= 4 {
                return Err(
                    "상세 조회가 많아요. 진행 중인 조회가 끝나면 다시 요청해 주세요.".into(),
                );
            }
            state.context_sequence += 1;
            entry.touched = state.context_sequence;
            state.contexts.insert(cache_id.clone(), entry.clone());
            while state.contexts.len() > 25 {
                let oldest = state
                    .contexts
                    .iter()
                    .filter(|(id, _)| **id != cache_id && !state.context_flights.contains_key(*id))
                    .min_by_key(|(_, entry)| entry.touched)
                    .map(|(id, _)| id.clone());
                if let Some(id) = oldest {
                    state.contexts.remove(&id);
                } else {
                    break;
                }
            }
            let flight = Arc::new(Flight::default());
            state
                .context_flights
                .insert(cache_id.clone(), flight.clone());
            (
                flight,
                entry,
                *state.generations.get(account_id).unwrap_or(&0),
            )
        };
        let result = (|| {
            let origins = self.link_context()["gitlabOrigins"].clone();
            let credentials = self.store_credentials(account_id).map_err(provider_error)?;
            let full =
                self.providers
                    .context(&credentials, key, &json!({"gitlabOrigins":origins}))?;
            let issue = &full["issue"];
            let mut accounts = vec![
                json!({"accountId":account_id,"provider":"atlassian","name":account["name"],"lastSyncAt":(self.now)(),"issues":[issue],"mergeRequests":[],"error":null}),
            ];
            let references: Vec<Value> = array(&issue["mergeRequestLinks"])
                .into_iter()
                .map(|mut link| {
                    link["issueUrl"] = issue["url"].clone();
                    link["key"] = issue["key"].clone();
                    link
                })
                .collect();
            for gitlab in self
                .store_accounts()
                .iter()
                .filter(|a| a["provider"] == "gitlab")
            {
                let id = text(gitlab, "id");
                let gitlab_generation = self.generation(id);
                let previous = entry
                    .value
                    .as_ref()
                    .and_then(|v| v["work"]["accounts"].as_array())
                    .and_then(|a| a.iter().find(|a| a["accountId"] == id))
                    .cloned();
                let work = if (self.now)() < self.work_retry_at(id) {
                    Err(provider_error("GitLab 서버 재시도 대기 중이에요.".into()))
                } else {
                    self.store_credentials(id).map_err(provider_error).and_then(|credentials|self.providers.work(&credentials,&[key.to_owned()],&json!({"gitlabOrigins":origins,"references":references,"onlyLinked":true})))
                };
                if !self.active(id, gitlab_generation) {
                    continue;
                }
                let mut value = match work {
                    Ok(mut value) => {
                        value["lastSyncAt"] = json!((self.now)());
                        value["error"] = Value::Null;
                        value
                    }
                    Err(cause) => {
                        if cause.status.is_some_and(|s| s == 429 || s >= 500) {
                            self.defer_work(id, &cause);
                        }
                        let mut value = previous.unwrap_or_else(|| json!({}));
                        value["issues"] = json!([]);
                        if !value["mergeRequests"].is_array() {
                            value["mergeRequests"] = json!([]);
                        }
                        value["error"] = json!(cause.message);
                        value["nextRetryAt"] = optional_time(self.work_retry_at(id));
                        value
                    }
                };
                value["accountId"] = json!(id);
                value["provider"] = json!("gitlab");
                value["name"] = gitlab["name"].clone();
                accounts.push(value);
            }
            if !self.active(account_id, generation) {
                return Err(provider_error("조회 중 계정이 제거됐어요.".into()));
            }
            let value = json!({"work":{"loaded":true,"online":true,"accounts":accounts},"description":full["description"],"comments":full["comments"],"changes":full["changes"],"fetchedAt":(self.now)(),"accountId":account_id});
            let retry_after = full["changes"]["retryAfterMs"].as_u64().unwrap_or(0);
            if retry_after > 0 {
                self.defer_work(
                    account_id,
                    &ProviderError {
                        message: String::new(),
                        status: None,
                        retry_after_ms: Some(retry_after),
                    },
                );
            }
            Ok((value, retry_after))
        })();
        let output = if !self.active(account_id, generation) {
            self.state.lock().unwrap().contexts.remove(&cache_id);
            Err("조회 중 계정이 제거됐어요.".into())
        } else {
            match result {
                Ok((value, retry_after)) => {
                    entry.value = Some(value);
                    entry.error = None;
                    entry.retry.reset();
                    if retry_after > 0 {
                        entry.retry.next_retry_at = (self.now)().saturating_add(retry_after);
                    }
                    Ok(self.cached_context(&entry, None, entry.retry.next_retry_at))
                }
                Err(cause) => {
                    entry.retry.fail((self.now)(), &cause);
                    entry.error = Some(cause.message.clone());
                    if cause.status.is_some_and(|s| s == 429 || s >= 500) {
                        self.defer_work(account_id, &cause);
                    }
                    if entry.value.is_some() {
                        Ok(self.cached_context(
                            &entry,
                            Some(&cause.message),
                            entry.retry.next_retry_at,
                        ))
                    } else {
                        Err(cause.message)
                    }
                }
            }
        };
        entry.last_attempt_at_ms = Some((self.now)());
        {
            let mut state = self.state.lock().unwrap();
            if *state.generations.get(account_id).unwrap_or(&0) == generation
                && active_ids.contains(account_id)
                && state.contexts.contains_key(&cache_id)
            {
                state.contexts.insert(cache_id.clone(), entry);
            }
            state.context_flights.remove(&cache_id);
        }
        flight.finish(output.clone());
        output
    }
}
fn push_unique(values: &mut Vec<String>, value: String) {
    if !value.is_empty() && !values.contains(&value) {
        values.push(value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::path::PathBuf;
    use std::sync::mpsc;
    use std::thread::{self, JoinHandle};

    struct Server {
        address: String,
        stop: Arc<AtomicBool>,
        thread: Option<JoinHandle<()>>,
    }
    impl Server {
        fn new(handler: Arc<dyn Fn(Value) -> Value + Send + Sync>) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap().to_string();
            let stop = Arc::new(AtomicBool::new(false));
            let stopped = stop.clone();
            let thread = thread::spawn(move || {
                for stream in listener.incoming() {
                    if stopped.load(Ordering::SeqCst) {
                        break;
                    }
                    let mut stream = stream.unwrap();
                    let handler = handler.clone();
                    thread::spawn(move || {
                        stream
                            .set_read_timeout(Some(Duration::from_secs(3)))
                            .unwrap();
                        let mut bytes = Vec::new();
                        let mut chunk = [0; 4096];
                        let (header_end, length) = loop {
                            let read = stream.read(&mut chunk).unwrap();
                            if read == 0 {
                                return;
                            }
                            bytes.extend_from_slice(&chunk[..read]);
                            if let Some(at) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                                let header = String::from_utf8_lossy(&bytes[..at]);
                                let length = header
                                    .lines()
                                    .find_map(|line| {
                                        line.split_once(':')
                                            .filter(|(k, _)| {
                                                k.eq_ignore_ascii_case("content-length")
                                            })
                                            .map(|(_, v)| v.trim().parse::<usize>().unwrap())
                                    })
                                    .unwrap_or(0);
                                break (at + 4, length);
                            }
                        };
                        while bytes.len() < header_end + length {
                            let read = stream.read(&mut chunk).unwrap();
                            if read == 0 {
                                return;
                            }
                            bytes.extend_from_slice(&chunk[..read]);
                        }
                        let request: Value =
                            serde_json::from_slice(&bytes[header_end..header_end + length])
                                .unwrap();
                        let body = handler(request).to_string();
                        let response=format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body);
                        let _ = stream.write_all(response.as_bytes());
                    });
                }
            });
            Self {
                address,
                stop,
                thread: Some(thread),
            }
        }
    }
    impl Drop for Server {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            let _ = TcpStream::connect(&self.address);
            if let Some(thread) = self.thread.take() {
                thread.join().unwrap();
            }
        }
    }
    struct Fixture {
        service: Arc<NativeService>,
        store: Arc<Mutex<AccountStore>>,
        clock: Arc<AtomicU64>,
        events: Arc<Mutex<Vec<(String, Value)>>>,
        path: PathBuf,
        _server: Server,
    }
    impl Fixture {
        fn new(handler: impl Fn(Value) -> Value + Send + Sync + 'static) -> Self {
            Self::with_provider(handler, None)
        }
        fn with_provider(
            handler: impl Fn(Value) -> Value + Send + Sync + 'static,
            custom: Option<Providers>,
        ) -> Self {
            let server = Server::new(Arc::new(handler));
            let path = std::env::temp_dir()
                .join(format!("nuuasify-native-service-{}", uuid::Uuid::new_v4()));
            let store = Arc::new(Mutex::new(AccountStore::new(path.clone()).unwrap()));
            let providers = Arc::new(custom.unwrap_or_else(|| {
                Providers::with_test_transport(&format!("http://{}", server.address)).unwrap()
            }));
            let clock = Arc::new(AtomicU64::new(1000));
            let now = clock.clone();
            let events = Arc::new(Mutex::new(Vec::new()));
            let emitted = events.clone();
            let service = NativeService::with_backends(
                store.clone(),
                providers,
                Arc::new(move |event, value| emitted.lock().unwrap().push((event.into(), value))),
                Arc::new(move || now.load(Ordering::SeqCst)),
            );
            Self {
                service,
                store,
                clock,
                events,
                path,
                _server: server,
            }
        }
        fn account(&self, provider: &str) -> String {
            let profile = json!({"name":"합성 사용자","userId":"self","siteHostname":"team.atlassian.net","siteCloudId":"cloud"});
            crate::account_store::add(&self.store, &json!({"storage":"session","provider":provider,"baseUrl":if provider=="gitlab" {"https://git.example.com"} else {"https://home.atlassian.com"},"username":"sample@example.com","token":"synthetic-private-token"}),&profile).unwrap()
        }
        fn advance(&self, ms: u64) {
            self.clock.fetch_add(ms, Ordering::SeqCst);
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            self.service.stop();
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }
    fn ok(value: Value) -> Value {
        json!({"ok":true,"value":value})
    }
    #[test]
    fn jira_status_supplement_initializes_silently_and_keeps_server_read_ids_separate() {
        let rest_limited = Arc::new(AtomicBool::new(false));
        let limited = rest_limited.clone();
        let server_reads = Arc::new(Mutex::new(Vec::new()));
        let reads = server_reads.clone();
        let f = Fixture::new(move |request| match text(&request, "method") {
            "jiraStatus" if limited.load(Ordering::SeqCst) => json!({
                "ok":false,"error":{"status":429,"retryAfterMs":180000,"message":"제한"}
            }),
            "jiraStatus" if text(&request, "path").starts_with("/search/") => ok(json!({
                "issues":[{"id":"42","key":"DEMO-1","fields":{"summary":"합성 업무"}}],"isLast":true
            })),
            "jiraStatus" => {
                assert!(request["account"].get("jiraStatusInbox").is_none());
                ok(json!({"maxResults":100,"total":2,"values":[
                    {"id":"old","created":"2025-12-31T23:59:00Z","author":{"accountId":"writer"},"items":[{"fieldId":"status","toString":"대기"}]},
                    {"id":"new","created":"2026-01-01T00:01:00Z","author":{"accountId":"writer"},"items":[{"fieldId":"status","fromString":"대기","toString":"완료"}]}
                ]}))
            }
            "markRead" => {
                reads.lock().unwrap().push(request["ids"].clone());
                ok(Value::Null)
            }
            _ => default_response(&request),
        });
        let started = 1_767_225_600_000;
        f.clock.store(started, Ordering::SeqCst);
        let id = f.account("atlassian");
        f.service.refresh(0);
        f.service.sync_jira_status(&id, 0, started);
        assert!(f.service.snapshot()["notifications"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["eventType"] != "jira-status-changed"));
        f.advance(120_000);
        f.service.sync_jira_status(&id, 0, started);
        let local_id = "jira-status:42:new";
        let find_local = |snapshot: &Value| {
            snapshot["notifications"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["id"] == local_id)
                .cloned()
                .unwrap()
        };
        assert_eq!(find_local(&f.service.snapshot())["read"], false);
        assert!(f.service.snapshot()["accounts"][0]
            .get("jiraStatusInbox")
            .is_none());
        assert_eq!(
            f.events
                .lock()
                .unwrap()
                .iter()
                .filter(|(event, payload)| {
                    event == "new-notifications" && payload[0]["id"] == local_id
                })
                .count(),
            1
        );

        f.service
            .mark_read(&json!({"accountId":id,"ids":[local_id,"one"]}))
            .unwrap();
        assert_eq!(find_local(&f.service.snapshot())["read"], true);
        assert_eq!(*server_reads.lock().unwrap(), [json!(["one"])]);
        f.service
            .mark_read(&json!({"accountId":id,"ids":[local_id],"read":false}))
            .unwrap();
        assert_eq!(find_local(&f.service.snapshot())["read"], false);
        assert_eq!(server_reads.lock().unwrap().len(), 1);

        rest_limited.store(true, Ordering::SeqCst);
        f.advance(120_000);
        f.service.sync_jira_status(&id, 0, started);
        assert!(f.service.snapshot()["accounts"][0]["error"].is_null());
        assert_eq!(
            f.service.state.lock().unwrap().jira_status_requests[&id].retry_after_until,
            started + 420_000
        );
    }

    #[test]
    fn atlassian_and_gitlab_tokens_require_same_account_and_feed_access() {
        for provider in ["atlassian", "gitlab"] {
            let phase = Arc::new(AtomicU64::new(0));
            let response_phase = phase.clone();
            let f = Fixture::new(move |request| {
                assert_eq!(request["account"]["provider"], provider);
                assert!(request["account"].get("token").is_none());
                let phase = response_phase.load(Ordering::SeqCst);
                match text(&request, "method") {
                    "profile" => ok(json!({
                        "userId":if phase == 0 {"other"} else {"self"},
                        "siteCloudId":if phase == 1 {"other-site"} else {"cloud"},
                    })),
                    "unreadNotifications" if phase < 3 => {
                        json!({"ok":false,"error":{"status":403,"message":"알림을 조회할 권한이 없어요."}})
                    }
                    "unreadNotifications" => ok(json!({"items":[]})),
                    _ => panic!("unexpected provider operation"),
                }
            });
            let id = f.account(provider);
            let rotate = || {
                f.service.dispatch(
                    "account-token-update",
                    json!({"accountId":id,"token":"replacement-test-token"}),
                )
            };
            let original = f.service.store_credentials(&id).unwrap();
            assert!(rotate().unwrap_err().contains("연결된 계정"));
            if provider == "atlassian" {
                phase.store(1, Ordering::SeqCst);
                assert!(rotate().unwrap_err().contains("Atlassian 사이트"));
            }
            phase.store(2, Ordering::SeqCst);
            assert!(rotate().unwrap_err().contains("알림을 조회할 권한"));
            assert_eq!(f.service.store_credentials(&id).unwrap(), original);
            phase.store(3, Ordering::SeqCst);
            let updated = rotate().unwrap();
            assert_eq!(updated["accounts"][0]["id"], id);
            assert_eq!(updated["accounts"][0]["storage"], "session");
            assert!(updated["accounts"][0].get("token").is_none());
            let mut expected = original;
            expected["token"] = json!("replacement-test-token");
            assert_eq!(f.service.store_credentials(&id).unwrap(), expected);
        }
    }

    #[test]
    fn figma_token_update_keeps_account_files_and_reads() {
        let identity = Arc::new(AtomicU64::new(0));
        let profile_identity = identity.clone();
        let access = Arc::new(AtomicBool::new(false));
        let file_access = access.clone();
        let f = Fixture::new(move |request| {
            assert!(request["account"].get("token").is_none());
            match text(&request, "method") {
                "profile" => ok(json!({
                    "userId":if profile_identity.load(Ordering::SeqCst) == 0 {"self"} else {"other"},
                    "name":"합성"
                })),
                "figma-token-check"
                    if request["fileKey"] == "Available" && file_access.load(Ordering::SeqCst) =>
                {
                    ok(json!({}))
                }
                "figma-token-check" => json!({"ok":false,"error":{"message":"금지","status":403}}),
                "notifications" => ok(json!({"items":[{
                    "id":"figma:Available:comment","product":"figma","read":false,
                    "timestamp":"1970-01-01T00:00:02Z","accountId":request["account"]["id"]
                }]})),
                _ => panic!("unexpected provider operation"),
            }
        });
        let connected = f.service.add_account(&json!({
            "provider":"figma","storage":"session","token":"old-test-token",
            "figmaFiles":["https://figma.com/design/Missing","https://figma.com/design/Available"]
        })).unwrap();
        let id = connected["accounts"][0]["id"].as_str().unwrap();
        f.service
            .mark_read(&json!({
                "accountId":id,"ids":["figma:Available:comment"],"read":true
            }))
            .unwrap();
        let rotate = || {
            f.service.dispatch(
                "account-token-update",
                json!({"accountId":id,"token":" new-test-token\n"}),
            )
        };
        let credentials = || f.service.store_credentials(id).unwrap();
        let original = credentials();
        assert!(rotate().unwrap_err().contains("file_comments:read"));
        access.store(true, Ordering::SeqCst);
        identity.store(1, Ordering::SeqCst);
        assert!(rotate().unwrap_err().contains("연결된 계정"));
        assert_eq!(credentials(), original);
        identity.store(0, Ordering::SeqCst);
        let result = rotate().unwrap();
        assert!(result["accounts"][0].get("token").is_none());
        assert_eq!(result["accounts"][0]["storage"], "session");
        assert_eq!(result["notifications"][0]["read"], true);
        let mut expected = original;
        expected["token"] = json!("new-test-token");
        assert_eq!(credentials(), expected);
        f.service.sync_account(id, 0);
        assert_eq!(f.service.snapshot()["notifications"][0]["read"], true);
    }

    #[test]
    fn figma_account_uses_fixed_api_origin_and_unique_file_keys() {
        let mut input = json!({
            "provider":"figma","token":" test-only ","baseUrl":"https://untrusted.test",
            "figmaFiles":"https://www.figma.com/design/ABC/sample?node-id=1-2, https://figma.com/file/ABC/sample\nhttps://figma.com/board/DEF/sample"
        });
        let account = validate_account(&input).unwrap();
        assert_eq!(account["baseUrl"], "https://api.figma.com");
        assert_eq!(account["figmaFiles"], json!(["ABC", "DEF"]));
        for bad_url in [
            "",
            "https://figma.com.example/design/ABC",
            "https://name@figma.com/design/ABC",
            "https://figma.com/design/A%2fB",
            "https://figma.com/assets/ABC",
        ] {
            input["figmaFiles"] = json!(bad_url);
            assert!(validate_account(&input).is_err());
        }
    }
    #[test]
    fn figma_file_updates_keep_credentials_and_existing_reads() {
        let f = Fixture::new(|request| match text(&request, "method") {
            "profile" => ok(json!({"userId":"self","name":"합성"})),
            "notifications" => {
                let files = request["account"]["figmaFiles"].as_array().unwrap();
                let items: Vec<_> = files.iter().map(|key| json!({
                    "id":format!("figma:{}:comment", key.as_str().unwrap()), "product":"figma",
                    "read":false, "timestamp":"1970-01-01T00:00:02Z",
                    "accountId": request["account"]["id"],
                })).collect();
                ok(json!({"items":items}))
            }
            _ => panic!("unexpected provider operation"),
        });
        let connected = f
            .service
            .add_account(&json!({
                "provider":"figma","storage":"session","token":"test-only",
                "figmaFiles":"https://figma.com/design/Old/old, https://figma.com/design/Keep/keep"
            }))
            .unwrap();
        let id = connected["accounts"][0]["id"].as_str().unwrap();
        f.service
            .mark_read(&json!({"accountId":id,"ids":["figma:Keep:comment"],"read":true}))
            .unwrap();
        f.advance(2000);
        let update = |links| {
            f.service.dispatch(
                "figma-files-update",
                json!({"accountId":id,"figmaFiles":links}),
            )
        };
        for invalid in [
            json!([]),
            json!(["https://example.test/design/Keep"]),
            json!([
                "https://figma.com/design/Keep",
                "https://figma.com/file/Keep"
            ]),
            json!([null]),
        ] {
            assert!(update(invalid).is_err());
        }
        assert_eq!(
            f.service.snapshot()["accounts"][0]["figmaFiles"],
            json!(["Old", "Keep"])
        );
        let updated = update(json!([
            "https://figma.com/design/Keep/keep",
            "https://www.figma.com/board/New/new?node-id=private"
        ]))
        .unwrap();
        assert_eq!(updated["accounts"][0]["id"], id);
        assert_eq!(updated["accounts"][0]["figmaFiles"], json!(["Keep", "New"]));
        assert_eq!(
            updated["accounts"][0]["figmaFileLinks"][1],
            "https://www.figma.com/board/New/new"
        );
        assert_eq!(
            updated["accounts"][0]["figmaFileAddedAt"],
            json!({"New":3000})
        );
        assert_eq!(updated["notifications"].as_array().unwrap().len(), 1);
        assert_eq!(updated["notifications"][0]["id"], "figma:Keep:comment");
        assert_eq!(updated["notifications"][0]["read"], true);
        assert_eq!(
            f.service.store_credentials(id).unwrap()["token"],
            "test-only"
        );
        f.service.refresh(0);
        let refreshed = f.service.snapshot();
        let items = refreshed["notifications"].as_array().unwrap();
        assert!(items.iter().any(|item| item["id"] == "figma:New:comment"));
        assert!(items
            .iter()
            .any(|item| item["id"] == "figma:Keep:comment" && item["read"] == true));
        assert!(!items.iter().any(|item| item["id"] == "figma:Old:comment"));
    }
    #[test]
    fn figma_file_issues_clear_after_access_recovers_or_file_is_removed() {
        let phase = Arc::new(AtomicU64::new(0));
        let provider_phase = phase.clone();
        let f = Fixture::new(move |request| match text(&request, "method") {
            "profile" => ok(json!({"userId":"self","name":"합성"})),
            "notifications" => {
                let phase = provider_phase.load(Ordering::SeqCst);
                let mut items = Vec::new();
                let mut issues = serde_json::Map::new();
                for file in request["account"]["figmaFiles"].as_array().unwrap() {
                    let key = file.as_str().unwrap();
                    if phase == 2 || (phase == 1 && key == "Restricted") {
                        issues.insert(key.into(), json!("forbidden"));
                    } else {
                        items.push(json!({
                            "id":format!("figma:{key}:reply"), "product":"figma", "read":false,
                            "timestamp":"1970-01-01T00:00:02Z", "accountId":request["account"]["id"],
                        }));
                    }
                }
                ok(json!({"items":items,"figmaFileIssues":issues}))
            }
            _ => panic!("unexpected provider operation"),
        });
        let connected = f.service.add_account(&json!({
            "provider":"figma","storage":"session","token":"test-only",
            "figmaFiles":["https://figma.com/design/Restricted","https://figma.com/design/Working"]
        })).unwrap();
        let id = connected["accounts"][0]["id"].as_str().unwrap();
        phase.store(1, Ordering::SeqCst);
        f.advance(1000);
        f.service.refresh(0);
        let partial = f.service.snapshot();
        assert_eq!(
            partial["accounts"][0]["figmaFileIssues"],
            json!({"Restricted":"forbidden"})
        );
        assert_eq!(partial["accounts"][0]["lastSyncAt"], 2000);
        assert!(partial["accounts"][0]["error"].is_null());
        assert_eq!(partial["notifications"].as_array().unwrap().len(), 2);
        phase.store(2, Ordering::SeqCst);
        f.advance(1000);
        f.service.refresh(0);
        let restricted = f.service.snapshot();
        assert_eq!(restricted["accounts"][0]["lastSyncAt"], 2000);
        assert!(text(&restricted["accounts"][0], "error").contains("토큰"));
        phase.store(0, Ordering::SeqCst);
        f.service.refresh(0);
        let recovered = f.service.snapshot();
        assert_eq!(recovered["accounts"][0]["figmaFileIssues"], json!({}));
        assert!(recovered["accounts"][0]["error"].is_null());
        assert!(arrivals(&f).is_empty());
        phase.store(1, Ordering::SeqCst);
        f.service.refresh(0);
        let updated = f
            .service
            .dispatch(
                "figma-files-update",
                json!({
                    "accountId": id, "figmaFiles":["https://figma.com/design/Working"]
                }),
            )
            .unwrap();
        assert_eq!(updated["accounts"][0]["figmaFileIssues"], json!({}));
        assert_eq!(updated["notifications"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn figma_all_comments_is_opt_in_and_hides_cached_comments_when_disabled() {
        let f = Fixture::new(|request| match text(&request, "method") {
            "profile" => ok(json!({"userId":"self","name":"합성"})),
            "notifications" => {
                let item = |id, event, timestamp| {
                    json!({
                        "id":id,"product":"figma","eventType":event,
                        "read":false,"timestamp":timestamp,"accountId":request["account"]["id"]
                    })
                };
                let mut items = vec![item("reply", "reply", "1970-01-01T00:00:01Z")];
                if request["options"]["figmaAllComments"] == true {
                    items.push(item("older-comment", "comment", "1970-01-01T00:00:01Z"));
                    items.push(item("new-comment", "comment", "1970-01-01T00:00:02Z"));
                }
                ok(json!({"items":items}))
            }
            _ => panic!("unexpected provider operation"),
        });
        let connected = f
            .service
            .add_account(&json!({
                "provider":"figma","storage":"session","token":"test-only",
                "figmaFiles":["https://figma.com/design/sample"]
            }))
            .unwrap();
        assert_eq!(connected["settings"]["figmaAllComments"], false);
        assert_eq!(array(&connected["notifications"]).len(), 1);

        f.service
            .dispatch("settings", json!({"figmaAllComments":true}))
            .unwrap();
        f.service.refresh(0);
        assert_eq!(array(&f.service.snapshot()["notifications"]).len(), 3);
        let new_items = arrivals(&f);
        assert_eq!(new_items.len(), 1);
        assert_eq!(new_items[0]["id"], "new-comment");

        let disabled = f
            .service
            .dispatch("settings", json!({"figmaAllComments":false}))
            .unwrap();
        assert_eq!(array(&disabled["notifications"]).len(), 1);
        assert_eq!(disabled["notifications"][0]["id"], "reply");
    }

    #[test]
    fn figma_reads_are_local_and_survive_another_refresh() {
        let reaction_id = "figma-reaction:sample:1:other:2000:%3Aheart%3A";
        let f = Fixture::new(move |request| match text(&request, "method") {
            "profile" => ok(json!({"userId":"self","name":"합성"})),
            "notifications" => ok(json!({"items":[{
                "id":reaction_id,"product":"figma","eventType":"reaction",
                "read":false,"timestamp":"1970-01-01T00:00:02Z",
                "accountId":request["account"]["id"]
            }]})),
            _ => panic!("unexpected provider operation"),
        });
        let connected = f
            .service
            .add_account(&json!({
                "provider":"figma","storage":"session","token":"test-only",
                "figmaFiles":"https://figma.com/design/sample/demo"
            }))
            .unwrap();
        let account_id = connected["accounts"][0]["id"].as_str().unwrap();
        assert_eq!(connected["accounts"][0]["figmaConnectedAt"], 1000);
        assert_eq!(connected["accounts"][0]["figmaFiles"], json!(["sample"]));
        assert_eq!(connected["notifications"][0]["read"], false);
        let mut change = json!({"accountId":account_id,"ids":[reaction_id],"read":true});
        let marked = f.service.mark_read(&change).unwrap();
        assert_eq!(marked["notifications"][0]["read"], true);
        assert_eq!(marked["accounts"][0]["pendingReadCount"], 0);
        assert!(marked["accounts"][0].get("figmaReadIds").is_none());
        f.service.refresh(0);
        assert_eq!(f.service.snapshot()["notifications"][0]["read"], true);
        change["read"] = json!(false);
        assert_eq!(
            f.service.mark_read(&change).unwrap()["notifications"][0]["read"],
            false
        );
        assert!(f.service.work_snapshot()["accounts"]
            .as_array()
            .unwrap()
            .is_empty());
    }
    fn error(message: &str, status: Option<u16>, retry: Option<u64>) -> Value {
        json!({"ok":false,"error":{"message":message,"status":status,"retryAfterMs":retry}})
    }
    fn item(request: &Value, id: &str, read: bool) -> Value {
        json!({"id":id,"accountId":request["account"]["id"],"product":"jira","url":"https://team.atlassian.net/browse/DEMO-1","read":read,"timestamp":"2026-01-01T00:00:00Z"})
    }
    fn comment_item(request: &Value, id: &str, comment: u64, read: bool) -> Value {
        let mut value = item(request, id, read);
        value["url"] = json!(format!(
            "https://team.atlassian.net/browse/DEMO-1?focusedCommentId={comment}"
        ));
        value["actorName"] = json!("표시 작성자");
        value["title"] = json!("댓글을 추가했습니다");
        value
    }
    fn arrivals(fixture: &Fixture) -> Vec<Value> {
        fixture
            .events
            .lock()
            .unwrap()
            .iter()
            .filter(|(event, _)| event == "new-notifications")
            .flat_map(|(_, value)| array(value))
            .collect()
    }
    #[derive(Default)]
    struct DetailTrace {
        nodes: Mutex<Vec<Value>>,
        older_gate: Mutex<Option<Arc<Gate>>>,
        feed_calls: AtomicU64,
        profile_calls: AtomicU64,
        body_calls: AtomicU64,
    }
    impl DetailTrace {
        fn comments(&self, count: u64) {
            *self.nodes.lock().unwrap() = (1..=count).map(|id| json!({"headNotification":{
                "notificationId":id.to_string(),"readState":"UNREAD","timestamp":"2026-01-01T00:00:00Z",
                "content":{"type":"comment","message":"댓글을 추가했습니다","actor":{"displayName":"표시 작성자"},"entity":{"url":format!("https://nuuainc.atlassian.net/browse/DEMO-1?focusedCommentId={id}")}}
            }})).collect();
        }
    }
    fn detail_fixture(
        body: impl Fn(u64) -> Result<Value, ProviderError> + Send + Sync + 'static,
    ) -> (Fixture, Arc<DetailTrace>, String) {
        let trace = Arc::new(DetailTrace::default());
        let captured = trace.clone();
        let providers = crate::providers::tests::provider(move |_, path, _, input, _, timeout| {
            if path.ends_with("/graphql") {
                let input = input.unwrap();
                let query = text(&input, "query");
                if query.contains("NuuasifyNotifications") {
                    captured.feed_calls.fetch_add(1, Ordering::SeqCst);
                    if input["variables"]["after"] == "older" {
                        let gate = captured.older_gate.lock().unwrap().clone();
                        if let Some(gate) = gate {
                            gate.enter();
                        }
                    }
                    return Ok(
                        json!({"data":{"notifications":{"notificationFeed":{"nodes":*captured.nodes.lock().unwrap(),"pageInfo":{"hasNextPage":false}}}}}),
                    );
                }
                if query.contains("NuuasifyMe") {
                    captured.profile_calls.fetch_add(1, Ordering::SeqCst);
                    return Ok(
                        json!({"data":{"me":{"user":{"accountId":"self","name":"합성 사용자"}},"tenantContexts":[{"cloudId":"cloud","hostName":"nuuainc.atlassian.net"}]}}),
                    );
                }
                if query.contains("NuuasifyRead") {
                    for node in captured.nodes.lock().unwrap().iter_mut() {
                        if array(&input["variables"]["ids"])
                            .contains(&node["headNotification"]["notificationId"])
                        {
                            node["headNotification"]["readState"] = json!("READ");
                        }
                    }
                    return Ok(json!({"data":{}}));
                }
                panic!("unexpected synthetic query {query}");
            }
            assert_eq!(timeout, 3000);
            captured.body_calls.fetch_add(1, Ordering::SeqCst);
            body(path.rsplit('/').next().unwrap().parse().unwrap())
        });
        let f = Fixture::with_provider(|request| default_response(&request), Some(providers));
        let id = f.account("atlassian");
        f.store
            .lock()
            .unwrap()
            .update_profile(&id, &json!({"siteHostname":"nuuainc.atlassian.net"}))
            .unwrap();
        (f, trace, id)
    }
    fn plain_comment(id: u64) -> Result<Value, ProviderError> {
        Ok(json!({"id":id.to_string(),"body":"정상 합성 댓글"}))
    }
    fn default_response(request: &Value) -> Value {
        match text(request, "method") {
            "profile" => ok(json!({"name":"합성 사용자","userId":"self"})),
            "notifications" => ok(json!({"items":[item(request,"one",false)]})),
            "unreadNotifications" => ok(json!({"items":[]})),
            "enrichNotificationComments" => ok(request["items"].clone()),
            "markRead" => ok(Value::Null),
            "work" => ok(json!({"issues":[],"mergeRequests":[]})),
            "context" => ok(
                json!({"issue":{"key":request["key"],"url":format!("https://team.atlassian.net/browse/{}",text(request,"key")),"mergeRequestLinks":[]},"description":{"text":"합성 설명","truncated":false},"comments":{"items":[],"total":0,"truncated":false,"unavailable":false},"changes":{"items":[],"unavailable":false,"truncated":false}}),
            ),
            method => panic!("Unexpected synthetic request {method}"),
        }
    }
    #[derive(Default)]
    struct Gate {
        state: Mutex<(usize, bool)>,
        changed: Condvar,
    }
    impl Gate {
        fn enter(&self) {
            let mut state = self.state.lock().unwrap();
            state.0 += 1;
            self.changed.notify_all();
            while !state.1 {
                state = self.changed.wait(state).unwrap();
            }
        }
        fn wait(&self, count: usize) {
            let state = self.state.lock().unwrap();
            let (state, timeout) = self
                .changed
                .wait_timeout_while(state, Duration::from_secs(5), |s| s.0 < count)
                .unwrap();
            assert!(
                !timeout.timed_out(),
                "Expected {count} requests, saw {}",
                state.0
            );
        }
        fn release(&self) {
            self.state.lock().unwrap().1 = true;
            self.changed.notify_all();
        }
    }

    #[test]
    fn stopped_services_reject_every_persisted_mutator_and_cannot_restart() {
        let fixture = Fixture::new(|request| default_response(&request));
        fixture.service.stop();
        let mut replacement = AccountStore::new(fixture.path.clone()).unwrap();
        replacement
            .update_settings(&json!({"hideOwnActivity":false}))
            .unwrap();
        let before = std::fs::read(fixture.path.join("accounts.json")).unwrap();
        assert!(fixture
            .service
            .store_add(
                &json!({"provider":"gitlab","token":"synthetic-only","storage":"session"}),
                &json!({"userId":"fixture"})
            )
            .is_err());
        assert!(fixture
            .service
            .store_remove("removed-by-new-runtime")
            .is_err());
        assert!(fixture
            .service
            .store_update_profile("fixture", &json!({"name":"Late profile"}))
            .is_err());
        assert!(fixture
            .service
            .store_update_settings(&json!({"hideOwnActivity":true}))
            .is_err());
        fixture.service.start();
        assert!(!fixture.service.running.load(Ordering::SeqCst));
        assert!(fixture.service.stopped.load(Ordering::SeqCst));
        assert_eq!(
            std::fs::read(fixture.path.join("accounts.json")).unwrap(),
            before
        );
    }

    #[test]
    fn context_request_normalization_and_validation_keep_public_errors() {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let seen = requests.clone();
        let fixture = Fixture::new(move |request| {
            if request["method"] == "context" {
                seen.lock().unwrap().push(request.clone());
            }
            default_response(&request)
        });
        let account_id = fixture.account("atlassian");
        let valid = json!({"key":"demo-1","site":"TEAM.ATLASSIAN.NET","accountId":account_id,"refresh":null,"unknown":"ignored"});
        fixture.service.ticket_context(&valid).unwrap();
        assert_eq!(requests.lock().unwrap()[0]["key"], "DEMO-1");
        for (input, message) in [
            (json!(null), "잘못된 티켓 요청이에요."),
            (
                json!({"key":"DEMO-1/../"}),
                "올바른 티켓 키를 지정해 주세요.",
            ),
            (json!({"key":1}), "올바른 티켓 키를 지정해 주세요."),
            (
                json!({"key":"DEMO-1","site":"https://team.atlassian.net"}),
                "site에는 Jira 호스트 이름을 지정해 주세요.",
            ),
            (
                json!({"key":"DEMO-1","site":""}),
                "site에는 Jira 호스트 이름을 지정해 주세요.",
            ),
            (
                json!({"key":"DEMO-1","accountId":3}),
                "account는 context --full에서 지정해 주세요.",
            ),
            (
                json!({"key":"DEMO-1","refresh":"true"}),
                "refresh는 boolean이어야 해요.",
            ),
        ] {
            assert_eq!(fixture.service.ticket_context(&input).unwrap_err(), message);
        }
        fixture
            .service
            .ticket_context(&json!({"key":"demo-1","site":null,"accountId":null}))
            .unwrap();
        assert_eq!(requests.lock().unwrap().len(), 1);
        assert_eq!(valid["key"], "demo-1");
        assert_eq!(valid["site"], "TEAM.ATLASSIAN.NET");
    }
    #[test]
    fn work_snapshot_retains_provider_metadata_and_last_good_rows_on_error() {
        let fail = Arc::new(AtomicBool::new(false));
        let failing = fail.clone();
        let fixture = Fixture::new(move |request| {
            if request["method"] == "work" {
                if failing.load(Ordering::SeqCst) {
                    return error("합성 조회 실패", Some(503), None);
                }
                return ok(
                    json!({"issues":[{"key":"DEMO-1","customIssue":{"kept":true}}],"mergeRequests":[],"truncated":true,"detailLimited":true,"futureMetadata":{"kept":true}}),
                );
            }
            default_response(&request)
        });
        fixture.account("atlassian");
        let first = fixture.service.refresh_work(0).unwrap();
        assert_eq!(first["accounts"][0]["lastSyncAt"], 1000);
        assert_eq!(first["accounts"][0]["futureMetadata"], json!({"kept":true}));
        fail.store(true, Ordering::SeqCst);
        fixture.advance(2000);
        let failed = fixture.service.refresh_work(0).unwrap();
        for field in [
            "issues",
            "mergeRequests",
            "truncated",
            "detailLimited",
            "futureMetadata",
            "lastSyncAt",
        ] {
            assert_eq!(failed["accounts"][0][field], first["accounts"][0][field]);
        }
        assert_eq!(failed["accounts"][0]["error"], "합성 조회 실패");
        assert_eq!(failed["accounts"][0]["nextRetryAt"], 63000);
    }
    #[test]
    fn malformed_normalized_collections_keep_last_good_cache_and_report_contract_errors() {
        let malformed = Arc::new(AtomicBool::new(false));
        let invalid = malformed.clone();
        let fixture = Fixture::new(move |request| {
            if invalid.load(Ordering::SeqCst) {
                match text(&request, "method") {
                    "notifications" => return ok(json!({"items":null})),
                    "work" => return ok(json!({"issues":"not-a-list","mergeRequests":[]})),
                    _ => {}
                }
            }
            default_response(&request)
        });
        fixture.account("atlassian");
        fixture.service.refresh(0);
        let before = fixture.service.snapshot();
        fixture.service.refresh_work(0).unwrap();
        malformed.store(true, Ordering::SeqCst);
        fixture.advance(2000);
        fixture.service.refresh(0);
        let after = fixture.service.snapshot();
        assert_eq!(after["notifications"], before["notifications"]);
        assert_eq!(after["accounts"][0]["lastSyncAt"], 1000);
        assert_eq!(
            after["accounts"][0]["error"],
            "알림 응답 형식이 예상과 달라요."
        );
        let work = fixture.service.refresh_work(0).unwrap();
        assert_eq!(work["accounts"][0]["lastSyncAt"], 1000);
        assert_eq!(
            work["accounts"][0]["error"],
            "업무 응답 형식이 예상과 달라요."
        );
    }
    #[test]
    fn retry_backoff_preserves_delay_server_limit_and_reset_contract() {
        for status in [None, Some(403), Some(429), Some(503)] {
            for retry_after_ms in [None, Some(1_000), Some(90_000), Some(900_000)] {
                let cause = ProviderError {
                    message: "synthetic failure".into(),
                    status,
                    retry_after_ms,
                };
                let mut request = RequestState {
                    last_attempt_at: Some(77),
                    ..Default::default()
                };
                for (index, delay) in [60_000, 120_000, 240_000, 300_000, 300_000, 300_000]
                    .into_iter()
                    .enumerate()
                {
                    let now = 1_000 + index as u64 * 1_000_000;
                    request.fail(now, &cause);
                    assert_eq!(request.failures, index as u32 + 1);
                    assert_eq!(
                        request.next_retry_at,
                        now + delay.max(retry_after_ms.unwrap_or(0))
                    );
                    assert_eq!(request.rate_limited, status == Some(429));
                    assert_eq!(request.retry_after_until, now + retry_after_ms.unwrap_or(0));
                    assert_eq!(request.last_attempt_at, Some(77));
                }
                request.reset();
                assert_eq!(request.failures, 0);
                assert_eq!(request.next_retry_at, 0);
                assert_eq!(request.retry_after_until, 0);
                assert!(!request.rate_limited);
                assert_eq!(request.last_attempt_at, Some(77));
                request.fail(10_000_000, &cause);
                assert_eq!(request.failures, 1);
                assert_eq!(
                    request.next_retry_at,
                    10_000_000 + 60_000.max(retry_after_ms.unwrap_or(0))
                );
            }
        }
        let mut request = RequestState {
            failures: u32::MAX,
            ..Default::default()
        };
        request.fail(
            u64::MAX - 1,
            &ProviderError {
                message: "synthetic limit".into(),
                status: Some(429),
                retry_after_ms: Some(900_000),
            },
        );
        assert_eq!(request.failures, u32::MAX);
        assert_eq!(request.next_retry_at, u64::MAX);
        assert_eq!(request.retry_after_until, u64::MAX);
        request.fail(
            1_234,
            &ProviderError {
                message: "synthetic maximum server deadline".into(),
                status: Some(429),
                retry_after_ms: Some(u64::MAX),
            },
        );
        assert_eq!(request.next_retry_at, u64::MAX);
        assert_eq!(request.retry_after_until, u64::MAX);
    }

    #[test]
    fn account_validation_preserves_origin_and_session_contract() {
        let result=validate_account(&json!({"provider":"gitlab","baseUrl":"https://GIT.example.com:443/","token":" token ","storage":"session"})).unwrap();
        assert_eq!(result["baseUrl"], "https://git.example.com");
        assert_eq!(result["token"], "token");
        assert_eq!(result["storage"], "session");
        for url in [
            "http://git.example.com",
            "https://u:p@git.example.com",
            "https://git.example.com/a",
            "https://git.example.com/?token=x",
            "https://git.example.com/#x",
        ] {
            assert!(
                validate_account(&json!({"provider":"gitlab","baseUrl":url,"token":"token"}))
                    .is_err()
            );
        }
        assert!(validate_account(
            &json!({"provider":"atlassian","token":"token","username":"sample"})
        )
        .is_err());
        assert_eq!(validate_account(&json!({"provider":"atlassian","baseUrl":"https://ignored.invalid/path","token":"token","username":" sample@example.com "})).unwrap()["baseUrl"],"https://home.atlassian.com");
    }
    #[test]
    fn refresh_on_open_rechecks_fresh_notifications_but_preserves_server_backoff() {
        let notification_calls = Arc::new(AtomicU64::new(0));
        let work_calls = Arc::new(AtomicU64::new(0));
        let limited = Arc::new(AtomicBool::new(false));
        let notifications = notification_calls.clone();
        let work = work_calls.clone();
        let rate_limit = limited.clone();
        let f = Fixture::new(move |request| {
            if request["method"] == "notifications" {
                notifications.fetch_add(1, Ordering::SeqCst);
                if rate_limit.load(Ordering::SeqCst) {
                    return error("synthetic server limit", Some(429), Some(90_000));
                }
            }
            if request["method"] == "work" {
                work.fetch_add(1, Ordering::SeqCst);
            }
            default_response(&request)
        });
        f.account("gitlab");
        for expected in 1..=2 {
            f.service.dispatch("refresh-on-open", Value::Null).unwrap();
            assert_eq!(notification_calls.load(Ordering::SeqCst), expected,
                "opening again at the same clock must not reuse the ten-second feed freshness window");
            assert_eq!(
                work_calls.load(Ordering::SeqCst),
                expected,
                "each completed open also rechecks work without a freshness window"
            );
        }
        limited.store(true, Ordering::SeqCst);
        f.service.dispatch("refresh-on-open", Value::Null).unwrap();
        assert_eq!(notification_calls.load(Ordering::SeqCst), 3);
        assert_eq!(f.service.snapshot()["accounts"][0]["nextRetryAt"], 91_000);
        f.service.dispatch("refresh-on-open", Value::Null).unwrap();
        f.advance(89_999);
        f.service.dispatch("refresh-on-open", Value::Null).unwrap();
        assert_eq!(
            notification_calls.load(Ordering::SeqCst),
            3,
            "zero freshness must not bypass Retry-After or account backoff"
        );
        limited.store(false, Ordering::SeqCst);
        f.advance(1);
        f.service.dispatch("refresh-on-open", Value::Null).unwrap();
        assert_eq!(notification_calls.load(Ordering::SeqCst), 4);
        assert_eq!(f.service.snapshot()["accounts"][0]["error"], Value::Null);
    }
    #[test]
    fn refresh_coalesces_without_blocking_state_or_resurrecting_removed_accounts() {
        let gate = Arc::new(Gate::default());
        let incoming = gate.clone();
        let count = Arc::new(AtomicU64::new(0));
        let calls = count.clone();
        let f = Fixture::new(move |request| {
            if request["method"] == "notifications" {
                calls.fetch_add(1, Ordering::SeqCst);
                incoming.enter();
            }
            default_response(&request)
        });
        let id = f.account("gitlab");
        let first = f.service.clone();
        let a = thread::spawn(move || first.refresh(0));
        gate.wait(1);
        let second = f.service.clone();
        let b = thread::spawn(move || second.refresh(0));
        let service = f.service.clone();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || tx.send(service.snapshot()).unwrap());
        let state = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("state must remain responsive during network IO");
        assert_eq!(state["accounts"][0]["syncing"], true);
        assert!(!state.to_string().contains("synthetic-private-token"));
        f.service.remove_account(&id).unwrap();
        gate.release();
        a.join().unwrap();
        b.join().unwrap();
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert_eq!(f.service.snapshot()["notifications"], json!([]));
        assert_eq!(f.service.snapshot()["accounts"], json!([]));
    }
    #[test]
    fn graphql_read_retry_after_header_prevents_fast_retry_and_preserves_deadline() {
        let writes = Arc::new(AtomicU64::new(0));
        let requests = writes.clone();
        let providers = crate::providers::tests::response_provider(move |_, _, _, body, _, _| {
            let body = body.unwrap();
            let query = text(&body, "query");
            let response = if query.contains("NuuasifyRead") {
                requests.fetch_add(1, Ordering::SeqCst);
                return Ok(crate::providers::tests::http_response("200 OK", "Retry-After: 90\r\n", &json!({
                    "errors":[{"message":"private-server-token","extensions":{"statusCode":500,"code":"INTERNAL_SERVER_ERROR"}}]
                }).to_string()));
            } else if query.contains("NuuasifyMe") {
                json!({"data":{"me":{"user":{"accountId":"self","name":"합성 사용자"}},"tenantContexts":[{"cloudId":"cloud","hostName":"nuuainc.atlassian.net"}]}})
            } else {
                assert!(query.contains("NuuasifyNotifications"));
                json!({"data":{"notifications":{"notificationFeed":{"nodes":[{"headNotification":{
                    "notificationId":"one","readState":"UNREAD","content":{"type":"updated","message":"합성 변경","entity":{"url":"https://nuuainc.atlassian.net/browse/DEMO-1"}}
                }}],"pageInfo":{"hasNextPage":false}}}}})
            };
            Ok(crate::providers::tests::http_response(
                "200 OK",
                "",
                &response.to_string(),
            ))
        });
        let f = Fixture::with_provider(|request| default_response(&request), Some(providers));
        let id = f.account("atlassian");
        f.service.refresh(0);
        let accepted = f
            .service
            .mark_read(&json!({"accountId":id,"ids":["one"],"read":true}))
            .unwrap();
        assert_eq!(writes.load(Ordering::SeqCst), 1);
        assert_eq!(f.service.snapshot()["accounts"][0]["nextRetryAt"], 91_000);
        assert_eq!(f.service.snapshot()["notifications"][0]["read"], true);
        assert!(f.service.retry_account(&id).is_err());
        assert!(!accepted.to_string().contains("private-server-token"));
        f.clock.store(90_999, Ordering::SeqCst);
        assert!(f
            .service
            .mark_read(&json!({"accountId":id,"ids":["one"],"read":true}))
            .is_ok());
        assert_eq!(writes.load(Ordering::SeqCst), 1);
    }

    include!("native_service/read_outbox_tests.rs");

    #[test]
    fn unread_check_activity_reports_active_work_without_backlog_inference() {
        let f = Fixture::new(|request| default_response(&request));
        let id = f.account("atlassian");
        let pending = comment_item(&json!({"account":{"id":id}}), "pending", 1, false);
        {
            let mut state = f.service.state.lock().unwrap();
            state.notifications.insert(
                id.clone(),
                NotificationEntry {
                    feed: NotificationFeed {
                        items: vec![pending],
                        ..Default::default()
                    },
                    ..Default::default()
                },
            );
            state.scheduled_comments.insert(id.clone());
            state
                .notification_requests
                .entry(id.clone())
                .or_default()
                .fail(
                    1000,
                    &ProviderError {
                        message: "wait".into(),
                        status: Some(429),
                        retry_after_ms: Some(90_000),
                    },
                );
        }
        let account = &f.service.snapshot()["accounts"][0];
        assert_eq!(
            account["loadingUnread"], true,
            "legacy backlog meaning remains"
        );
        assert_eq!(
            account["checkingUnread"], false,
            "pending work is not an executing owner"
        );
        {
            let mut state = f.service.state.lock().unwrap();
            state.notifications.get_mut(&id).unwrap().feed.items[0]["commentTextUnavailable"] =
                json!(true);
        }
        assert_eq!(f.service.snapshot()["accounts"][0]["checkingUnread"], false);
        {
            let mut state = f.service.state.lock().unwrap();
            state
                .notification_flights
                .insert(id.clone(), Arc::new(Flight::default()));
        }
        assert_eq!(f.service.snapshot()["accounts"][0]["checkingUnread"], true);
        f.service.set_online(false, false);
        assert_eq!(f.service.snapshot()["accounts"][0]["checkingUnread"], false);
        f.service.set_online(true, false);
        {
            let mut state = f.service.state.lock().unwrap();
            state.notification_flights.remove(&id);
            state.notifications.get_mut(&id).unwrap().unread.loading = true;
        }
        assert_eq!(f.service.snapshot()["accounts"][0]["checkingUnread"], true);
        f.service.stop();
        assert_eq!(f.service.snapshot()["accounts"][0]["checkingUnread"], false);
    }

    #[test]
    fn unread_check_activity_publishes_scope_exit_and_preserves_other_owners() {
        for fail in [false, true] {
            let gate = Arc::new(Gate::default());
            let incoming = gate.clone();
            let f = Fixture::new(move |request| {
                if request["method"] == "enrichNotificationComments" {
                    incoming.enter();
                    return if fail {
                        error("synthetic failure", Some(503), None)
                    } else {
                        ok(request["items"].clone())
                    };
                }
                default_response(&request)
            });
            let _release = BacklogGateRelease(gate.clone());
            let id = f.account("atlassian");
            f.service.state.lock().unwrap().notifications.insert(
                id.clone(),
                NotificationEntry {
                    feed: NotificationFeed {
                        items: vec![comment_item(
                            &json!({"account":{"id":id}}),
                            "pending",
                            1,
                            false,
                        )],
                        ..Default::default()
                    },
                    ..Default::default()
                },
            );
            let service = f.service.clone();
            let account_id = id.clone();
            let generation = f.service.generation(&id);
            let task = thread::spawn(move || {
                service.hydrate_comment_details(&account_id, generation, false)
            });
            gate.wait(1);
            assert_eq!(f.service.snapshot()["accounts"][0]["checkingUnread"], true);
            // This second pass coalesces at the provider lease. Its completion
            // must not clear the first pass that is still waiting for a body.
            f.service.hydrate_comment_details(&id, generation, false);
            assert_eq!(f.service.snapshot()["accounts"][0]["checkingUnread"], true);
            gate.release();
            task.join().unwrap();
            assert_eq!(f.service.snapshot()["accounts"][0]["checkingUnread"], false);
            let events = f.events.lock().unwrap();
            let changed = events
                .iter()
                .filter(|(name, _)| name == "changed")
                .map(|(_, value)| value)
                .collect::<Vec<_>>();
            assert!(changed
                .iter()
                .any(|value| value["accounts"][0]["checkingUnread"] == true));
            assert_eq!(
                changed.last().unwrap()["accounts"][0]["checkingUnread"],
                false,
                "no-op/error scope exit must publish"
            );
        }
    }

    #[test]
    fn unread_check_activity_ignores_stale_generations_and_clears_cancelled_scopes() {
        let gate = Arc::new(Gate::default());
        let incoming = gate.clone();
        let f = Fixture::new(move |request| {
            if request["method"] == "enrichNotificationComments" {
                incoming.enter();
            }
            default_response(&request)
        });
        let _release = BacklogGateRelease(gate.clone());
        let id = f.account("atlassian");
        f.service.state.lock().unwrap().notifications.insert(
            id.clone(),
            NotificationEntry {
                feed: NotificationFeed {
                    items: vec![comment_item(
                        &json!({"account":{"id":id}}),
                        "pending",
                        1,
                        false,
                    )],
                    ..Default::default()
                },
                ..Default::default()
            },
        );
        let generation = f.service.generation(&id);
        let service = f.service.clone();
        let account_id = id.clone();
        let task =
            thread::spawn(move || service.hydrate_comment_details(&account_id, generation, false));
        gate.wait(1);
        assert_eq!(f.service.snapshot()["accounts"][0]["checkingUnread"], true);
        *f.service
            .state
            .lock()
            .unwrap()
            .generations
            .entry(id.clone())
            .or_default() += 1;
        assert_eq!(
            f.service.snapshot()["accounts"][0]["checkingUnread"],
            false,
            "old worker is no longer current"
        );
        let current_generation = f.service.generation(&id);
        let current = f
            .service
            .begin_comment_check(&id, current_generation)
            .unwrap();
        gate.release();
        task.join().unwrap();
        assert_eq!(
            f.service.snapshot()["accounts"][0]["checkingUnread"],
            true,
            "old generation's cleanup must preserve the current owner"
        );
        drop(current);
        assert_eq!(f.service.snapshot()["accounts"][0]["checkingUnread"], false);
        assert!(f.service.begin_comment_check(&id, generation).is_none());
        let cancelled = f
            .service
            .begin_comment_check(&id, current_generation)
            .unwrap();
        f.service.set_online(false, false);
        assert_eq!(f.service.snapshot()["accounts"][0]["checkingUnread"], false);
        drop(cancelled);
        assert!(f.service.state.lock().unwrap().comment_checks.is_empty());
        assert!(f
            .service
            .begin_comment_check(&id, current_generation)
            .is_none());
        f.service.set_online(true, false);
        let removed = f
            .service
            .begin_comment_check(&id, current_generation)
            .unwrap();
        f.service.remove_account(&id).unwrap();
        drop(removed);
        assert!(f.service.state.lock().unwrap().comment_checks.is_empty());
        assert_eq!(f.service.snapshot()["accounts"], json!([]));
        assert!(f
            .service
            .begin_comment_check(&id, current_generation)
            .is_none());
        let stopped_id = f.account("atlassian");
        let stopped = f
            .service
            .begin_comment_check(&stopped_id, f.service.generation(&stopped_id))
            .unwrap();
        f.service.stop();
        assert_eq!(f.service.snapshot()["accounts"][0]["checkingUnread"], false);
        drop(stopped);
        assert!(f.service.state.lock().unwrap().comment_checks.is_empty());
    }

    #[test]
    fn settled_comment_hydration_does_not_publish_unread_activity() {
        let f = Fixture::new(|request| default_response(&request));
        let id = f.account("atlassian");
        let mut settled = comment_item(&json!({"account":{"id":id}}), "settled", 1, false);
        settled["commentText"] = json!("known synthetic body");
        f.service.state.lock().unwrap().notifications.insert(
            id.clone(),
            NotificationEntry {
                feed: NotificationFeed {
                    items: vec![settled],
                    ..Default::default()
                },
                ..Default::default()
            },
        );
        f.service
            .hydrate_comment_details(&id, f.service.generation(&id), false);
        assert!(
            f.events.lock().unwrap().is_empty(),
            "a settled cache pass adds no lifecycle snapshots"
        );
        assert_eq!(f.service.snapshot()["accounts"][0]["checkingUnread"], false);
    }

    #[test]
    fn account_retry_joins_an_active_feed_flight_without_another_request() {
        let gate = Arc::new(Gate::default());
        let incoming = gate.clone();
        let calls = Arc::new(AtomicU64::new(0));
        let requested = calls.clone();
        let f = Fixture::new(move |request| {
            if request["method"] == "notifications" {
                requested.fetch_add(1, Ordering::SeqCst);
                incoming.enter();
            }
            default_response(&request)
        });
        let _release = BacklogGateRelease(gate.clone());
        let id = f.account("gitlab");
        let first = f.service.clone();
        let refresh = thread::spawn(move || first.refresh(0));
        gate.wait(1);
        let flight = f.service.state.lock().unwrap().notification_flights[&id].clone();
        let second = f.service.clone();
        let retry = thread::spawn(move || second.retry_account(&id));
        // Map, refresh owner and this test hold three references; the fourth
        // proves retry joined the blocked flight before it is released.
        wait_for_comment_backlog(|| Arc::strong_count(&flight) == 4);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        gate.release();
        refresh.join().unwrap();
        let snapshot = retry.join().unwrap().unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(snapshot["accounts"][0]["syncing"], false);
        assert!(!snapshot.to_string().contains("synthetic-private-token"));
    }

    #[test]
    fn account_retry_during_comment_backlog_reuses_the_active_detail_owner() {
        let gate = Arc::new(Gate::default());
        let incoming = gate.clone();
        let (f, trace, id) = detail_fixture(move |comment| {
            if comment == 17 {
                incoming.enter();
            }
            plain_comment(comment)
        });
        let _release = BacklogGateRelease(gate.clone());
        trace.comments(40);
        f.service.running.store(true, Ordering::SeqCst);
        f.service.schedule_poll();
        gate.wait(1);
        assert_eq!(f.service.snapshot()["accounts"][0]["loadingUnread"], true);
        let snapshot = f.service.retry_account(&id).unwrap();
        assert_eq!(snapshot["accounts"][0]["unreadComplete"], false);
        assert_eq!(trace.feed_calls.load(Ordering::SeqCst), 2);
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 17);
        assert_eq!(gate.state.lock().unwrap().0, 1);
        assert_eq!(f.service.state.lock().unwrap().scheduled_comments.len(), 1);
        gate.release();
        wait_for_comment_backlog(|| {
            f.service.snapshot()["accounts"][0]["unreadComplete"] == true
                && f.service
                    .state
                    .lock()
                    .unwrap()
                    .scheduled_comments
                    .is_empty()
        });
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 40);
        assert_eq!(trace.feed_calls.load(Ordering::SeqCst), 2);
        assert!(arrivals(&f).is_empty());
    }

    #[test]
    fn account_retry_respects_explicit_feed_server_deadlines() {
        for status in [429, 503, 403] {
            let calls = Arc::new(AtomicU64::new(0));
            let requested = calls.clone();
            let f = Fixture::new(move |request| {
                if request["method"] == "notifications"
                    && requested.fetch_add(1, Ordering::SeqCst) == 0
                {
                    return error("private server response", Some(status), Some(90_000));
                }
                default_response(&request)
            });
            let id = f.account("gitlab");
            f.service.refresh(0);
            for at in [1000, 90_999] {
                f.clock.store(at, Ordering::SeqCst);
                assert!(f
                    .service
                    .retry_account(&id)
                    .unwrap_err()
                    .contains("재시도 대기"));
                assert_eq!(calls.load(Ordering::SeqCst), 1, "status {status}");
            }
            f.clock.store(91_000, Ordering::SeqCst);
            f.service.retry_account(&id).unwrap();
            assert_eq!(calls.load(Ordering::SeqCst), 2, "status {status}");
            assert!(f.service.snapshot()["accounts"][0]["nextRetryAt"].is_null());
        }
    }

    #[test]
    fn notification_backoff_retry_after_and_offline_are_account_scoped() {
        let limited = Arc::new(AtomicBool::new(true));
        let failing = limited.clone();
        let calls = Arc::new(AtomicU64::new(0));
        let requested = calls.clone();
        let f = Fixture::new(move |request| {
            if request["method"] == "notifications" {
                requested.fetch_add(1, Ordering::SeqCst);
                if failing.load(Ordering::SeqCst) {
                    return error("limited", Some(429), Some(90_000));
                }
            }
            default_response(&request)
        });
        let id = f.account("gitlab");
        f.service.refresh(0);
        assert_eq!(
            f.service.snapshot()["accounts"][0]["nextRetryAt"],
            json!(91_000)
        );
        assert!(f
            .service
            .retry_account(&id)
            .unwrap_err()
            .contains("재시도 대기"));
        f.service.refresh(0);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        f.advance(90_000);
        limited.store(false, Ordering::SeqCst);
        f.service.retry_account(&id).unwrap();
        assert!(f.service.snapshot()["accounts"][0]["nextRetryAt"].is_null());
        f.service.dispatch("online", json!(false)).unwrap();
        assert!(f
            .service
            .retry_account(&id)
            .unwrap_err()
            .contains("오프라인"));
        f.service.refresh(0);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }
    #[test]
    fn retry_button_bypasses_only_ordinary_backoff() {
        let failing = Arc::new(AtomicBool::new(true));
        let mode = failing.clone();
        let f = Fixture::new(move |request| {
            if request["method"] == "notifications" && mode.load(Ordering::SeqCst) {
                return error("temporarily offline", Some(403), None);
            }
            default_response(&request)
        });
        let id = f.account("gitlab");
        f.service.refresh(0);
        assert_eq!(f.service.snapshot()["accounts"][0]["nextRetryAt"], 61_000);
        failing.store(false, Ordering::SeqCst);
        f.service.retry_account(&id).unwrap();
        assert_eq!(f.service.snapshot()["accounts"][0]["error"], Value::Null);
    }
    #[test]
    fn read_failures_with_explicit_server_wait_preserve_local_intent_and_request_deadlines() {
        for status in [Some(503), Some(403), None] {
            let writes = Arc::new(AtomicU64::new(0));
            let write_count = writes.clone();
            let feeds = Arc::new(AtomicU64::new(0));
            let feed_count = feeds.clone();
            let f = Fixture::new(move |request| match text(&request, "method") {
                "markRead" if write_count.fetch_add(1, Ordering::SeqCst) == 0 => {
                    error("server maintenance", status, Some(90_000))
                }
                "markRead" => ok(Value::Null),
                "notifications" => {
                    feed_count.fetch_add(1, Ordering::SeqCst);
                    default_response(&request)
                }
                _ => default_response(&request),
            });
            let id = f.account("gitlab");
            f.service.refresh(0);
            let input = json!({"accountId":id,"ids":["one"],"read":true});
            assert!(f.service.mark_read(&input).is_ok(), "{status:?}");
            assert_eq!(f.service.snapshot()["notifications"][0]["read"], true);
            assert_eq!(feeds.load(Ordering::SeqCst), 1, "{status:?}");
            assert_eq!(f.service.snapshot()["accounts"][0]["nextRetryAt"], 91_000);
            assert!(f.service.mark_read(&input).is_ok());
            assert_eq!(writes.load(Ordering::SeqCst), 1);
            f.advance(89_999);
            f.service.refresh(0);
            assert!(f.service.mark_read(&input).is_ok());
            assert_eq!(feeds.load(Ordering::SeqCst), 1);
            assert_eq!(writes.load(Ordering::SeqCst), 1);
            f.advance(1);
            assert!(f.service.mark_read(&input).is_ok());
            assert_eq!(writes.load(Ordering::SeqCst), 2);
            assert_eq!(f.service.snapshot()["notifications"][0]["read"], true);
        }
    }
    #[test]
    fn read_mutations_respect_feed_server_wait_but_allow_ordinary_backoff() {
        for explicit_delay in [None, Some(90_000)] {
            let feeds = Arc::new(AtomicU64::new(0));
            let feed_count = feeds.clone();
            let writes = Arc::new(AtomicU64::new(0));
            let write_count = writes.clone();
            let f = Fixture::new(move |request| match text(&request, "method") {
                "notifications" if feed_count.fetch_add(1, Ordering::SeqCst) > 0 => {
                    error("temporary feed error", Some(503), explicit_delay)
                }
                "markRead" => {
                    write_count.fetch_add(1, Ordering::SeqCst);
                    ok(Value::Null)
                }
                _ => default_response(&request),
            });
            let id = f.account("gitlab");
            f.service.refresh(0);
            f.service.refresh(0);
            let input = json!({"accountId":id,"ids":["one"],"read":true});
            assert!(f.service.mark_read(&input).is_ok());
            assert_eq!(
                writes.load(Ordering::SeqCst),
                u64::from(explicit_delay.is_none())
            );
            if explicit_delay.is_some() {
                f.advance(90_000);
                assert!(f.service.mark_read(&input).is_ok());
                assert_eq!(writes.load(Ordering::SeqCst), 1);
            }
        }
    }
    #[test]
    fn feed_reconciliation_preserves_duplicate_precedence_and_item_order() {
        let incoming = json!([
            {"id":"same","version":"incoming-first"},
            {"id":"same","version":"incoming-second"},
            {"id":"fresh","version":"incoming"}
        ]);
        let previous = json!([
            {"id":"same","version":"old-first"},
            {"id":"same","version":"old-last"},
            {"id":"retained","version":"old-first"},
            {"id":"retained","version":"old-last"}
        ]);
        let response = incoming.clone();
        let f = Fixture::new(move |request| {
            if request["method"] == "notifications" {
                return ok(json!({"items":response}));
            }
            default_response(&request)
        });
        let account = json!({"provider":"gitlab"});
        for (continuation, expected) in [
            (
                Value::Null,
                json!([
                    {"id":"same","version":"incoming-first"},
                    {"id":"same","version":"incoming-second"},
                    {"id":"fresh","version":"incoming"},
                    {"id":"retained","version":"old-first"}
                ]),
            ),
            (
                json!({"pending":2}),
                json!([
                    {"id":"same","version":"old-last"},
                    {"id":"same","version":"incoming-second"},
                    {"id":"fresh","version":"incoming"},
                    {"id":"retained","version":"old-last"}
                ]),
            ),
        ] {
            let (merged, _) = f
                .service
                .read_notifications(&account, &continuation, previous.as_array().unwrap())
                .unwrap();
            assert_eq!(json!(merged.items), expected);
        }
    }
    #[test]
    fn comment_reconciliation_preserves_first_matching_reference_and_latest_reads() {
        let account = json!({"siteHostname":"team.atlassian.net"});
        let comment = |id: &str, reference: u64, body: Option<&str>| {
            let mut value = json!({"id":id,"product":"jira","url":format!("https://team.atlassian.net/browse/DEMO-1?focusedCommentId={reference}"),"read":false});
            if let Some(body) = body {
                value["commentText"] = json!(body);
            }
            value
        };
        let previous = vec![
            comment("same", 1, Some("other reference")),
            comment("same", 2, Some("first body")),
            comment("same", 2, Some("later duplicate")),
        ];
        let mut incoming = vec![
            comment("same", 2, None),
            comment("same", 3, None),
            comment("same", 2, Some("new body")),
        ];
        preserve_comment_bodies(&account, &previous, &mut incoming);
        assert_eq!(incoming[0]["commentText"], "first body");
        assert!(incoming[1].get("commentText").is_none());
        assert_eq!(incoming[2]["commentText"], "new body");
        let mut current = previous.clone();
        current[0]["read"] = json!(true);
        current[1]["commentText"] = json!("late body");
        let mut older = vec![comment("same", 2, Some("page body"))];
        merge_older_items(&account, &previous, &current, &mut older);
        assert_eq!(older[0]["read"], true);
        // Latest lookup is first-ID, so its different reference cannot supply a body.
        assert_eq!(older[0]["commentText"], "page body");
        let current = vec![comment("same", 2, Some("late body"))];
        merge_older_items(&account, &previous, &current, &mut older);
        assert_eq!(older[0]["commentText"], "late body");
    }
    #[test]
    fn older_pages_preserve_local_reads_and_survive_fresh_polls() {
        let gate = Arc::new(Gate::default());
        let incoming = gate.clone();
        let pages = Arc::new(AtomicU64::new(0));
        let count = pages.clone();
        let f = Fixture::new(move |request| {
            if request["method"] == "notifications" {
                if request["options"]["continuation"].is_object() {
                    count.fetch_add(1, Ordering::SeqCst);
                    incoming.enter();
                    return ok(
                        json!({"items":[item(&request,"one",false),item(&request,"old",false)],"continuation":null}),
                    );
                }
                return ok(
                    json!({"items":[item(&request,"one",true)],"continuation":{"pending":6},"truncated":true}),
                );
            }
            default_response(&request)
        });
        let id = f.account("gitlab");
        f.service.refresh(0);
        let service = f.service.clone();
        let first_id = id.clone();
        let a = thread::spawn(move || service.load_older(&first_id).unwrap());
        gate.wait(1);
        let service = f.service.clone();
        let second_id = id.clone();
        let b = thread::spawn(move || service.load_older(&second_id).unwrap());
        gate.release();
        a.join().unwrap();
        b.join().unwrap();
        assert_eq!(pages.load(Ordering::SeqCst), 1);
        f.service.refresh(0);
        let snapshot = f.service.snapshot();
        assert_eq!(snapshot["notifications"].as_array().unwrap().len(), 2);
        assert_eq!(
            snapshot["notifications"]
                .as_array()
                .unwrap()
                .iter()
                .find(|i| i["id"] == "one")
                .unwrap()["read"],
            true
        );
        assert_eq!(snapshot["accounts"][0]["hasOlder"], false);
        assert!(!f
            .events
            .lock()
            .unwrap()
            .iter()
            .any(|(event, _)| event == "new-notifications"));
    }
    #[test]
    fn refresh_during_a_read_is_deferred_until_the_mutation_finishes() {
        let gate = Arc::new(Gate::default());
        let incoming = gate.clone();
        let requests = Arc::new(AtomicU64::new(0));
        let count = requests.clone();
        let f = Fixture::new(move |request| {
            if request["method"] == "markRead" {
                incoming.enter();
            }
            if request["method"] == "notifications" {
                count.fetch_add(1, Ordering::SeqCst);
            }
            default_response(&request)
        });
        let id = f.account("gitlab");
        f.service.refresh(0);
        let service = f.service.clone();
        let task = thread::spawn(move || {
            service
                .mark_read(&json!({"accountId":id,"ids":["one"],"read":true}))
                .unwrap()
        });
        gate.wait(1);
        f.service.refresh(0);
        assert_eq!(requests.load(Ordering::SeqCst), 1);
        gate.release();
        task.join().unwrap();
        assert_eq!(requests.load(Ordering::SeqCst), 2);
    }
    #[test]
    fn own_activity_and_captured_actor_filters_leave_raw_cache_recoverable() {
        let f = Fixture::new(|request| {
            if request["method"] == "notifications" {
                let mut own = item(&request, "own", false);
                own["actorId"] = json!("self");
                let mut other = item(&request, "other", false);
                other["actorId"] = json!("integration");
                other["actorName"] = json!("표시 작성자");
                other["title"] = json!("원문 제목");
                other["commentText"] = json!(
                    "예시 작성자 mentioned this issue in a commit of Sample / App on branch fix/DEMO-1-text:\n\nfix(example): '예시 문구'를 바꾼다"
                );
                return ok(json!({"items":[own,other]}));
            }
            default_response(&request)
        });
        f.account("gitlab");
        f.service.refresh(0);
        assert_eq!(
            f.service.snapshot()["notifications"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert!(text(&f.service.snapshot()["notifications"][0], "title")
            .contains("예시 작성자님이 커밋에서"));
        let mut rules = rules::default_rules();
        rules[1]["actorFilter"] = json!({"mode":"blocklist","names":["예시 작성자"]});
        f.service
            .dispatch("settings", json!({"notificationRules":rules}))
            .unwrap();
        assert_eq!(f.service.snapshot()["notifications"], json!([]));
        f.service
            .dispatch(
                "settings",
                json!({"hideOwnActivity":false,"notificationRules":[]}),
            )
            .unwrap();
        assert_eq!(
            f.service.snapshot()["notifications"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            f.service.snapshot()["notifications"]
                .as_array()
                .unwrap()
                .iter()
                .find(|i| i["id"] == "other")
                .unwrap()["title"],
            "원문 제목"
        );
    }
    #[test]
    fn work_loads_jira_first_and_retains_a_newer_shared_retry_deadline() {
        let calls = Arc::new(Mutex::new(Vec::<Value>::new()));
        let captured = calls.clone();
        let gate = Arc::new(Gate::default());
        let incoming = gate.clone();
        let f = Fixture::new(move |request| {
            if request["method"] == "work" {
                captured.lock().unwrap().push(request.clone());
                if request["account"]["provider"] == "atlassian" {
                    incoming.enter();
                    return ok(
                        json!({"issues":[{"key":"DEMO-1","url":"https://team.atlassian.net/browse/DEMO-1","mergeRequestLinks":[{"url":"https://git.example.com/a/b/-/merge_requests/7"}]}],"mergeRequests":[]}),
                    );
                }
            }
            default_response(&request)
        });
        let jira = f.account("atlassian");
        f.account("gitlab");
        let service = f.service.clone();
        let task = thread::spawn(move || service.refresh_work(0).unwrap());
        gate.wait(1);
        f.service.defer_work(
            &jira,
            &ProviderError {
                message: "shared".into(),
                status: Some(429),
                retry_after_ms: Some(400_000),
            },
        );
        gate.release();
        task.join().unwrap();
        assert_eq!(f.service.work_retry_at(&jira), 401_000);
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0]["account"]["provider"], "atlassian");
        assert_eq!(calls[1]["keys"], json!(["DEMO-1"]));
        assert_eq!(
            calls[1]["context"]["references"][0]["issueUrl"],
            "https://team.atlassian.net/browse/DEMO-1"
        );
        assert!(!calls
            .iter()
            .any(|call| call.to_string().contains("synthetic-private-token")));
    }
    #[test]
    fn full_context_coalesces_enforces_cooldown_and_serves_stale_data_offline() {
        let gate = Arc::new(Gate::default());
        let incoming = gate.clone();
        let count = Arc::new(AtomicU64::new(0));
        let calls = count.clone();
        let f = Fixture::new(move |request| {
            if request["method"] == "context" {
                calls.fetch_add(1, Ordering::SeqCst);
                incoming.enter();
            }
            default_response(&request)
        });
        f.account("atlassian");
        let input = json!({"key":"DEMO-1"});
        let service = f.service.clone();
        let a = thread::spawn(move || service.ticket_context(&json!({"key":"DEMO-1"})).unwrap());
        gate.wait(1);
        let service = f.service.clone();
        let b = thread::spawn(move || service.ticket_context(&json!({"key":"DEMO-1"})).unwrap());
        gate.release();
        assert_eq!(a.join().unwrap(), b.join().unwrap());
        assert_eq!(count.load(Ordering::SeqCst), 1);
        f.service
            .ticket_context(&json!({"key":"DEMO-1","refresh":true}))
            .unwrap();
        assert_eq!(count.load(Ordering::SeqCst), 1);
        f.advance(10_000);
        f.service
            .ticket_context(&json!({"key":"DEMO-1","refresh":true}))
            .unwrap();
        assert_eq!(count.load(Ordering::SeqCst), 2);
        f.service.dispatch("online", json!(false)).unwrap();
        let stale = f.service.ticket_context(&input).unwrap();
        assert_eq!(stale["online"], false);
        assert_eq!(stale["stale"], true);
        assert_eq!(stale["description"]["text"], "합성 설명");
        assert!(f
            .service
            .ticket_context(&json!({"key":"DEMO-2"}))
            .unwrap_err()
            .contains("오프라인"));
    }
    #[test]
    fn context_budget_account_removal_and_lru_bounds_are_enforced() {
        let gate = Arc::new(Gate::default());
        let incoming = gate.clone();
        let f = Fixture::new(move |request| {
            if request["method"] == "context" {
                incoming.enter();
            }
            default_response(&request)
        });
        let id = f.account("atlassian");
        let mut tasks = Vec::new();
        for i in 1..=4 {
            let service = f.service.clone();
            tasks.push(thread::spawn(move || {
                service.ticket_context(&json!({"key":format!("DEMO-{i}")}))
            }));
        }
        gate.wait(4);
        assert!(f
            .service
            .ticket_context(&json!({"key":"DEMO-5"}))
            .unwrap_err()
            .contains("조회가 많"));
        f.service.remove_account(&id).unwrap();
        gate.release();
        for task in tasks {
            assert!(task.join().unwrap().unwrap_err().contains("제거"));
        }
        assert!(f.service.state.lock().unwrap().contexts.is_empty());
        f.account("atlassian");
        for i in 1..=30 {
            f.service
                .ticket_context(&json!({"key":format!("DEMO-{i}")}))
                .unwrap();
        }
        assert_eq!(f.service.state.lock().unwrap().contexts.len(), 25);
    }
    #[test]
    fn context_optional_history_retry_after_blocks_other_tickets_without_hiding_details() {
        let f = Fixture::new(|request| {
            let mut result = default_response(&request);
            if request["method"] == "context" {
                result["value"]["changes"] =
                    json!({"items":[],"unavailable":true,"retryAfterMs":90_000});
            }
            result
        });
        let id = f.account("atlassian");
        let full = f.service.ticket_context(&json!({"key":"DEMO-1"})).unwrap();
        assert_eq!(full["changes"]["unavailable"], true);
        assert_eq!(full["comments"]["unavailable"], false);
        assert_eq!(full["nextRetryAt"], 91_000);
        assert_eq!(f.service.work_retry_at(&id), 91_000);
        assert!(f
            .service
            .ticket_context(&json!({"key":"DEMO-2"}))
            .unwrap_err()
            .contains("재시도"));
    }

    #[test]
    fn hidden_own_pending_comment_does_not_block_unread_or_consume_detail_budget() {
        let (f, trace, id) = detail_fixture(plain_comment);
        trace.comments(1);
        trace.nodes.lock().unwrap()[0]["headNotification"]["content"]["actor"]["ari"] =
            json!("ari:cloud:identity::user/self");
        f.service.refresh(0);
        let account = f.service.snapshot()["accounts"][0].clone();
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 0);
        assert_eq!(account["unreadComplete"], true);
        assert_eq!(account["loadingUnread"], false);
        assert_eq!(account["unreadPendingComments"], 0);
        assert!(array(&f.service.snapshot()["notifications"]).is_empty());

        f.store
            .lock()
            .unwrap()
            .update_settings(&json!({"hideOwnActivity":false}))
            .unwrap();
        assert_eq!(f.service.snapshot()["accounts"][0]["unreadComplete"], false);
        assert_eq!(
            f.service.snapshot()["accounts"][0]["unreadPendingComments"],
            1
        );
        f.service.hydrate_comment_details(&id, 0, false);
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 1);
        assert_eq!(f.service.snapshot()["accounts"][0]["unreadComplete"], true);
        assert_eq!(array(&f.service.snapshot()["notifications"]).len(), 1);
    }

    #[test]
    fn failed_unread_detail_reports_retry_state_and_recovers_without_exposing_raw_comment() {
        let attempts = Arc::new(AtomicU64::new(0));
        let called = attempts.clone();
        let (f, trace, id) = detail_fixture(move |id| {
            if called.fetch_add(1, Ordering::SeqCst) == 0 {
                Ok(json!({"id":id,"body":null}))
            } else {
                plain_comment(id)
            }
        });
        trace.comments(1);
        f.service.refresh(0);
        let snapshot = f.service.snapshot();
        let account = &snapshot["accounts"][0];
        assert_eq!(account["unreadScanComplete"], true);
        assert_eq!(account["unreadComplete"], false);
        assert_eq!(account["loadingUnread"], false);
        assert_eq!(account["unreadPendingComments"], 1);
        assert_eq!(account["unreadFailedComments"], 1);
        assert!(!text(account, "unreadError").is_empty());
        assert!(array(&snapshot["notifications"]).is_empty());
        assert!(arrivals(&f).is_empty());

        // Provider retry/deadline tests cover HTTP recovery; exercise the same
        // successful detail callback that updates this service's public state.
        let mut resolved = f.service.state.lock().unwrap().notifications[&id]
            .feed
            .items
            .clone();
        resolved[0]["commentText"] = json!("정상 합성 댓글");
        resolved[0]["commentTextUnavailable"] = json!(false);
        resolved[0]["commentTextUnavailableStatus"] = Value::Null;
        let account = f.service.store_credentials(&id).unwrap();
        f.service.merge_comment_details(&account, 0, &resolved);
        let snapshot = f.service.snapshot();
        assert_eq!(snapshot["accounts"][0]["unreadComplete"], true);
        assert_eq!(snapshot["accounts"][0]["unreadFailedComments"], 0);
        assert!(snapshot["accounts"][0]["unreadError"].is_null());
        assert_eq!(array(&snapshot["notifications"]).len(), 1);
    }

    #[test]
    fn cold_unread_backlog_uses_existing_bounded_followup_without_waiting_for_next_poll() {
        let (f, trace, _) = detail_fixture(plain_comment);
        trace.comments(20);
        f.service.refresh(0);
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 16);
        assert_eq!(trace.feed_calls.load(Ordering::SeqCst), 1);
        assert_eq!(f.clock.load(Ordering::SeqCst), 1000);
        let snapshot = f.service.snapshot();
        assert_eq!(snapshot["accounts"][0]["unreadScanComplete"], true);
        assert_eq!(snapshot["accounts"][0]["unreadPendingComments"], 4);
        assert_eq!(array(&snapshot["notifications"]).len(), 16);
        assert!(
            arrivals(&f).is_empty(),
            "startup history must not create desktop banners"
        );
        f.service.refresh(0);
        assert_eq!(f.service.snapshot()["accounts"][0]["unreadComplete"], true);
        assert_eq!(array(&f.service.snapshot()["notifications"]).len(), 20);
    }

    #[test]
    fn bounded_detail_followup_resolves_ninth_arrival_without_refetching_feed_or_flooding_alerts() {
        let (f, trace, _) = detail_fixture(plain_comment);
        f.service.refresh(0);
        trace.comments(20);
        f.service.refresh(0);
        assert_eq!(trace.feed_calls.load(Ordering::SeqCst), 2);
        assert_eq!(trace.profile_calls.load(Ordering::SeqCst), 1);
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 16);
        let snapshot = f.service.snapshot();
        assert_eq!(array(&snapshot["notifications"]).len(), 16);
        assert!(array(&snapshot["notifications"])
            .iter()
            .any(|item| item["id"] == "9"));
        assert_eq!(arrivals(&f).len(), 16);
        let events = f.events.lock().unwrap();
        let groups = events
            .iter()
            .filter(|(event, _)| event == "new-notifications")
            .map(|(_, items)| array(items).len())
            .collect::<Vec<_>>();
        assert_eq!(groups, [1, 15]);
        assert_eq!(
            f.clock.load(Ordering::SeqCst),
            1000,
            "No 30-second tick or retry was needed"
        );
    }

    #[test]
    fn first_comment_publishes_before_next_slow_detail_and_read_does_not_wait_or_roll_back() {
        let gate = Arc::new(Gate::default());
        let blocked = gate.clone();
        let (f, trace, id) = detail_fixture(move |comment| {
            if comment == 2 {
                blocked.enter();
            }
            plain_comment(comment)
        });
        f.service.refresh(0);
        trace.comments(3);
        let service = f.service.clone();
        let task = thread::spawn(move || service.refresh(0));
        gate.wait(1);
        let snapshot = f.service.snapshot();
        assert_eq!(array(&snapshot["notifications"]).len(), 1);
        assert_eq!(snapshot["notifications"][0]["id"], "1");
        assert_eq!(snapshot["accounts"][0]["syncing"], false);
        assert_eq!(arrivals(&f).len(), 1);
        f.service
            .mark_read(&json!({"accountId":id,"ids":["2"],"read":true}))
            .unwrap();
        gate.release();
        task.join().unwrap();
        assert_eq!(
            arrivals(&f)
                .iter()
                .map(|item| text(item, "id"))
                .collect::<Vec<_>>(),
            ["1", "3"]
        );
        assert_eq!(
            f.service.state.lock().unwrap().notifications[&id]
                .feed
                .items
                .iter()
                .find(|item| item["id"] == "2")
                .unwrap()["read"],
            true
        );
        assert_eq!(trace.feed_calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn overlapping_poll_and_older_page_coalesce_comment_http_without_losing_current_bodies_or_alerts(
    ) {
        let gate = Arc::new(Gate::default());
        let blocked = gate.clone();
        let (f, trace, id) = detail_fixture(move |comment| {
            if comment == 3 {
                blocked.enter();
            }
            plain_comment(comment)
        });
        f.service.refresh(0);
        trace.comments(4);
        let service = f.service.clone();
        let task = thread::spawn(move || service.refresh(0));
        gate.wait(1);
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 3);
        assert_eq!(arrivals(&f).len(), 1);
        f.service.refresh(0);
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 3);
        assert_eq!(
            arrivals(&f)
                .iter()
                .map(|item| text(item, "id"))
                .collect::<Vec<_>>(),
            ["1", "2"]
        );
        f.service
            .state
            .lock()
            .unwrap()
            .notifications
            .get_mut(&id)
            .unwrap()
            .feed
            .continuation = json!({"after":"older"});
        f.service.load_older(&id).unwrap();
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 3);
        gate.release();
        task.join().unwrap();
        let emitted = arrivals(&f);
        assert_eq!(
            emitted
                .iter()
                .map(|item| text(item, "id"))
                .collect::<Vec<_>>(),
            ["1", "2", "3", "4"]
        );
        assert_eq!(array(&f.service.snapshot()["notifications"]).len(), 4);
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn older_page_commit_preserves_body_resolved_during_its_network_wait() {
        let second = Arc::new(Gate::default());
        let third = Arc::new(Gate::default());
        let (blocked_second, blocked_third) = (second.clone(), third.clone());
        let (f, trace, id) = detail_fixture(move |comment| {
            if comment == 2 {
                blocked_second.enter();
            }
            if comment == 3 {
                blocked_third.enter();
            }
            plain_comment(comment)
        });
        f.service.refresh(0);
        trace.comments(4);
        let service = f.service.clone();
        let poll = thread::spawn(move || service.refresh(0));
        second.wait(1);
        f.service
            .state
            .lock()
            .unwrap()
            .notifications
            .get_mut(&id)
            .unwrap()
            .feed
            .continuation = json!({"after":"older"});
        let older_gate = Arc::new(Gate::default());
        *trace.older_gate.lock().unwrap() = Some(older_gate.clone());
        let service = f.service.clone();
        let account_id = id.clone();
        let older = thread::spawn(move || service.load_older(&account_id).unwrap());
        older_gate.wait(1);
        second.release();
        third.wait(1);
        older_gate.release();
        older.join().unwrap();
        let snapshot = f.service.snapshot();
        assert!(array(&snapshot["notifications"])
            .iter()
            .any(|item| item["id"] == "2" && item["commentText"] == "정상 합성 댓글"));
        third.release();
        poll.join().unwrap();
        assert_eq!(
            arrivals(&f).iter().filter(|item| item["id"] == "2").count(),
            1
        );
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn active_comment_owner_adopts_new_pending_ids_from_a_coalesced_poll() {
        let gate = Arc::new(Gate::default());
        let blocked = gate.clone();
        let (f, trace, _) = detail_fixture(move |comment| {
            if comment == 2 {
                blocked.enter();
            }
            plain_comment(comment)
        });
        f.service.refresh(0);
        trace.comments(2);
        let service = f.service.clone();
        let poll = thread::spawn(move || service.refresh(0));
        gate.wait(1);
        trace.comments(3);
        f.service.refresh(0);
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 2);
        gate.release();
        poll.join().unwrap();
        assert_eq!(trace.feed_calls.load(Ordering::SeqCst), 3);
        assert_eq!(trace.body_calls.load(Ordering::SeqCst), 3);
        assert_eq!(array(&f.service.snapshot()["notifications"]).len(), 3);
        assert_eq!(
            arrivals(&f).iter().filter(|item| item["id"] == "3").count(),
            1
        );
        assert_eq!(f.clock.load(Ordering::SeqCst), 1000);
    }

    #[test]
    fn detail_worker_cancels_after_inflight_response_for_stop_offline_rules_and_account_removal() {
        for cancellation in ["stop", "offline", "rules", "account"] {
            let gate = Arc::new(Gate::default());
            let blocked = gate.clone();
            let (f, trace, id) = detail_fixture(move |comment| {
                if comment == 2 {
                    blocked.enter();
                }
                plain_comment(comment)
            });
            f.service.refresh(0);
            trace.comments(5);
            let service = f.service.clone();
            let task = thread::spawn(move || service.refresh(0));
            gate.wait(1);
            match cancellation {
                "stop" => f.service.stop(),
                "offline" => f.service.set_online(false, false),
                "rules" => {
                    f.service
                        .dispatch("settings", json!({"notificationRules":[]}))
                        .unwrap();
                }
                "account" => {
                    f.service.remove_account(&id).unwrap();
                }
                _ => unreachable!(),
            }
            gate.release();
            task.join().unwrap();
            assert_eq!(
                trace.body_calls.load(Ordering::SeqCst),
                2,
                "{cancellation}: no further HTTP after invalidation"
            );
            assert_eq!(arrivals(&f).len(), 1, "{cancellation}");
        }
    }

    #[test]
    fn final_comment_digest_rechecks_current_read_rules_and_notification_reference() {
        for change in ["read", "rules", "reference", "removed"] {
            let gate = Arc::new(Gate::default());
            let blocked = gate.clone();
            let (f, trace, id) = detail_fixture(move |comment| {
                if comment == 3 {
                    blocked.enter();
                }
                Ok(
                    json!({"id":comment.to_string(),"body":"차단 주체 mentioned this issue in a commit of Sample / App:\n\nfix(example): 합성 변경"}),
                )
            });
            f.service.refresh(0);
            trace.comments(3);
            let service = f.service.clone();
            let task = thread::spawn(move || service.refresh(0));
            gate.wait(1);
            assert_eq!(arrivals(&f).len(), 1);
            match change {
                "read" => {
                    f.service
                        .mark_read(&json!({"accountId":id,"ids":["2","3"],"read":true}))
                        .unwrap();
                }
                "rules" => {
                    let mut rules = rules::default_rules();
                    rules[1]["actorFilter"] = json!({"mode":"blocklist","names":["차단 주체"]});
                    f.service
                        .dispatch("settings", json!({"notificationRules":rules}))
                        .unwrap();
                }
                "reference" => {
                    let mut state = f.service.state.lock().unwrap();
                    for item in state
                        .notifications
                        .get_mut(&id)
                        .unwrap()
                        .feed
                        .items
                        .iter_mut()
                        .filter(|item| item["id"] != "1")
                    {
                        item["url"] = json!(
                            "https://nuuainc.atlassian.net/browse/DEMO-1?focusedCommentId=99"
                        );
                        item.as_object_mut().unwrap().remove("commentText");
                    }
                }
                "removed" => {
                    f.service
                        .state
                        .lock()
                        .unwrap()
                        .notifications
                        .get_mut(&id)
                        .unwrap()
                        .feed
                        .items
                        .retain(|item| item["id"] == "1");
                }
                _ => unreachable!(),
            }
            gate.release();
            task.join().unwrap();
            assert_eq!(
                arrivals(&f).len(),
                1,
                "{change}: no stale digest or body result"
            );
        }
    }

    #[test]
    fn template_mention_groups_recompute_from_cached_bodies_without_provider_calls() {
        let calls = Arc::new(AtomicU64::new(0));
        let requested = calls.clone();
        let f = Fixture::new(move |request| {
            requested.fetch_add(1, Ordering::SeqCst);
            if request["method"] == "notifications" {
                let items: Vec<_> = [("one", "본문 작성자"), ("two", "본문 작성자"), ("other", "다른 작성자")]
                    .into_iter().enumerate().map(|(index, (id, actor))| {
                        let mut row = comment_item(&request, id, index as u64 + 1, index == 0);
                        row["actorId"] = json!("integration");
                        row["actorName"] = json!("표시 봇");
                        row["eventType"] = json!("created");
                        row["timestamp"] = json!(format!("2026-01-01T00:00:0{index}Z"));
                        row["commentText"] = json!(format!("{actor} mentioned this issue in a commit of Sample / App:\nfix: synthetic {index}"));
                        row
                    }).collect();
                return ok(json!({"items":items}));
            }
            default_response(&request)
        });
        let id = f.account("atlassian");
        f.service.refresh(0);
        let previous_calls = calls.load(Ordering::SeqCst);
        let snapshot = f.service.snapshot();
        let rows = array(&snapshot["notifications"]);
        let grouped = crate::notification_groups::grouped_list(&rows, &json!({}), "", 100);
        assert_eq!(grouped["total"], 2);
        assert_eq!(grouped["notificationTotal"], 3);
        let group = grouped["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["count"] == 2)
            .unwrap();
        assert_eq!(group["jiraActivity"]["actorName"], "본문 작성자");
        assert_eq!(group["unreadCount"], 1);
        assert!(rows.iter().all(|row| row["actorName"] == "표시 봇"));
        assert!(f.service.state.lock().unwrap().notifications[&id]
            .feed
            .items
            .iter()
            .all(|row| row.get("commentRuleActor").is_none() && row.get("jiraActivity").is_none()));
        f.service
            .dispatch("settings", json!({"notificationRules":[]}))
            .unwrap();
        assert!(array(&f.service.snapshot()["notifications"])
            .iter()
            .all(|row| row.get("commentRuleActor").is_none() && row.get("jiraActivity").is_none()));
        f.service
            .dispatch(
                "settings",
                json!({"notificationRules":rules::default_rules()}),
            )
            .unwrap();
        assert_eq!(
            crate::notification_groups::grouped_list(
                &array(&f.service.snapshot()["notifications"]),
                &json!({}),
                "",
                100
            )["total"],
            2
        );
        assert_eq!(calls.load(Ordering::SeqCst), previous_calls);
    }

    #[test]
    fn comment_templates_and_actor_filters_resolve_before_inbox_and_desktop_arrivals() {
        let stage = Arc::new(AtomicU64::new(0));
        let supplied = stage.clone();
        let f = Fixture::new(move |request| {
            let stage = supplied.load(Ordering::SeqCst);
            match text(&request, "method") {
                "notifications" => {
                    let mut items = vec![comment_item(&request, "baseline", 1, false)];
                    if stage > 0 {
                        items.extend([
                            comment_item(&request, "blocked", 2, false),
                            comment_item(&request, "allowed", 3, false),
                            item(&request, "ordinary", false),
                        ]);
                    }
                    ok(json!({"items":items}))
                }
                "enrichNotificationComments" => {
                    let mut items = array(&request["items"]);
                    if stage == 1 {
                        for item in items.iter_mut().filter(|item| item["id"] == "blocked") {
                            item["commentText"] = json!("");
                            item["commentTextUnavailable"] = json!(true);
                        }
                    }
                    if stage >= 2 {
                        for item in items.iter_mut().filter(|item| item["id"] != "ordinary") {
                            let actor = if item["id"] == "blocked" {
                                "차단 주체"
                            } else {
                                "허용 주체"
                            };
                            item["commentText"] = json!(format!(
                                "{actor} mentioned this issue in a commit of Sample / App on branch fix/DEMO-1:\n\nfix(example): 합성 변경"
                            ));
                            item["commentTextUnavailable"] = json!(false);
                        }
                    }
                    ok(json!(items))
                }
                _ => default_response(&request),
            }
        });
        let id = f.account("atlassian");
        let mut rules = rules::default_rules();
        rules[1]["actorFilter"] = json!({"mode":"blocklist","names":["차단 주체"]});
        f.service
            .dispatch(
                "settings",
                json!({"hideOwnActivity":false,"notificationRules":rules}),
            )
            .unwrap();
        f.service.refresh(0);
        assert_eq!(f.service.snapshot()["notifications"], json!([]));
        assert!(arrivals(&f).is_empty());
        assert!(f.service.state.lock().unwrap().notifications[&id]
            .pending_arrivals
            .is_empty());

        stage.store(1, Ordering::SeqCst);
        f.service.refresh(0);
        assert_eq!(
            f.service.snapshot()["notifications"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(f.service.snapshot()["notifications"][0]["id"], "ordinary");
        assert_eq!(
            arrivals(&f)
                .iter()
                .map(|item| text(item, "id"))
                .collect::<Vec<_>>(),
            ["ordinary"]
        );
        {
            let state = f.service.state.lock().unwrap();
            assert_eq!(state.notifications[&id].feed.items.len(), 4);
            assert_eq!(state.notifications[&id].pending_arrivals.len(), 2);
        }

        stage.store(2, Ordering::SeqCst);
        f.service.refresh(0);
        let snapshot = f.service.snapshot();
        assert_eq!(snapshot["notifications"].as_array().unwrap().len(), 3);
        assert!(!array(&snapshot["notifications"])
            .iter()
            .any(|item| item["id"] == "blocked"));
        let emitted = arrivals(&f);
        assert_eq!(
            emitted
                .iter()
                .map(|item| text(item, "id"))
                .collect::<Vec<_>>(),
            ["ordinary", "allowed"]
        );
        assert!(text(&emitted[1], "title").contains("허용 주체님이 커밋에서"));
        assert!(f.service.state.lock().unwrap().notifications[&id]
            .pending_arrivals
            .is_empty());
        f.service.refresh(0);
        assert_eq!(arrivals(&f), emitted);
    }

    #[test]
    fn jira_activity_updates_arrive_promptly_and_later_comment_joins_the_visible_bundle() {
        let stage = Arc::new(AtomicU64::new(0));
        let supplied = stage.clone();
        let gate = Arc::new(Gate::default());
        let blocked = gate.clone();
        let f = Fixture::new(move |request| match text(&request, "method") {
            "notifications" if supplied.load(Ordering::SeqCst) > 0 => {
                let mut comment = comment_item(&request, "comment", 42, false);
                comment["actorId"] = json!("writer");
                comment["eventType"] = json!("mentioned");
                let changes: Vec<_> = [
                    ("qa", "customfield_qa", "QA 상태", "확인 중", "확인 완료"),
                    ("status", "status", "상태", "진행 중", "완료"),
                ]
                .into_iter()
                .enumerate()
                .map(|(index, (id, field_id, field, from, to))| {
                    let mut update = item(&request, id, false);
                    update["actorId"] = json!("writer");
                    update["actorName"] = json!("표시 작성자");
                    update["eventType"] = json!("updated");
                    update["title"] = json!(format!("표시 작성자님이 {field} 항목을 변경했습니다"));
                    update["timestamp"] = json!(format!("2026-01-01T00:00:0{}Z", index + 3));
                    update["jiraChanges"] =
                        json!([{"fieldId":field_id,"field":field,"from":from,"to":to}]);
                    update
                })
                .collect();
                ok(json!({"items":[comment,changes[0],changes[1]]}))
            }
            "notifications" => ok(json!({"items":[]})),
            "enrichNotificationComments" if supplied.load(Ordering::SeqCst) > 0 => {
                blocked.enter();
                let mut items = array(&request["items"]);
                for item in &mut items {
                    item["commentText"] = json!("합성 댓글 내용");
                }
                ok(json!(items))
            }
            _ => default_response(&request),
        });
        let id = f.account("atlassian");
        f.service.refresh(0);
        stage.store(1, Ordering::SeqCst);
        let service = f.service.clone();
        let task = thread::spawn(move || service.refresh(0));
        gate.wait(1);
        let immediate = arrivals(&f);
        let pending = f.service.snapshot();
        // Release the fixture gate before assertions so a failed check cannot strand its thread.
        gate.release();
        task.join().unwrap();
        assert_eq!(
            immediate.len(),
            2,
            "status changes must not wait for the comment body"
        );
        assert!(immediate
            .iter()
            .all(|item| item["jiraActivity"]["correlation"] == "activity-window"));
        assert_eq!(array(&pending["notifications"]).len(), 2);
        let snapshot = f.service.snapshot();
        let items = array(&snapshot["notifications"]);
        assert_eq!(items.len(), 3);
        assert!(items
            .iter()
            .all(|item| item["jiraActivity"]["id"] == items[0]["jiraActivity"]["id"]));
        assert_eq!(items[0]["jiraActivity"]["changeCount"], 3);
        assert!(items[0]["jiraActivity"]["summary"]
            .to_string()
            .contains("확인 완료"));
        assert!(items[0]["jiraActivity"]["summary"]
            .to_string()
            .contains("진행 중 → 완료"));
        assert_eq!(arrivals(&f).len(), 3);
        assert!(f.service.state.lock().unwrap().notifications[&id]
            .pending_arrivals
            .is_empty());
    }

    #[test]
    fn jira_activity_ready_group_does_not_wait_for_a_slow_unrelated_detail() {
        let gate = Arc::new(Gate::default());
        let blocked = gate.clone();
        let (f, _, id) = detail_fixture(move |comment| {
            if comment == 2 {
                blocked.enter();
            }
            plain_comment(comment)
        });
        let account = f.service.store_credentials(&id).unwrap();
        let request = json!({"account":account});
        let mut items = vec![
            comment_item(&request, "comment", 1, false),
            comment_item(&request, "slow", 2, false),
            item(&request, "attachment", false),
        ];
        for item in &mut items {
            item["url"] =
                json!(text(item, "url").replace("team.atlassian.net", "nuuainc.atlassian.net"));
            item["actorId"] = json!("writer");
            item["actorName"] = json!("표시 작성자");
        }
        items[0]["eventType"] = json!("mentioned");
        items[1]["timestamp"] = json!("2026-01-01T00:00:10Z");
        items[2]["jiraAttachmentChange"] = json!({"addedCount":1});
        let pending_arrivals = items
            .iter()
            .map(|item| arrival_identity(item, &account))
            .collect();
        f.service.state.lock().unwrap().notifications.insert(
            id.clone(),
            NotificationEntry {
                feed: NotificationFeed {
                    items,
                    ..Default::default()
                },
                pending_arrivals,
                ..Default::default()
            },
        );
        let service = f.service.clone();
        let task = thread::spawn(move || service.hydrate_comment_details(&id, 0, true));
        gate.wait(1);
        let prompt = arrivals(&f);
        gate.release();
        task.join().unwrap();
        assert_eq!(
            prompt.len(),
            2,
            "Ready activity must not wait for unrelated body after an ordinary banner"
        );
        assert!(prompt.iter().all(|item| item["jiraActivity"].is_object()));
        assert_eq!(arrivals(&f).len(), 3);
    }

    #[test]
    fn jira_activity_arrivals_wait_only_for_related_comment_and_keep_mention_intent() {
        for mention in [false, true] {
            let stage = Arc::new(AtomicU64::new(0));
            let supplied = stage.clone();
            let gate = Arc::new(Gate::default());
            let blocked = gate.clone();
            let f = Fixture::new(move |request| match text(&request, "method") {
                "notifications" if supplied.load(Ordering::SeqCst) > 0 => {
                    let mut comment = comment_item(&request, "comment", 42, false);
                    comment["actorId"] = json!("writer");
                    comment["eventType"] = json!(if mention { "mentioned" } else { "created" });
                    if mention {
                        comment["title"] = json!("댓글에서 회원님을 언급했습니다");
                    }
                    let mut attachment = item(&request, "attachment", false);
                    attachment["actorId"] = json!("writer");
                    attachment["actorName"] = json!("표시 작성자");
                    attachment["title"] = json!("첨부파일을 변경했습니다");
                    attachment["jiraAttachmentChange"] = json!({"addedCount":2});
                    attachment["timestamp"] = json!("2026-01-01T00:00:00.300Z");
                    ok(json!({"items":[comment,attachment,item(&request,"ordinary",false)]}))
                }
                "notifications" => ok(json!({"items":[]})),
                "enrichNotificationComments" if supplied.load(Ordering::SeqCst) > 0 => {
                    blocked.enter();
                    let mut items = array(&request["items"]);
                    for item in items.iter_mut().filter(|i| i["id"] == "comment") {
                        item["commentText"] = json!("합성 댓글 내용");
                    }
                    ok(json!(items))
                }
                _ => default_response(&request),
            });
            let id = f.account("atlassian");
            f.service.refresh(0);
            stage.store(1, Ordering::SeqCst);
            let service = f.service.clone();
            let task = thread::spawn(move || service.refresh(0));
            gate.wait(1);
            let immediate = arrivals(&f);
            gate.release();
            task.join().unwrap();
            assert_eq!(
                immediate.iter().map(|i| text(i, "id")).collect::<Vec<_>>(),
                ["ordinary"]
            );
            let events = f.events.lock().unwrap();
            let emitted: Vec<_> = events
                .iter()
                .filter(|(name, _)| name == "new-notifications")
                .collect();
            assert_eq!(emitted.len(), 2);
            let group = array(&emitted[1].1);
            assert_eq!(group.len(), 2);
            assert_eq!(
                group[0]["jiraActivity"]["id"],
                group[1]["jiraActivity"]["id"]
            );
            assert_eq!(group[0]["jiraActivity"]["attachmentCount"], 2);
            assert_eq!(group[0]["jiraActivity"]["hasMention"], mention);
            if mention {
                assert!(text(&group[0]["jiraActivity"], "title").contains("언급"));
            }
            assert!(f.service.state.lock().unwrap().notifications[&id]
                .pending_arrivals
                .is_empty());
            let snapshot = f.service.snapshot();
            assert_eq!(
                array(&snapshot["notifications"])
                    .iter()
                    .filter(|i| i["jiraActivity"].is_object())
                    .count(),
                2
            );
        }
    }

    #[test]
    fn jira_activity_attachment_releases_if_comment_body_fails_or_is_filtered() {
        for outcome in ["failed", "filtered"] {
            let stage = Arc::new(AtomicU64::new(0));
            let supplied = stage.clone();
            let f = Fixture::new(move |request| match text(&request, "method") {
                "notifications" => {
                    if supplied.load(Ordering::SeqCst) == 0 {
                        return ok(json!({"items":[]}));
                    }
                    let mut comment = comment_item(&request, "comment", 42, false);
                    comment["actorId"] = json!("writer");
                    comment["eventType"] = json!("mentioned");
                    let mut attachment = item(&request, "attachment", false);
                    attachment["actorId"] = json!("writer");
                    attachment["actorName"] = json!("표시 작성자");
                    attachment["jiraAttachmentChange"] = json!({"addedCount":1});
                    ok(json!({"items":[comment,attachment]}))
                }
                "enrichNotificationComments" => {
                    if outcome == "failed" {
                        return error("synthetic failure", Some(503), None);
                    }
                    let mut items = array(&request["items"]);
                    for item in items.iter_mut().filter(|i| i["id"] == "comment") {
                        item["commentText"]=json!("차단 주체 mentioned this issue in a commit of Sample / App:\n\nfix(example): 합성 변경");
                    }
                    ok(json!(items))
                }
                _ => default_response(&request),
            });
            let id = f.account("atlassian");
            let mut rules = rules::default_rules();
            rules[1]["actorFilter"] = json!({"mode":"blocklist","names":["차단 주체"]});
            f.service
                .dispatch("settings", json!({"notificationRules":rules}))
                .unwrap();
            f.service.refresh(0);
            stage.store(1, Ordering::SeqCst);
            f.service.refresh(0);
            let emitted = arrivals(&f);
            assert_eq!(emitted.len(), 1, "{outcome}");
            assert_eq!(emitted[0]["id"], "attachment");
            assert!(emitted[0].get("jiraActivity").is_none());
            f.service.refresh(0);
            assert_eq!(arrivals(&f).len(), 1, "{outcome}: no duplicate attachment");
            assert_eq!(
                f.service.state.lock().unwrap().notifications[&id]
                    .pending_arrivals
                    .len(),
                usize::from(outcome == "failed")
            );
        }
    }

    #[test]
    fn pending_comment_arrivals_survive_detail_failures_and_release_confirmed_empty_bodies_once() {
        let stage = Arc::new(AtomicU64::new(0));
        let supplied = stage.clone();
        let f = Fixture::new(move |request| {
            let stage = supplied.load(Ordering::SeqCst);
            match text(&request, "method") {
                "notifications" => ok(
                    json!({"items":if stage == 0 {vec![]} else {vec![comment_item(&request,"one",1,false)]}}),
                ),
                "enrichNotificationComments" => {
                    if stage == 2 {
                        return error("detail transport failed", Some(503), Some(90_000));
                    }
                    let mut items = array(&request["items"]);
                    if stage == 3 || stage >= 5 {
                        for item in &mut items {
                            item["commentText"] = json!("");
                            item["commentTextUnavailable"] = json!(stage == 3);
                        }
                    }
                    ok(json!(items))
                }
                _ => default_response(&request),
            }
        });
        let id = f.account("atlassian");
        for current in 0..=2 {
            stage.store(current, Ordering::SeqCst);
            f.service.refresh(0);
            assert!(arrivals(&f).is_empty());
            assert_eq!(f.service.snapshot()["notifications"], json!([]));
        }
        assert_eq!(
            f.service.snapshot()["accounts"][0]["nextRetryAt"],
            Value::Null
        );
        assert_eq!(
            f.service.state.lock().unwrap().notifications[&id]
                .pending_arrivals
                .len(),
            1
        );
        f.advance(90_000);
        // A negative-cache response and a later budget/backoff miss must both
        // retain the unavailable marker rather than classify it as empty text.
        for current in [3, 4] {
            stage.store(current, Ordering::SeqCst);
            f.service.refresh(0);
            assert_eq!(f.service.snapshot()["notifications"], json!([]));
            assert!(arrivals(&f).is_empty());
            assert_eq!(
                f.service.state.lock().unwrap().notifications[&id]
                    .feed
                    .items[0]["commentTextUnavailable"],
                true
            );
        }
        stage.store(5, Ordering::SeqCst);
        f.service.refresh(0);
        assert_eq!(arrivals(&f).len(), 1);
        assert_eq!(arrivals(&f)[0]["title"], "댓글을 추가했습니다");
        assert_eq!(
            f.service.snapshot()["notifications"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        f.service.refresh(0);
        assert_eq!(arrivals(&f).len(), 1);
    }

    #[test]
    fn deferred_arrivals_do_not_escape_after_read_removal_or_comment_identity_change() {
        for outcome in ["read", "removed", "different-comment", "disabled-rules"] {
            let stage = Arc::new(AtomicU64::new(0));
            let supplied = stage.clone();
            let f = Fixture::new(move |request| {
                let stage = supplied.load(Ordering::SeqCst);
                match text(&request, "method") {
                    "notifications" => {
                        let items = if stage == 0 || (stage == 2 && outcome == "removed") {
                            vec![]
                        } else {
                            vec![comment_item(
                                &request,
                                "one",
                                if stage == 2 && outcome == "different-comment" {
                                    2
                                } else {
                                    1
                                },
                                stage == 2 && outcome == "read",
                            )]
                        };
                        ok(json!({"items":items}))
                    }
                    "enrichNotificationComments" => {
                        let mut items = array(&request["items"]);
                        if stage == 2 {
                            for item in &mut items {
                                item["commentText"] = json!("일반 댓글");
                            }
                        }
                        ok(json!(items))
                    }
                    _ => default_response(&request),
                }
            });
            let id = f.account("atlassian");
            f.service.refresh(0);
            stage.store(1, Ordering::SeqCst);
            f.service.refresh(0);
            assert_eq!(f.service.snapshot()["notifications"], json!([]));
            assert!(arrivals(&f).is_empty());
            if outcome == "disabled-rules" {
                f.service
                    .dispatch("settings", json!({"notificationRules":[]}))
                    .unwrap();
                assert_eq!(
                    f.service.snapshot()["notifications"]
                        .as_array()
                        .unwrap()
                        .len(),
                    1
                );
                // A settings edit exposes raw inbox data without itself sending alerts.
                assert!(arrivals(&f).is_empty());
            }
            stage.store(2, Ordering::SeqCst);
            f.service.refresh(0);
            assert_eq!(
                arrivals(&f).len(),
                usize::from(outcome == "disabled-rules"),
                "{outcome}"
            );
            assert!(f.service.state.lock().unwrap().notifications[&id]
                .pending_arrivals
                .is_empty());
            f.service.refresh(0);
            assert_eq!(
                arrivals(&f).len(),
                usize::from(outcome == "disabled-rules"),
                "{outcome}"
            );
        }
    }

    #[test]
    fn polls_preserve_comment_bodies_only_for_the_same_notification_and_comment() {
        let stage = Arc::new(AtomicU64::new(0));
        let supplied = stage.clone();
        let f = Fixture::new(move |request| {
            let stage = supplied.load(Ordering::SeqCst);
            match text(&request, "method") {
                "notifications" => {
                    let mut notification = item(
                        &request,
                        if stage == 6 {
                            "new-id"
                        } else if stage >= 3 {
                            "edited"
                        } else {
                            "one"
                        },
                        stage > 0,
                    );
                    notification["title"] = json!(format!("Provider title {stage}"));
                    notification["url"] = json!(format!(
                        "https://team.atlassian.net/browse/DEMO-1?focusedCommentId={}",
                        if stage == 2 { 2 } else { 1 }
                    ));
                    ok(json!({"items":[notification]}))
                }
                "enrichNotificationComments" => {
                    let mut items = array(&request["items"]);
                    if stage == 0 || stage == 4 {
                        items[0]["commentText"] = json!(if stage == 0 {
                            "Original comment"
                        } else {
                            "Edited comment"
                        });
                        items[0]["commentTextTruncated"] = json!(stage == 0);
                    }
                    ok(json!(items))
                }
                _ => default_response(&request),
            }
        });
        let id = f.account("atlassian");
        for (index, expected) in [
            Some("Original comment"),
            Some("Original comment"),
            None,
            None,
            Some("Edited comment"),
            Some("Edited comment"),
            None,
        ]
        .into_iter()
        .enumerate()
        {
            stage.store(index as u64, Ordering::SeqCst);
            f.service.refresh(0);
            let state = f.service.state.lock().unwrap();
            let notification = &state.notifications[&id].feed.items[0];
            assert_eq!(
                notification["commentText"].as_str(),
                expected,
                "stage {index}"
            );
            assert_eq!(
                notification["title"],
                json!(format!("Provider title {index}"))
            );
            assert_eq!(notification["read"], json!(index > 0));
            if index == 1 {
                assert_eq!(notification["commentTextTruncated"], true);
            }
            if index == 5 {
                assert_eq!(notification["commentTextTruncated"], false);
            }
            drop(state);
            f.advance(30_000);
        }
    }
    #[test]
    fn retained_comment_backlog_is_enriched_once_with_fresh_comments_first() {
        let batches = Arc::new(Mutex::new(Vec::<Vec<Value>>::new()));
        let captured = batches.clone();
        let fresh = Arc::new(AtomicBool::new(false));
        let added = fresh.clone();
        let f = Fixture::new(move |request| match text(&request, "method") {
            "notifications" => {
                assert_eq!(request["options"]["includeCommentDetails"], false);
                if request["options"]["continuation"].is_object() {
                    return ok(
                        json!({"items":[item(&request,"recent",false),item(&request,"old",false)],"continuation":null}),
                    );
                }
                let mut items = vec![item(&request, "recent", true)];
                if added.load(Ordering::SeqCst) {
                    items.insert(0, item(&request, "new", false));
                }
                ok(json!({"items":items,"continuation":{"after":"older"}}))
            }
            "enrichNotificationComments" => {
                captured.lock().unwrap().push(array(&request["items"]));
                ok(request["items"].clone())
            }
            _ => default_response(&request),
        });
        let id = f.account("atlassian");
        f.service.refresh(0);
        f.service.load_older(&id).unwrap();
        // Missing read retains the existing markRead default of true.
        f.service
            .mark_read(&json!({"accountId":id,"ids":["old"]}))
            .unwrap();
        fresh.store(true, Ordering::SeqCst);
        f.service.refresh(0);
        let batch_guard = batches.lock().unwrap();
        assert_eq!(batch_guard.len(), 3);
        assert_eq!(
            batch_guard[2]
                .iter()
                .map(|i| text(i, "id"))
                .collect::<Vec<_>>(),
            vec!["new", "recent", "old"]
        );
        assert_eq!(batch_guard[2][2]["read"], true);
        drop(batch_guard);
        f.service
            .dispatch("settings", json!({"notificationRules":[]}))
            .unwrap();
        f.service.refresh(0);
        assert_eq!(batches.lock().unwrap().len(), 3);
        f.service
            .dispatch(
                "settings",
                json!({"notificationRules":rules::default_rules()}),
            )
            .unwrap();
        f.service.refresh(0);
        assert_eq!(batches.lock().unwrap().len(), 4);
    }

    #[test]
    fn older_requests_reacquire_after_a_new_poll_wins_the_wait_boundary() {
        for older in [true] {
            let pages = Arc::new(AtomicU64::new(0));
            let page_calls = pages.clone();
            let f = Fixture::new(move |request| {
                if request["method"] == "notifications" {
                    if request["options"]["continuation"].is_object() {
                        page_calls.fetch_add(1, Ordering::SeqCst);
                        return ok(
                            json!({"items":[item(&request,"old",false)],"continuation":null}),
                        );
                    }
                    return ok(
                        json!({"items":[item(&request,"one",false)],"continuation":{"pending":2}}),
                    );
                }
                default_response(&request)
            });
            let id = f.account("gitlab");
            f.service.refresh(0);
            let first = Arc::new(Flight::default());
            f.service
                .state
                .lock()
                .unwrap()
                .notification_flights
                .insert(id.clone(), first.clone());
            let service = f.service.clone();
            let operation_id = id.clone();
            let operation = thread::spawn(move || {
                if older {
                    service.load_older(&operation_id)
                } else {
                    service.mark_read(&json!({"accountId":operation_id,"ids":["one"],"read":true}))
                }
            });
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while Arc::strong_count(&first) < 3 && std::time::Instant::now() < deadline {
                thread::yield_now();
            }
            assert!(
                Arc::strong_count(&first) >= 3,
                "Operation must be waiting on the first poll"
            );
            // Reserve another regular poll before waking the first poll's waiter.
            // The waiter must recheck that flight and still execute its own operation.
            let second = Arc::new(Flight::default());
            f.service
                .state
                .lock()
                .unwrap()
                .notification_flights
                .insert(id.clone(), second.clone());
            first.finish(Ok(Value::Null));
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while Arc::strong_count(&second) < 3 && std::time::Instant::now() < deadline {
                thread::yield_now();
            }
            let waited_for_second = Arc::strong_count(&second) >= 3;
            f.service
                .state
                .lock()
                .unwrap()
                .notification_flights
                .remove(&id);
            second.finish(Ok(Value::Null));
            let result = operation.join().unwrap().unwrap();
            assert!(
                waited_for_second,
                "A read cannot reserve a mutation over a newer poll"
            );
            if older {
                assert_eq!(
                    pages.load(Ordering::SeqCst),
                    1,
                    "Waiting on a regular poll must not consume the older-page action"
                );
            } else {
                assert_eq!(result["notifications"][0]["read"], true);
            }
        }
    }

    #[test]
    fn concurrent_changes_publish_snapshots_in_capture_order() {
        let f = Fixture::new(|request| default_response(&request));
        let gate = Arc::new(Gate::default());
        let first = gate.clone();
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();
        let calls = Arc::new(AtomicU64::new(0));
        let service = NativeService::with_backends(
            f.store.clone(),
            f.service.providers.clone(),
            Arc::new(move |event, value| {
                if event == "changed" {
                    if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                        first.enter();
                    }
                    captured
                        .lock()
                        .unwrap()
                        .push(value["settings"]["unreadOnly"].clone());
                }
            }),
            f.service.now.clone(),
        );
        let first_service = service.clone();
        let a = thread::spawn(move || {
            first_service
                .dispatch("settings", json!({"unreadOnly":true}))
                .unwrap()
        });
        gate.wait(1);
        let second_service = service.clone();
        let b = thread::spawn(move || {
            second_service
                .dispatch("settings", json!({"unreadOnly":false}))
                .unwrap()
        });
        let until = std::time::Instant::now() + Duration::from_secs(5);
        while f.store.lock().unwrap().settings()["unreadOnly"] != false {
            assert!(std::time::Instant::now() < until);
            thread::yield_now();
        }
        gate.release();
        a.join().unwrap();
        b.join().unwrap();
        assert_eq!(*events.lock().unwrap(), vec![json!(true), json!(false)]);
    }

    #[test]
    fn slow_work_and_one_slow_account_do_not_delay_another_accounts_poll_tick() {
        let notification_gate = Arc::new(Gate::default());
        let work_gate = Arc::new(Gate::default());
        let slow_notifications = notification_gate.clone();
        let slow_work = work_gate.clone();
        let (sent, received) = mpsc::channel();
        let f = Fixture::new(move |request| {
            if request["method"] == "notifications" {
                if request["account"]["provider"] == "atlassian" {
                    slow_notifications.enter();
                } else {
                    sent.send(()).unwrap();
                }
            }
            if request["method"] == "work" && request["account"]["provider"] == "atlassian" {
                slow_work.enter();
            }
            default_response(&request)
        });
        let slow = f.account("atlassian");
        let fast = f.account("gitlab");
        f.service.start_work();
        f.advance(WORK_MS);
        // Drive the production scheduler's clock rather than waiting two real minutes.
        f.service.running.store(true, Ordering::SeqCst);
        f.service.schedule_poll();
        notification_gate.wait(1);
        work_gate.wait(1);
        received.recv_timeout(Duration::from_secs(5)).unwrap();
        let until = std::time::Instant::now() + Duration::from_secs(5);
        while f
            .service
            .state
            .lock()
            .unwrap()
            .scheduled_notifications
            .contains(&fast)
        {
            assert!(std::time::Instant::now() < until);
            thread::yield_now();
        }
        f.advance(POLL_MS);
        f.service.schedule_poll();
        let second = received.recv_timeout(Duration::from_secs(5));
        let slow_count = notification_gate.state.lock().unwrap().0;
        let work_count = work_gate.state.lock().unwrap().0;
        let flights: Vec<_> = f
            .service
            .state
            .lock()
            .unwrap()
            .notification_flights
            .values()
            .cloned()
            .collect();
        let work = f.service.state.lock().unwrap().work_refresh.clone();
        notification_gate.release();
        work_gate.release();
        for flight in flights {
            flight.wait().unwrap();
        }
        if let Some(work) = work {
            work.wait().unwrap();
        }
        second.unwrap();
        assert_eq!(
            slow_count, 1,
            "Slow account must have only one scheduled worker"
        );
        assert_eq!(
            work_count, 1,
            "Slow work must have only one scheduled worker"
        );
        assert!(f.service.snapshot()["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == slow));
    }

    #[test]
    fn start_is_idempotent_and_stop_suppresses_late_poll_events() {
        let gate = Arc::new(Gate::default());
        let incoming = gate.clone();
        let count = Arc::new(AtomicU64::new(0));
        let requests = count.clone();
        let f = Fixture::new(move |request| {
            if request["method"] == "notifications" {
                requests.fetch_add(1, Ordering::SeqCst);
                incoming.enter();
            }
            default_response(&request)
        });
        f.account("gitlab");
        f.service.start();
        f.service.start();
        gate.wait(1);
        f.service.stop();
        f.events.lock().unwrap().clear();
        // Waiting on the owned flight joins the request without a timing-based sleep.
        let flight = f
            .service
            .state
            .lock()
            .unwrap()
            .notification_flights
            .values()
            .next()
            .cloned()
            .unwrap();
        gate.release();
        flight.wait().unwrap();
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert!(f.events.lock().unwrap().is_empty());
    }
    include!("native_unread_tests.rs");
    include!("native_unread_race_tests.rs");
    include!("native_comment_backlog_tests.rs");
}
