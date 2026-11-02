"use strict";

const { EventEmitter } = require("node:events");
const { validateAccount } = require("./account-input.cjs");
const { createNotificationFormatter } = require("./notification-rules.cjs");

const POLL_INTERVAL_MS = 30000;
const OPEN_REFRESH_MIN_AGE_MS = 10000;
const MAX_ERROR_BACKOFF_MS = 300000;

function visibleActivities(items, accounts, settings) {
  if (settings.hideOwnActivity === false) return items;
  const accountById = new Map(accounts.map(account => [account.id, account]));
  return items.filter(item => {
    const account = accountById.get(item.accountId);
    return !item.actorId || !account?.userId || item.actorId !== String(account.userId);
  });
}

class NotificationService extends EventEmitter {
  constructor(store, providers, { now = () => Date.now() } = {}) {
    super();
    this.store = store;
    this.providers = providers;
    this.now = now;
    this.cache = new Map();
    this.inflight = new Map();
    this.mutations = new Set();
    this.refreshAfterMutation = new Set();
    this.requestState = new Map();
    this.online = true;
    this.formatNotifications = createNotificationFormatter();
  }

  snapshot() {
    const accounts = this.store.accounts();
    const settings = this.store.settings();
    return {
      accounts: accounts.map((account) => ({
        ...account,
        syncing: this.inflight.has(account.id),
        lastSyncAt: this.cache.get(account.id)?.lastSyncAt || null,
        error: this.cache.get(account.id)?.error || null,
        truncated: this.cache.get(account.id)?.truncated || false,
        hasOlder: Boolean(this.cache.get(account.id)?.continuation),
        loadingOlder: Boolean(this.cache.get(account.id)?.loadingOlder),
        olderError: this.cache.get(account.id)?.olderError || null,
        nextRetryAt: this.requestState.get(account.id)?.nextRetryAt || null,
      })),
      notifications: this.formatNotifications(visibleActivities([...this.cache.values()]
        .flatMap((entry) => entry.items || []), accounts, settings), settings.notificationRules)
        .sort(
          (left, right) => new Date(right.timestamp) - new Date(left.timestamp),
        ),
      settings,
      online: this.online,
    };
  }

  publish() {
    this.emit("change", this.snapshot());
  }

  async addAccount(input) {
    const account = validateAccount(input);
    const profile = await this.providers.profile(account);
    const id = this.store.add(account, profile);
    this.publish();
    await this.syncAccount(id);
    return this.snapshot();
  }

  removeAccount(id) {
    this.store.remove(id);
    this.cache.delete(id);
    this.requestState.delete(id);
    this.refreshAfterMutation.delete(id);
    this.publish();
    return this.snapshot();
  }

  updateSettings(patch) {
    this.store.updateSettings(patch);
    this.publish();
    return this.snapshot();
  }

  notificationOptions(continuation = null) {
    const rules = this.store.settings().notificationRules;
    return { continuation, includeCommentDetails: rules === undefined || rules.some(rule => rule.enabled !== false) };
  }

  async readNotifications(account, continuation = null, previousItems = []) {
    const options = this.notificationOptions(continuation);
    const enrichComments = account.provider === "atlassian" && options.includeCommentDetails
      && typeof this.providers.enrichNotificationComments === "function";
    const result = await this.providers.notifications(account, {
      ...options, includeCommentDetails: options.includeCommentDetails && !enrichComments,
    });
    // Fresh comments get the bounded read budget first. Older duplicates keep local read state.
    const merged = new Map(result.items.map(item => [item.id, item]));
    for (const item of previousItems) if (continuation || !merged.has(item.id)) merged.set(item.id, item);
    const items = [...merged.values()];
    return { ...result, items: enrichComments ? await this.providers.enrichNotificationComments(account, items) : items };
  }

  requestStatus(id) {
    if (!this.requestState.has(id))
      this.requestState.set(id, {
        lastAttemptAt: null,
        failures: 0,
        nextRetryAt: 0,
        rateLimited: false,
        retryAfterUntil: 0,
      });
    return this.requestState.get(id);
  }

