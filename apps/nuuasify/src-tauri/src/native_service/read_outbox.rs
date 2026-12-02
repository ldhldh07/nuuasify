//! Durable last-write-wins read intentions. No credentials or notification bodies.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Intent {
    pub account_id: String,
    pub id: Value,
    pub read: bool,
    pub revision: String,
    pub attempts: u32,
    pub retry_at: u64,
    #[serde(default)]
    pub server_until: u64,
    pub sent: bool,
    pub blocked: bool,
    pub error: Option<String>,
}

#[derive(Clone, Default)]
pub(super) struct ReadOutbox {
    pub entries: Vec<Intent>,
    pub load_error: Option<String>,
}
impl ReadOutbox {
    pub fn load(value: Value) -> Self {
        match serde_json::from_value::<Vec<Intent>>(value) {
            Ok(entries) => Self {
                entries,
                load_error: None,
            },
            Err(_) => Self {
                entries: Vec::new(),
                load_error: Some(
                    "저장된 읽음 대기열을 읽지 못했어요. 기존 파일은 보존했어요.".into(),
                ),
            },
        }
    }
    pub fn value(&self) -> Value {
        json!(self.entries)
    }
    pub fn enqueue(&mut self, account: &str, ids: &[Value], read: bool) -> Result<(), String> {
        if let Some(error) = &self.load_error {
            return Err(error.clone());
        }
        let added = ids
            .iter()
            .filter(|id| {
                !self
                    .entries
                    .iter()
                    .any(|e| e.account_id == account && e.id == **id)
            })
            .count();
        if self.entries.len() + added > 20_000 {
            return Err("읽음 대기열이 가득 찼어요. 연결을 복구한 뒤 다시 시도해 주세요.".into());
        }
        let server_until = self
            .entries
            .iter()
            .filter(|e| e.account_id == account)
            .map(|e| e.server_until)
            .max()
            .unwrap_or(0);
        self.entries
            .retain(|e| e.account_id != account || !ids.contains(&e.id));
        for id in ids {
            self.entries.push(Intent {
                account_id: account.into(),
                id: id.clone(),
                read,
                revision: uuid::Uuid::new_v4().to_string(),
                attempts: 0,
                retry_at: server_until,
                server_until,
                sent: false,
                blocked: false,
                error: None,
            });
        }
        Ok(())
    }
    pub fn overlay(&self, account: &str, items: &mut [Value]) {
        for item in items {
            if let Some(intent) = self
                .entries
                .iter()
                .find(|e| e.account_id == account && e.id == item["id"])
            {
                item["read"] = json!(intent.read);
            }
        }
    }
    pub fn observed(&mut self, account: &str, items: &[Value]) {
        // A missing row in a bounded page is not an acknowledgement.
        self.entries.retain(|e| {
            e.account_id != account
                || (!e.sent && e.attempts == 0)
                || !items.iter().any(|i| i["id"] == e.id && i["read"] == e.read)
        });
    }
    pub fn due(&self, account: &str, now: u64) -> Vec<Intent> {
        self.entries
            .iter()
            .filter(|e| {
                e.account_id == account
                    && !e.sent
                    && !e.blocked
                    && e.retry_at.max(e.server_until) <= now
            })
            .take(1000)
            .cloned()
            .collect()
    }
    pub fn finish(
        &mut self,
        batch: &[Intent],
        result: Result<(), (String, bool, u64)>,
        now: u64,
        random: u64,
    ) {
        for entry in &mut self.entries {
            if !batch.iter().any(|e| e.revision == entry.revision) {
                continue;
            }
            match &result {
                Ok(()) => {
                    entry.sent = true;
                    entry.error = None;
                }
                Err((message, blocked, server_delay)) => {
                    entry.attempts = entry.attempts.saturating_add(1);
                    entry.retry_at =
                        now.saturating_add(retry_delay(entry.attempts, random).max(*server_delay));
                    entry.server_until = now.saturating_add(*server_delay);
                    entry.blocked = *blocked;
                    entry.error = Some(message.clone());
                }
            }
        }
    }
}
fn retry_delay(attempts: u32, random: u64) -> u64 {
    let ceiling = (30_000_u64.saturating_mul(1 << attempts.saturating_sub(1).min(4))).min(300_000);
    // Full jitter with a small nonzero floor; server deadlines are applied separately.
    1_000 + random % (ceiling - 999)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn outbox_jitter_is_bounded_varies_and_saturates() {
        assert_eq!(retry_delay(1, 0), 1_000);
        assert_eq!(retry_delay(1, 29_000), 30_000);
        assert_ne!(retry_delay(2, 1), retry_delay(2, 10_000));
        for attempt in [1, 2, 3, 10, u32::MAX] {
            for random in [0, 1, 29_000, u64::MAX] {
                assert!((1_000..=300_000).contains(&retry_delay(attempt, random)));
            }
        }
    }
    #[test]
    fn outbox_missing_or_stale_pages_cannot_acknowledge_intentions() {
        let mut queue = ReadOutbox::default();
        queue.enqueue("a", &[json!("one")], true).unwrap();
        let batch = queue.entries.clone();
        queue.finish(&batch, Ok(()), 0, 0);
        queue.observed("a", &[]);
        queue.observed("a", &[json!({"id":"one","read":false})]);
        queue.observed("b", &[json!({"id":"one","read":true})]);
        assert_eq!(queue.entries.len(), 1);
        queue.observed("a", &[json!({"id":"one","read":true})]);
        assert!(queue.entries.is_empty());
    }
}
