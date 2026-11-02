import test from "node:test";
import assert from "node:assert/strict";
import { createAppState, createAppStore } from "../../../app/store.js";
import { createWorkController } from "../controller.js";
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const issue = { key: "DEMO-1", url: "https://team.atlassian.net/browse/DEMO-1", assignedToMe: true, accountId: "a" };
const fixture = { loaded: true, online: true, accounts: [{ accountId: "a", lastSyncAt: 100, issues: [issue] }] };
function setup(api, now = () => 1000) {
  const store = createAppStore(createAppState({ hasBridge: true }));
  store.applyServerSnapshot({ accounts: [{ id: "a" }] });
  store.update({ work: fixture });
  return { store, controller: createWorkController({ api, store, notify() {}, now }) };
}

test("work prefetch and navigation coalesce, honor freshness, and manual refresh bypasses the UI cache", async () => {
  const pending = deferred(); let calls = 0, clock = 1000;
  const { store, controller } = setup({ getWork: () => { calls++; return pending.promise; } }, () => clock);
  const first = controller.load(), second = controller.load();
  await Promise.resolve();
  assert.equal(calls, 1); assert.equal(store.getState().workBusy, true);
  pending.resolve(fixture); await Promise.all([first, second]);
  await controller.load(); assert.equal(calls, 1);
  clock += 120001; await controller.load(); assert.equal(calls, 2);
  await controller.load(true); assert.equal(calls, 3);
});

test("account changes quarantine old work and activity responses without clearing a newer request", async () => {
  const oldWork = deferred(), newWork = deferred(), oldActivity = deferred(); let calls = 0;
  const { store, controller } = setup({ getWork: () => (++calls === 1 ? oldWork.promise : newWork.promise), getTicketContext: () => oldActivity.promise });
  const first = controller.load(), detail = controller.loadTimeline("https://team.atlassian.net:DEMO-1");
  await Promise.resolve();
  store.applyServerSnapshot({ accounts: [{ id: "b" }] });
  const second = controller.load();
  oldWork.resolve(fixture); oldActivity.resolve({ timeline: { items: [] } });
  await Promise.all([first, detail]);
  assert.equal(store.getState().workBusy, true);
  assert.equal(store.getState().work.loaded, false);
  assert.equal(store.getState().timelines.size, 0);
  const current = { ...fixture, accounts: [{ accountId: "b" }] };
  newWork.resolve(current); await second;
  assert.equal(store.getState().work, current);
  assert.equal(store.getState().workBusy, false);
});

test("activity prefetch is deduplicated, failures retain cached data and failed requests can retry", async () => {
  const pending = deferred(); let calls = 0, fail = false;
  const { store, controller } = setup({ getTicketContext: () => { calls++; if (fail) throw new Error("offline"); return pending.promise; } });
  const key = "https://team.atlassian.net:DEMO-1";
  const first = controller.loadTimeline(key), second = controller.loadTimeline(key);
  assert.equal(calls, 1);
  const value = { timeline: { items: [] } }; pending.resolve(value);
  await Promise.all([first, second]);
  await controller.loadTimeline(key); assert.equal(calls, 1);
  fail = true; await controller.loadTimeline(key, true);
  assert.equal(store.getState().timelines.get(key).value, value);
  assert.equal(store.getState().timelines.get(key).error, "offline");
  fail = false; await controller.loadTimeline(key, true);
  assert.equal(store.getState().timelines.get(key).error, "");
});

test("queued work is discarded if its account was removed before the request starts", async () => {
  const { store, controller } = setup({ getWork: () => assert.fail("removed account requested") });
  const request = controller.load();
  store.applyServerSnapshot({ accounts: [] });
  await request;
  assert.equal(store.getState().workBusy, false);
});

test("activity cache evicts older resolved entries while retaining in-flight requests", async () => {
  const { store, controller } = setup({ getTicketContext: async () => ({ timeline: { items: [] } }) });
  store.update({ timelines: new Map(Array.from({ length: 25 }, (_, index) => [`old-${index}`, { loading: index === 0 }])) });
  await controller.loadTimeline("https://team.atlassian.net:DEMO-1");
  assert.equal(store.getState().timelines.size, 25);
  assert.equal(store.getState().timelines.has("old-0"), true);
  assert.equal(store.getState().timelines.has("old-1"), false);
});

test("failed intent prefetch has a cooldown so restored focus cannot create a retry loop", async () => {
  let calls = 0, clock = 1000;
  const { controller } = setup({ getTicketContext: async () => { calls++; throw new Error("offline"); } }, () => clock);
  const key = "https://team.atlassian.net:DEMO-1";
  await controller.loadTimeline(key); await controller.loadTimeline(key);
  assert.equal(calls, 1);
  clock += 10001; await controller.loadTimeline(key);
  assert.equal(calls, 2);
  await controller.loadTimeline(key, true); assert.equal(calls, 3);
});


test("work links forward background intent while demo links stay local", async () => {
  const calls = [];
  const { store, controller } = setup({ openExternal: async (...args) => calls.push(args) });
  await controller.open(issue.url);
  await controller.open(issue.url, { background: true });
  assert.deepEqual(calls, [[issue.url, { background: false }], [issue.url, { background: true }]]);
  store.update({ demo: store.getState().live });
  await controller.open(issue.url, { background: true });
  assert.equal(calls.length, 2);
});