  recordFailure(id, cause) {
    const status = this.requestStatus(id);
    status.failures++;
    const backoff = Math.min(
      POLL_INTERVAL_MS * 2 ** Math.min(status.failures, 4),
      MAX_ERROR_BACKOFF_MS,
    );
    const serverDelay = Number.isFinite(cause.retryAfterMs)
      ? Math.max(0, cause.retryAfterMs)
      : 0;
    status.nextRetryAt = this.now() + Math.max(backoff, serverDelay);
    status.rateLimited = cause.status === 429;
    status.retryAfterUntil = this.now() + serverDelay;
  }

  async retryAccount(id) {
    if (typeof id !== "string" || !this.store.accounts().some(account => account.id === id))
      throw new Error("연결된 계정을 확인해 주세요.");
    if (!this.online) throw new Error("오프라인이에요. 연결 후 다시 시도해 주세요.");
    const status = this.requestStatus(id);
    if ((status.rateLimited && this.now() < status.nextRetryAt) || this.now() < status.retryAfterUntil)
      throw new Error("서버에서 재시도 대기를 요청했어요. 잠시 후 다시 시도해 주세요.");
    status.nextRetryAt = 0;
    await this.syncAccount(id);
    return this.snapshot();
  }

  async syncAccount(id, { minAgeMs = 0 } = {}) {
    if (this.inflight.has(id)) return this.inflight.get(id);
    if (!this.online) return;
    const status = this.requestStatus(id);
    if (this.now() < status.nextRetryAt) return;
    if (
      status.lastAttemptAt !== null &&
      this.now() - status.lastAttemptAt < minAgeMs
    )
      return;
    if (this.mutations.has(id)) {
      this.refreshAfterMutation.add(id);
      return;
    }
    status.lastAttemptAt = this.now();
    const task = Promise.resolve().then(async () => {
      try {
        const account = this.store.credentials(id);
        const previous = this.cache.get(id);
        const profileDue =
          !previous?.profileAt || this.now() - previous.profileAt >= 3600000;
        const result = await this.readNotifications(account, null, previous?.historyLoaded ? previous.items : []);
        const profile = profileDue
          ? await this.providers.profile(account)
          : null;
        if (!this.store.accounts().some((entry) => entry.id === id)) return;
        if (profile) this.store.updateProfile(id, profile);
        const seen = new Set(previous?.items?.map((entry) => entry.id) || []);
        this.cache.set(id, {
          ...result,
          ...(previous?.historyLoaded ? {
            historyLoaded: true, continuation: previous.continuation, truncated: Boolean(previous.continuation),
            olderError: previous.olderError || null,
          } : {}),
          lastSyncAt: this.now(),
          profileAt: profileDue ? this.now() : previous.profileAt,
          error: null,
        });
        status.failures = 0;
        status.nextRetryAt = 0;
        status.rateLimited = false;
        if (previous?.lastSyncAt) {
          const fresh = visibleActivities(result.items.filter(
            (item) => !item.read && !seen.has(item.id),
          ), this.store.accounts(), this.store.settings());
          const displayed = this.formatNotifications(fresh, this.store.settings().notificationRules);
          if (displayed.length) this.emit("new-notifications", displayed);
        }
      } catch (cause) {
        if (this.store.accounts().some((entry) => entry.id === id)) {
          this.recordFailure(id, cause);
          this.cache.set(id, { ...this.cache.get(id), error: cause.message });
        }
      } finally {
        status.lastAttemptAt = this.now();
        this.inflight.delete(id);
        this.publish();
      }
    });
    this.inflight.set(id, task);
    this.publish();
    return task;
  }

