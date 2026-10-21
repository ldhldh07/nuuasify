"use strict";
const { EventEmitter } = require("node:events");
const WORK_INTERVAL_MS = 120000;

class WorkService extends EventEmitter {
  constructor(store, providers, { notifications = () => [], isOnline = () => true, now = () => Date.now() } = {}) {
    super();
    Object.assign(this, { store, providers, notifications, isOnline, now });
    this.cache = new Map();
    this.inflight = new Map();
    this.requests = new Map();
  }
  snapshot() {
    return {
      loaded: true, online: this.isOnline(),
      accounts: this.store.accounts().map(account => ({
        accountId: account.id, provider: account.provider, name: account.name,
        issues: [], mergeRequests: [], lastSyncAt: null, error: null,
        ...this.cache.get(account.id), loading: this.inflight.has(account.id),
        nextRetryAt: this.requests.get(account.id)?.nextRetryAt || null,
      })),
    };
  }
  publish() { this.emit("change", this.snapshot()); }
  keys() {
    const keys = new Set([...this.cache.values()].flatMap(entry => (entry.issues || []).map(issue => issue.key)));
    for (const item of this.notifications()) {
      if (item.product !== "jira") continue;
      try {
        const match = new URL(item.url).pathname.match(/^\/browse\/([A-Z][A-Z0-9_]*-\d+)\/?$/i);
        if (match) keys.add(match[1].toUpperCase());
      } catch {}
    }
    return [...keys];
  }
  linkContext() {
    const gitlabOrigins = this.store.accounts().filter(account => account.provider === "gitlab").flatMap(account => {
      try { const url = new URL(account.baseUrl); return url.protocol === "https:" ? [url.origin] : []; } catch { return []; }
    });
    const references = [...this.cache.values()].flatMap(entry => (entry.issues || []).flatMap(issue =>
      (issue.mergeRequestLinks || []).map(link => ({ ...link, issueUrl: issue.url, key: issue.key }))));
    return { gitlabOrigins, references };
  }
  retryAt(accountId) { return this.requests.get(accountId)?.nextRetryAt || 0; }
  deferAccount(accountId, cause) {
    const status = this.requests.get(accountId) || {failures:0,lastAttemptAt:null,nextRetryAt:0};
    status.failures++;
    const serverDelay = Number.isFinite(cause.retryAfterMs) ? Math.max(0,cause.retryAfterMs) : 0;
    status.nextRetryAt = this.now() + Math.max(serverDelay,Math.min(60000*2**Math.min(status.failures-1,3),300000));
    this.requests.set(accountId,status);
    return status.nextRetryAt;
  }
  async syncAccount(account, minAgeMs) {
    if (!this.isOnline()) return;
    if (this.inflight.has(account.id)) return this.inflight.get(account.id);
    const status = this.requests.get(account.id) || { failures: 0, nextRetryAt: 0, lastAttemptAt: null };
    this.requests.set(account.id, status);
    if (this.now() < status.nextRetryAt || (status.lastAttemptAt !== null && this.now() - status.lastAttemptAt < minAgeMs)) return;
    const failuresAtStart = status.failures;
    const exists = () => this.store.accounts().some(entry => entry.id === account.id);
    const task = Promise.resolve().then(async () => {
      try {
        const result = await this.providers.work(this.store.credentials(account.id), this.keys(), this.linkContext());
        if (!exists()) return;
        this.cache.set(account.id, { ...result, lastSyncAt: this.now(), error: null });
        if (status.failures === failuresAtStart) {status.failures = 0; status.nextRetryAt = 0;}
      } catch (cause) {
        if (!exists()) return;
        this.deferAccount(account.id, cause);
        this.cache.set(account.id, { ...this.cache.get(account.id), error: cause.message });
      } finally {
        status.lastAttemptAt = this.now(); this.inflight.delete(account.id); this.publish();
      }
    });
    this.inflight.set(account.id, task); this.publish();
    return task;
  }
  async refresh({ minAgeMs = WORK_INTERVAL_MS } = {}) {
    if (this.refreshing) return this.refreshing;
    for (const id of this.cache.keys()) if (!this.store.accounts().some(account => account.id === id)) {
      this.cache.delete(id); this.requests.delete(id);
    }
    this.refreshing = Promise.resolve().then(async () => {
      // Jira first supplies assigned ticket keys even when no notification exists.
      for (const provider of ["atlassian", "gitlab"]) {
        await Promise.all(this.store.accounts().filter(account => account.provider === provider)
          .map(account => this.syncAccount(account, minAgeMs)));
      }
      return this.snapshot();
    });
    try { return await this.refreshing; } finally { this.refreshing = null; }
  }
  start() {
    if (!this.timer) {
      this.timer = setInterval(() => void this.refresh(), WORK_INTERVAL_MS);
      this.timer.unref?.();
    }
  }
  stop() { clearInterval(this.timer); this.timer = null; }
}
module.exports = { WorkService, WORK_INTERVAL_MS };
