//! Exhaustive unread traversal, independent of manually paginated read history.
use super::*;

#[derive(Clone, Default)]
pub(super) struct UnreadScan {
    pub(super) run_id: u64,
    pub(super) required: bool,
    pub(super) complete: bool,
    pub(super) loading: bool,
    pub(super) continuation: Value,
    pub(super) seen: HashSet<String>,
    pub(super) known: HashSet<String>,
    pub(super) error: Option<String>,
    pub(super) retry: RequestState,
}

impl NativeService {
    // Each page releases the account flight: opening/reading an item never waits
    // for the entire unread history, and ordinary history keeps its own cursor.
    pub(super) fn sync_unread(&self, id: &str, generation: u64) {
        let run_id = {
            let mut state = self.state.lock().unwrap();
            let Some(entry) = state.notifications.get_mut(id) else {
                return;
            };
            if !entry.unread.required
                || entry.unread.loading
                || (self.now)() < entry.unread.retry.next_retry_at
            {
                return;
            }
            if entry.unread.complete {
                entry.unread.continuation = Value::Null;
                entry.unread.seen.clear();
            }
            entry.unread.loading = true;
            entry.unread.error = None;
            entry.unread.run_id = entry.unread.run_id.wrapping_add(1);
            entry.unread.run_id
        };
        self.publish();
        let mut new_comment_details = false;
        let mut visited_cursors = HashSet::new();
        loop {
            if self.stopped.load(Ordering::SeqCst) || !self.online() || !self.active(id, generation)
            {
                break;
            }
            let (flight, continuation) = {
                let mut state = self.state.lock().unwrap();
                if let Some(flight) = state.notification_flights.get(id).cloned() {
                    drop(state);
                    let _ = flight.wait();
                    continue;
                }
                if state.mutations.contains(id) {
                    state.refresh_after_mutation.insert(id.into());
                    if let Some(entry) = state.notifications.get_mut(id) {
                        entry.unread.loading = false;
                    }
                    break;
                }
                if state
                    .notification_requests
                    .get(id)
                    .is_some_and(|request| (self.now)() < request.next_retry_at)
                {
                    break;
                }
                let Some(entry) = state.notifications.get(id) else {
                    break;
                };
                if entry.unread.run_id != run_id || !entry.unread.loading {
                    break;
                }
                let continuation = entry.unread.continuation.clone();
                let flight = Arc::new(Flight::default());
                state.notification_flights.insert(id.into(), flight.clone());
                (flight, continuation)
            };
            if has_value(&continuation) {
                visited_cursors.insert(continuation.to_string());
            }
            let result = self
                .store_credentials(id)
                .map_err(provider_error)
                .and_then(|account| {
                    let result = self
                        .providers
                        .unread_notifications(&account, &continuation)?;
                    let result: NotificationFeed =
                        serde_json::from_value(result).map_err(|_| {
                            ProviderError::new("미읽음 알림 응답 형식을 확인하지 못했어요.")
                        })?;
                    if has_value(&result.continuation)
                        && visited_cursors.contains(&result.continuation.to_string())
                    {
                        return Err(ProviderError::new(
                            "미읽음 알림 페이지를 이어서 읽지 못했어요.",
                        ));
                    }
                    Ok((account, result))
                });
            let active = !self.stopped.load(Ordering::SeqCst)
                && self.online()
                && self.active(id, generation);
            let mut done = true;
            {
                let mut state = self.state.lock().unwrap();
                if active && *state.generations.get(id).unwrap_or(&0) == generation {
                    if let Some(entry) = state.notifications.get_mut(id) {
                        match result {
                            Ok((account, mut page)) => {
                                preserve_comment_bodies(
                                    &account,
                                    &entry.feed.items,
                                    &mut page.items,
                                );
                                for item in page.items {
                                    let item_id = text(&item, "id").to_owned();
                                    entry.unread.seen.insert(item_id.clone());
                                    if let Some(existing) = entry
                                        .feed
                                        .items
                                        .iter_mut()
                                        .find(|old| old["id"] == item["id"])
                                    {
                                        *existing = item;
                                    } else {
                                        new_comment_details |=
                                            crate::notification_model::comment_reference(
                                                &item,
                                                text(&account, "siteHostname"),
                                            )
                                            .is_some();
                                        entry.feed.items.push(item);
                                    }
                                }
                                entry.unread.continuation = page.continuation;
                                done = !has_value(&entry.unread.continuation);
                                if done {
                                    // Only a completed scan can reconcile remote reads.
                                    for item in &mut entry.feed.items {
                                        let item_id = text(item, "id");
                                        if entry.unread.known.contains(item_id)
                                            && !entry.unread.seen.contains(item_id)
                                        {
                                            item["read"] = json!(true);
                                        }
                                    }
                                    entry.unread.known = entry.unread.seen.clone();
                                    entry.unread.complete = true;
                                }
                                entry.unread.retry.reset();
                            }
                            Err(cause) => {
                                entry.unread.retry.fail((self.now)(), &cause);
                                // Pending offsets can move while a failed request backs off.
                                entry.unread.continuation = Value::Null;
                                entry.unread.seen.clear();
                                if cause.status == Some(429) || cause.retry_after_ms.is_some() {
                                    state
                                        .notification_requests
                                        .entry(id.into())
                                        .or_default()
                                        .fail((self.now)(), &cause);
                                }
                                if let Some(entry) = state.notifications.get_mut(id) {
                                    entry.unread.complete = false;
                                    entry.unread.error = Some(cause.message);
                                }
                            }
                        }
                    }
                }
                state.notification_flights.remove(id);
            }
            flight.finish(Ok(Value::Null));
            self.publish();
            if done || !active {
                break;
            }
            std::thread::yield_now();
        }
        if self.active(id, generation) {
            if let Some(entry) = self.state.lock().unwrap().notifications.get_mut(id) {
                if entry.unread.run_id == run_id {
                    entry.unread.loading = false;
                }
            }
            if !self.stopped.load(Ordering::SeqCst) {
                self.publish();
                if new_comment_details {
                    self.hydrate_comment_details(id, generation, true);
                }
            }
        }
    }
}