  async loadOlder(id) {
    if (typeof id !== "string" || !this.store.accounts().some(account => account.id === id)) throw new Error("연결된 계정을 확인해 주세요.");
    if (this.cache.get(id)?.loadingOlder) return this.inflight.get(id);
    await this.inflight.get(id);
    // Recheck after awaiting: another caller may already have started this page.
    if (this.cache.get(id)?.loadingOlder) return this.inflight.get(id);
    const previous = this.cache.get(id);
    if (!previous?.continuation) return this.snapshot();
    if (!this.online) throw new Error("오프라인이에요. 연결 후 다시 시도해 주세요.");
    if (this.mutations.has(id)) throw new Error("읽음 처리가 끝난 뒤 다시 시도해 주세요.");
    if (this.now() < this.requestStatus(id).nextRetryAt) throw new Error("서버 재시도를 기다리는 중이에요. 잠시 후 다시 시도해 주세요.");
    const account = this.store.credentials(id);
    previous.loadingOlder = true;
    previous.olderError = null;
    const task = Promise.resolve().then(async () => {
      try {
        const result = await this.readNotifications(account, previous.continuation, previous.items);
        if (this.cache.get(id) !== previous) return;
        this.cache.set(id, { ...previous, items: result.items,
          continuation: result.continuation, truncated: Boolean(result.continuation), historyLoaded: true, loadingOlder: false, olderError: null });
        const status = this.requestStatus(id);
        status.failures = 0; status.nextRetryAt = 0; status.rateLimited = false;
      } catch (cause) {
        if (this.cache.get(id) === previous) {
          previous.olderError = cause.message;
          this.recordFailure(id, cause);
        }
      } finally {
        if (this.cache.get(id)) this.cache.get(id).loadingOlder = false;
        this.inflight.delete(id);
        this.publish();
      }
      return this.snapshot();
    });
    this.inflight.set(id, task);
    this.publish();
    return task;
  }

  async refresh(options) {
    await Promise.all(
      this.store
        .accounts()
        .map((account) => this.syncAccount(account.id, options)),
    );
    return this.snapshot();
  }

  refreshOnOpen() {
    return this.refresh({ minAgeMs: OPEN_REFRESH_MIN_AGE_MS });
  }

  async markRead(accountId, ids, read = true) {
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 1000 ||
      typeof read !== "boolean"
    )
      throw new Error("올바르지 않은 읽음 요청이에요.");
    const account = this.store.credentials(accountId);
    await this.inflight.get(accountId);
    const status = this.requestState.get(accountId);
    if (status?.rateLimited && this.now() < status.nextRetryAt)
      throw new Error(
        "서버 요청 제한으로 기다리는 중이에요. 잠시 후 다시 시도해 주세요.",
      );
    if (this.mutations.has(accountId))
      throw new Error("이전 읽음 처리가 끝난 뒤 다시 시도해 주세요.");
    const cache = this.cache.get(accountId);
    const selection = new Set(ids);
    const selected =
      cache?.items?.filter((item) => selection.has(item.id)) || [];
    if (selected.length !== selection.size)
      throw new Error(
        "현재 목록에서 알림을 찾을 수 없어요. 새로고침해 주세요.",
      );
    const before = cache.items;
    this.mutations.add(accountId);
    cache.items = before.map((item) =>
      selection.has(item.id) ? { ...item, read } : item,
    );
    this.publish();
    let failure = null;
    try {
      await this.providers.markRead(account, [...selection], read);
      // Moving a GitLab todo shifts offset pages. Rescan and dedupe to avoid skipping rows.
      if (account.provider === "gitlab" && cache.continuation) cache.continuation = { pending: 1, done: 1 };
    } catch (cause) {
      if (this.cache.get(accountId) === cache) cache.items = before;
      if (
        cause.status === 429 &&
        this.store.accounts().some((entry) => entry.id === accountId)
      ) {
        this.recordFailure(accountId, cause);
        cache.error = cause.message;
      }
      failure = cause;
    } finally {
      this.mutations.delete(accountId);
      this.publish();
      if (!failure && this.refreshAfterMutation.delete(accountId))
        void this.syncAccount(accountId);
    }
    if (failure) await this.reconcileFailedRead(accountId, selection, read, failure);
    return this.snapshot();
  }

  /** 서버에서 이미 읽음이거나 사라진 알림은 읽음 요청이 거부될 수 있다.
   * 목록을 다시 받아 원하는 상태가 이미 반영됐으면 실패로 보지 않는다. */
  async reconcileFailedRead(accountId, selection, read, failure) {
    this.refreshAfterMutation.delete(accountId);
    if (failure.status === 429) throw failure;
    await this.syncAccount(accountId);
    const items = this.cache.get(accountId)?.items || [];
    const pending = items.filter(item => selection.has(item.id) && item.read !== read);
    if (pending.length) throw failure;
  }

  setOnline(online) {
    this.online = online;
    this.publish();
    if (online) return this.refresh();
  }

  start() {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), POLL_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }
}

module.exports = { NotificationService };
