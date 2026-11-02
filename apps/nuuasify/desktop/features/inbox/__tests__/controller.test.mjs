import test from "node:test";
import assert from "node:assert/strict";
import { createAppState, createAppStore, currentSnapshot } from "../../../app/store.js";
import { createNotificationController } from "../controller.js";
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const notification = { id: "1", accountId: "a", product: "jira", title: "Ticket", read: false, url: "https://team.atlassian.net/browse/DEMO-1" };
function setup(api) {
  const messages = [], store = createAppStore(createAppState());
  store.applyServerSnapshot({ accounts: [{ id: "a" }], notifications: [notification] });
  return { store, messages, controller: createNotificationController({ api, store, notify: message => messages.push(message) }) };
}
const shownRead = (store, id = "1") => currentSnapshot(store.getState()).notifications.find(item => item.id === id).read;
test("Confluence opens history or the original page and applies the existing read-on-open setting", async () => {
  const opened = [], writes = [];
  const { store, controller } = setup({
    openExternal: async url => { opened.push(url); },
    markRead: async (account, ids, read) => { writes.push([account, ids, read]); return store.getState().live; },
  });
  const item = { ...notification, product: "confluence", title: "Writer 님이 페이지를 업데이트했습니다",
    url: "https://team.atlassian.net/wiki/spaces/OBT/pages/123/Example" };
  store.applyServerSnapshot({ notifications: [item], settings: { markAsReadOnOpen: true } });
  await controller.open("a", "1");
  await controller.open("a", "1", { original: true });
  assert.deepEqual(opened, ["https://team.atlassian.net/wiki/spaces/OBT/history/123/Example", item.url]);
  assert.deepEqual(writes, [["a", ["1"], true], ["a", ["1"], true]]);
  assert.equal(store.getState().live.notifications[0].url, item.url);
  store.applyServerSnapshot({ settings: { markAsReadOnOpen: false } });
  await controller.open("a", "1");
  assert.equal(writes.length, 2);
});
test("read is shown before the server replies and a failed write restores the server state", async () => {
  const pending = deferred();
  const { store, messages, controller } = setup({ markRead: () => pending.promise });
  const request = controller.toggleRead("a", "1");
  assert.equal(shownRead(store), true);
  store.applyServerSnapshot({ notifications: [notification] });
  assert.equal(shownRead(store), true);
  pending.reject(new Error("write failed")); await request;
  assert.equal(shownRead(store), false);
  assert.deepEqual(messages, ["write failed"]);
});
test("reads clicked while another is pending are queued instead of dropped", async () => {
  const first = deferred(), calls = [];
  const { store, controller } = setup({ markRead: (account, ids, read) => { calls.push([ids, read]); return calls.length === 1 ? first.promise : store.getState().live; } });
  store.applyServerSnapshot({ notifications: [notification, { ...notification, id: "2" }] });
  const one = controller.toggleRead("a", "1"), two = controller.toggleRead("a", "2"), back = controller.toggleRead("a", "1");
  assert.equal(shownRead(store, "1"), false); assert.equal(shownRead(store, "2"), true);
  await new Promise(resolve => setTimeout(resolve));
  assert.equal(calls.length, 1);
  first.resolve({ notifications: [{ ...notification, read: true }, { ...notification, id: "2" }] });
  await Promise.all([one, two, back]);
  assert.deepEqual(calls, [[["1"], true], [["2"], true], [["1"], false]]);
  assert.equal(store.getState().pendingReads.size, 0);
});
test("read responses for a disconnected account cannot restore it", async () => {
  const pending = deferred();
  const { store, controller } = setup({ markRead: () => pending.promise });
  const request = controller.markRead("a", ["1"], true);
  store.applyServerSnapshot({ accounts: [], notifications: [] });
  pending.resolve({ accounts: [{ id: "a" }], notifications: [{ ...notification, read: true }] });
  await request; assert.equal(store.getState().live.accounts.length, 0);
});
test("opening a failed link never marks it read; demo mutations never call the server", async () => {
  let writes = 0;
  const { store, controller } = setup({ openExternal: async () => { throw new Error("no link"); }, markRead: () => { writes++; } });
  await controller.open("a", "1"); assert.equal(writes, 0);
  store.update({ demo: store.getState().live });
  await controller.toggleRead("a", "1");
  assert.equal(store.getState().demo.notifications[0].read, true);
  assert.equal(store.getState().live.notifications[0].read, false);
  assert.equal(writes, 0);
});

test("opening across account removal cannot start a read mutation for the removed account", async () => {
  const opening = deferred(); let writes = 0;
  const { store, controller } = setup({ openExternal: () => opening.promise, markRead: () => { writes++; } });
  const request = controller.open("a", "1");
  store.applyServerSnapshot({ accounts: [], notifications: [] });
  opening.resolve(); await request;
  assert.equal(writes, 0);
});

test("mark all includes unread notifications hidden by search and product filters", async () => {
  const calls = [];
  const { store, controller } = setup({ markRead: async (account, ids) => {
    calls.push([account, ids]);
    const snapshot = store.getState().live;
    return { ...snapshot, notifications: snapshot.notifications.map(item => item.accountId === account && ids.includes(item.id) ? { ...item, read: true } : item) };
  } });
  store.applyServerSnapshot({ accounts: [{ id: "a" }, { id: "b" }], notifications: [notification, { ...notification, accountId: "b", id: "2", product: "gitlab" }, { ...notification, id: "3", read: true }] });
  store.update({ query: "no matches", products: ["jira"] });
  await controller.markAllRead();
  assert.deepEqual(calls, [["a", ["1"]], ["b", ["2"]]]);
  assert.equal(store.getState().markAllBusy, false);
  assert.ok(store.getState().live.notifications.every(item => item.read));
});

