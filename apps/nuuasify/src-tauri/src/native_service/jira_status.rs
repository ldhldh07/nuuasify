use super::{provider_error, text, visible_activities, NativeService};
use crate::jira_status::{self, StatusInbox};
use serde_json::{json, Value};
use std::sync::{atomic::Ordering, Arc};

impl NativeService {
    pub(super) fn schedule_jira_status(self: &Arc<Self>, account: &Value) {
        if account["provider"] != "atlassian" || text(account, "siteCloudId").is_empty() {
            return;
        }
        let id = text(account, "id").to_owned();
        let (generation, baseline) = {
            let mut state = self.state.lock().unwrap();
            if !state.online || state.scheduled_jira_status.contains(&id) {
                return;
            }
            let Some(baseline) = state
                .notifications
                .get(&id)
                .and_then(|entry| entry.last_sync_at)
            else {
                return;
            };
            let now = (self.now)();
            let request = state.jira_status_requests.entry(id.clone()).or_default();
            if now < request.next_retry_at
                || request
                    .last_attempt_at
                    .is_some_and(|at| now.saturating_sub(at) < jira_status::POLL_MS)
            {
                return;
            }
            request.last_attempt_at = Some(now);
            state.scheduled_jira_status.insert(id.clone());
            (*state.generations.get(&id).unwrap_or(&0), baseline)
        };
        let service = self.clone();
        std::thread::spawn(move || {
            if service.running.load(Ordering::SeqCst) {
                service.sync_jira_status(&id, generation, baseline);
            }
            service
                .state
                .lock()
                .unwrap()
                .scheduled_jira_status
                .remove(&id);
        });
    }

    pub(super) fn sync_jira_status(&self, id: &str, generation: u64, baseline: u64) {
        let result = (|| {
            let now = (self.now)();
            let account = self.store_credentials(id).map_err(provider_error)?;
            let prior = self.store.lock().unwrap().jira_status_inbox(id);
            let since = prior.as_ref().map_or(baseline, |inbox| inbox.since(now));
            let items = if prior.is_some() && since < now {
                self.providers
                    .jira_status_notifications(&account, since, now)?
            } else {
                Vec::new()
            };
            self.with_store_write(|| {
                let state = self.state.lock().unwrap();
                if *state.generations.get(id).unwrap_or(&0) != generation || !state.online {
                    return Ok(Vec::new());
                }
                let mut store = self.store.lock().unwrap();
                // Reload under the write lock to preserve read actions made during Jira I/O.
                let mut inbox = store
                    .jira_status_inbox(id)
                    .unwrap_or_else(|| StatusInbox::new(baseline));
                let feed = state
                    .notifications
                    .get(id)
                    .map_or(&[][..], |entry| entry.feed.items.as_slice());
                let arrivals = inbox.reconcile(
                    if prior.is_some() { now } else { baseline },
                    items,
                    feed,
                    text(&account, "siteHostname"),
                );
                store.update_profile(id, &json!({"jiraStatusInbox":inbox}))?;
                Ok(arrivals)
            })
            .map_err(provider_error)
        })();
        {
            let mut state = self.state.lock().unwrap();
            if *state.generations.get(id).unwrap_or(&0) != generation {
                return;
            }
            let request = state.jira_status_requests.entry(id.to_owned()).or_default();
            match &result {
                Ok(_) => request.reset(),
                Err(error) => request.fail((self.now)(), error),
            }
        }
        let Ok(arrivals) = result else { return };
        if arrivals.is_empty()
            || !self.active(id, generation)
            || self.stopped.load(Ordering::SeqCst)
        {
            return;
        }
        self.publish();
        let settings = self.store_settings();
        let arrivals = self.notification_rules.format_items(
            &visible_activities(arrivals, &self.store_accounts(), &settings),
            &settings["notificationRules"],
        );
        if !arrivals.is_empty()
            && self.online()
            && self.active(id, generation)
            && !self.stopped.load(Ordering::SeqCst)
        {
            (self.emit)("new-notifications", json!(arrivals));
        }
    }
}