test("mark all prevents duplicate submissions and clears busy on failure", async () => {
  const pending = deferred();
  const calls = [];
  const { store, controller } = setup({ markRead: (...args) => { calls.push(args); return pending.promise; } });
  const first = controller.markAllRead();
  assert.equal(store.getState().markAllBusy, true);
  await controller.markAllRead();
  assert.equal(calls.length, 1);
  pending.reject(new Error("read failed"));
  await first;
  assert.equal(store.getState().markAllBusy, false);
  assert.equal(store.getState().live.notifications[0].read, false);
});

test('historical bulk reads are chunked without changing filters', async()=>{
  const batches=[];
  const {store,controller}=setup({markRead:async(_account,ids)=>{batches.push(ids.length);return store.getState().live;}});
  store.update({query:'keep',products:['jira']});
  await controller.markRead('a',Array.from({length:1200},(_,i)=>String(i)),true);
  assert.deepEqual(batches,[1000,200]);assert.equal(store.getState().query,'keep');
});
test('older failures stay inline and late replies cannot restore removed accounts',async()=>{
  const pending=deferred();const {store,controller}=setup({loadOlder:()=>pending.promise});
  const task=controller.loadOlder('a');store.applyServerSnapshot({accounts:[],notifications:[]});
  pending.resolve({accounts:[{id:'a'}],notifications:[notification]});await task;
  assert.equal(store.getState().live.accounts.length,0);
  const other=setup({loadOlder:async()=>{throw Error('offline');}});
  await other.controller.loadOlder('a');assert.equal(other.store.getState().live.accounts[0].olderError,'offline');
});

for (const firstFails of [false, true]) {
  for (const lastFails of [false, true]) {
    test(`latest read intent survives earlier responses (first fails: ${firstFails}, last fails: ${lastFails})`, async () => {
      const replies = [deferred(), deferred(), deferred()];
      const calls = [];
      const { store, controller, messages } = setup({ markRead: (_account, _ids, read) => {
        calls.push(read);
        return replies[calls.length - 1].promise;
      } });
      const first = controller.toggleRead("a", "1");
      const second = controller.toggleRead("a", "1");
      const last = controller.toggleRead("a", "1");
      assert.equal(shownRead(store), true);
      if (firstFails) replies[0].reject(new Error("first failed"));
      else replies[0].resolve({ notifications: [{ ...notification, read: true }] });
      await first;
      assert.equal(shownRead(store), true);
      assert.equal(store.getState().pendingReads.size, 1);
      replies[1].resolve({ notifications: [notification] });
      await second;
      assert.equal(shownRead(store), true);
      store.applyServerSnapshot({ notifications: [notification] });
      assert.equal(shownRead(store), true);
      if (lastFails) replies[2].reject(new Error("last failed"));
      else replies[2].resolve({ notifications: [{ ...notification, read: true }] });
      await last;
      assert.deepEqual(calls, [true, false, true]);
      assert.equal(shownRead(store), !lastFails);
      assert.equal(store.getState().pendingReads.size, 0);
      assert.deepEqual(messages, [firstFails && "first failed", lastFails && "last failed"].filter(Boolean));
    });
  }
}

test("old account requests cannot clear a reconnected account's latest intent", async () => {
  const replies = [deferred(), deferred()];
  const calls = [];
  const { store, controller } = setup({ markRead: (...args) => { calls.push(args); return replies[calls.length - 1].promise; } });
  const old = controller.markRead("a", ["1"], true);
  await new Promise(resolve => setImmediate(resolve));
  store.applyServerSnapshot({ accounts: [], notifications: [] });
  store.applyServerSnapshot({ accounts: [{ id: "a" }], notifications: [notification] });
  const current = controller.markRead("a", ["1"], true);
  replies[0].resolve({ notifications: [notification] });
  await old;
  assert.equal(shownRead(store), true);
  assert.equal(store.getState().pendingReads.size, 1);
  replies[1].resolve({ notifications: [{ ...notification, read: true }] });
  await current;
  assert.equal(store.getState().pendingReads.size, 0);
  assert.equal(shownRead(store), true);
});


test("background history and original links preserve read-on-open ordering and failed opens never read", async () => {
  const calls = [];
  let fail = false;
  const { store, controller } = setup({
    openExternal: async (...args) => { calls.push(["open", ...args]); if (fail) throw Error("failed"); },
    markRead: async (...args) => { calls.push(["read", ...args]); return store.getState().live; },
  });
  const url = "https://team.atlassian.net/wiki/spaces/OBT/pages/123/Example";
  store.applyServerSnapshot({ notifications: [{ ...notification, product: "confluence", title: "Writer님이 페이지를 업데이트했습니다", url }], settings: { markAsReadOnOpen: true } });
  await controller.open("a", "1", { background: true });
  await controller.open("a", "1", { original: true, background: true });
  assert.deepEqual(calls, [
    ["open", "https://team.atlassian.net/wiki/spaces/OBT/history/123/Example", { background: true }],
    ["read", "a", ["1"], true], ["open", url, { background: true }], ["read", "a", ["1"], true],
  ]);
  fail = true;
  await controller.open("a", "1", { background: true });
  assert.equal(calls.filter(([action]) => action === "read").length, 2);
});
