"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { NotificationService } = require("../notification-service.cjs");

function fixture() {
  let accounts = [{ id: "a", provider: "gitlab", name: "Person" }];
  let settings = { unreadOnly: true };
  const store = {
    accounts: () => accounts.map((item) => ({ ...item })),
    credentials: (id) => {
      const account = accounts.find((item) => item.id === id);
      if (!account) throw new Error("removed");
      return { ...account, token: "not-for-renderer" };
    },
    remove: (id) => {
      accounts = accounts.filter((item) => item.id !== id);
    },
    updateProfile: () => {},
    settings: () => settings,
    updateSettings: (patch) => {
      settings = { ...settings, ...patch };
    },
  };
  const providers = {
    profile: async () => ({ userId: "u", name: "Person" }),
    notifications: async () => ({
      items: [
        {
          id: "1",
          accountId: "a",
          read: false,
          timestamp: "2026-01-01T00:00:00Z",
        },
      ],
    }),
    markRead: async () => {},
  };
  return { store, providers };
}
test("simultaneous refreshes are coalesced; tokens do not reach state", async () => {
  const { store, providers } = fixture();
  let requests = 0;
  const original = providers.notifications;
  providers.notifications = async (...args) => {
    requests++;
    return original(...args);
  };
  const service = new NotificationService(store, providers);
  await Promise.all([service.refresh(), service.refresh()]);
  assert.equal(requests, 1);
  assert.equal(service.snapshot().notifications.length, 1);
  assert.ok(!JSON.stringify(service.snapshot()).includes("not-for-renderer"));
  assert.equal(service.snapshot().accounts[0].syncing, false);
});
test("removing an account during refresh cannot restore its cached notifications", async () => {
  const { store, providers } = fixture();
  let finish;
  providers.notifications = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const service = new NotificationService(store, providers);
  const refreshing = service.refresh();
  await Promise.resolve();
  service.removeAccount("a");
  finish({ items: [{ id: "1", accountId: "a", read: false }] });
  await refreshing;
  assert.deepEqual(service.snapshot().accounts, []);
  assert.deepEqual(service.snapshot().notifications, []);
});
test("read failures roll back the optimistic state and remain actionable", async () => {
  const { store, providers } = fixture();
  providers.markRead = async () => {
    throw new Error("write denied");
  };
  const service = new NotificationService(store, providers);
  await service.refresh();
  await assert.rejects(service.markRead("a", ["1"], true), /write denied/);
  assert.equal(service.snapshot().notifications[0].read, false);
});
test("a rejected read resolves quietly when the server already shows it read or removed", async () => {
  for (const serverItems of [[{ id: "1", accountId: "a", read: true, timestamp: "2026-01-01T00:00:00Z" }], []]) {
    const { store, providers } = fixture();
    const service = new NotificationService(store, providers);
    await service.refresh();
    let syncs = 0;
    providers.markRead = async () => { throw new Error("write denied"); };
    providers.notifications = async () => { syncs++; return { items: serverItems }; };
    await service.markRead("a", ["1"], true);
    assert.equal(syncs, 1);
    assert.deepEqual(service.snapshot().notifications.map(item => item.read), serverItems.map(() => true));
  }
});
test("rate-limited reads fail without an extra refresh", async () => {
  const { store, providers } = fixture();
  const service = new NotificationService(store, providers);
  await service.refresh();
  let syncs = 0;
  providers.notifications = async () => { syncs++; return { items: [] }; };
  providers.markRead = async () => { throw Object.assign(new Error("rate limited"), { status: 429 }); };
  await assert.rejects(service.markRead("a", ["1"], true), /rate limited/);
  assert.equal(syncs, 0);
});
test("refresh failures retain previous items and the last successful timestamp", async () => {
  const { store, providers } = fixture();
  const service = new NotificationService(store, providers, {
    now: () => 1234,
  });
  await service.refresh();
  providers.notifications = async () => {
    throw new Error("offline");
  };
  await service.refresh();
  const state = service.snapshot();
  assert.equal(state.notifications.length, 1);
  assert.equal(state.accounts[0].lastSyncAt, 1234);
  assert.equal(state.accounts[0].error, "offline");
});
test("background polls skip offline accounts and profiles refresh hourly", async () => {
  const { store, providers } = fixture();
  let now = 100,
    profiles = 0;
  providers.profile = async () => {
    profiles++;
    return { userId: "u", name: "Person" };
  };
  const service = new NotificationService(store, providers, { now: () => now });
  await service.refresh();
  await service.refresh();
  assert.equal(profiles, 1);
  now += 3600001;
  await service.refresh();
  assert.equal(profiles, 2);
  service.setOnline(false);
  await service.refresh();
  assert.equal(profiles, 2);
});

test("polls every 30 seconds and repeated start does not install extra timers", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const { store, providers } = fixture();
  let requests = 0;
  const original = providers.notifications;
  providers.notifications = async (...args) => {
    requests++;
    return original(...args);
  };
  const service = new NotificationService(store, providers);
  try {
    service.start();
    service.start();
    await service.refresh();
    assert.equal(requests, 1);
    context.mock.timers.tick(29999);
    await Promise.resolve();
    assert.equal(requests, 1);
    context.mock.timers.tick(1);
    await service.refresh();
    assert.equal(requests, 2);
    service.stop();
    context.mock.timers.tick(60000);
    await Promise.resolve();
    assert.equal(requests, 2);
  } finally {
    service.stop();
  }
});

test("opening refreshes stale data, skips the last 10 seconds, and coalesces inflight requests", async () => {
  const { store, providers } = fixture();
  let now = 1000,
    requests = 0;
  const original = providers.notifications;
  providers.notifications = async (...args) => {
    requests++;
    return original(...args);
  };
  const service = new NotificationService(store, providers, { now: () => now });
  await service.refresh();
  now += 9999;
  await service.refreshOnOpen();
  assert.equal(requests, 1);
  now++;
  await Promise.all([
    service.refreshOnOpen(),
    service.refreshOnOpen(),
    service.refresh(),
  ]);
  assert.equal(requests, 2);
  now += 20000;
  providers.notifications = async (...args) => {
    requests++;
    now += 15000; // Slow requests also get a cooldown after completion.
    return original(...args);
  };
  await service.refreshOnOpen();
  await service.refreshOnOpen();
  assert.equal(requests, 3);
});

test("server Retry-After survives manual, open and online triggers; success restores normal polling", async () => {
  const { store, providers } = fixture();
  let now = 1000,
    requests = 0,
    limited = true;
  const original = providers.notifications;
  providers.notifications = async (...args) => {
    requests++;
    if (limited)
      throw Object.assign(new Error("rate limited"), {
        status: 429,
        retryAfterMs: 90000,
      });
    return original(...args);
  };
  const service = new NotificationService(store, providers, { now: () => now });
  await service.refresh();
  assert.equal(service.snapshot().accounts[0].nextRetryAt, 91000);
  now += 89999;
  await service.refresh();
  await service.refreshOnOpen();
  await service.setOnline(true);
  assert.equal(requests, 1);
  limited = false;
  now++;
  await service.refresh();
  assert.equal(requests, 2);
  assert.equal(service.snapshot().accounts[0].nextRetryAt, null);
  assert.equal(service.snapshot().accounts[0].error, null);
  now += 30000;
  await service.refresh();
  assert.equal(requests, 3);
});

test("repeated errors back off to five minutes, retain cached data and reset after recovery", async () => {
  const { store, providers } = fixture();
  let now = 1000,
    failing = false;
  const original = providers.notifications;
  providers.notifications = async (...args) => {
    if (failing) throw new Error("temporarily offline");
    return original(...args);
  };
  const service = new NotificationService(store, providers, { now: () => now });
  await service.refresh();
  failing = true;
  for (const delay of [60000, 120000, 240000, 300000, 300000]) {
    await service.refresh();
    const state = service.snapshot();
    assert.equal(state.accounts[0].nextRetryAt, now + delay);
    assert.equal(state.accounts[0].lastSyncAt, 1000);
    assert.equal(state.notifications.length, 1);
    now += delay;
  }
  failing = false;
  await service.refresh();
  failing = true;
  await service.refresh();
  assert.equal(service.snapshot().accounts[0].nextRetryAt, now + 60000);
});

test("one account being rate limited does not delay another account", async () => {
  const { store, providers } = fixture();
  const accounts = store.accounts;
  const credentials = store.credentials;
  store.accounts = () => [
    ...accounts(),
    { id: "b", provider: "gitlab", name: "Other" },
  ];
  store.credentials = (id) =>
    id === "b" ? { id, provider: "gitlab" } : credentials(id);
  let now = 1000;
  const requests = { a: 0, b: 0 };
  providers.notifications = async (account) => {
    requests[account.id]++;
    if (account.id === "a")
      throw Object.assign(new Error("rate limited"), {
        status: 429,
        retryAfterMs: 90000,
      });
    return { items: [] };
  };
  const service = new NotificationService(store, providers, { now: () => now });
  await service.refresh();
  now += 30000;
  await service.refresh();
  assert.deepEqual(requests, { a: 1, b: 2 });
});

test("write throttling rolls back read state and blocks further requests until the cooldown", async () => {
  const { store, providers } = fixture();
  let now = 1000,
    writes = 0;
  providers.markRead = async () => {
    writes++;
    throw Object.assign(new Error("rate limited"), {
      status: 429,
      retryAfterMs: 120000,
    });
  };
  const service = new NotificationService(store, providers, { now: () => now });
  await service.refresh();
  await assert.rejects(service.markRead("a", ["1"], true), /rate limited/);
  assert.equal(service.snapshot().notifications[0].read, false);
  assert.equal(service.snapshot().accounts[0].nextRetryAt, now + 120000);
  await assert.rejects(service.markRead("a", ["1"], true), /서버 요청 제한/);
  assert.equal(writes, 1);
  await service.refresh();
  now += 120000;
  providers.markRead = async () => {
    writes++;
  };
  await service.markRead("a", ["1"], true);
  assert.equal(writes, 2);
});

test('older pages coalesce, preserve read entries, survive refresh and never emit new arrivals', async()=>{
  const {store,providers}=fixture(); const service=new NotificationService(store,providers);
  const item=(id,read=false)=>({id,accountId:'a',read,timestamp:'2026-01-01T00:00:00Z'});
  providers.notifications=async()=>({items:[item('1',true)],continuation:{pending:6},truncated:true});
  await service.refresh();
  const arrivals=[];service.on('new-notifications',items=>arrivals.push(...items));
  let resolve,calls=0;
  providers.notifications=(_,options)=>{calls++;assert.deepEqual(options.continuation,{pending:6});return new Promise(yes=>resolve=yes);};
  const a=service.loadOlder('a'),b=service.loadOlder('a');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);assert.equal(service.snapshot().accounts[0].loadingOlder,true);
  resolve({items:[item('1'),item('old')],continuation:null});await Promise.all([a,b]);
  assert.equal(service.snapshot().notifications.find(item=>item.id==='1').read,true);
  assert.equal(service.snapshot().notifications.length,2);assert.equal(arrivals.length,0);
  providers.notifications=async()=>({items:[item('1',true)],continuation:{pending:6},truncated:true});
  await service.refresh();
  assert.equal(service.snapshot().notifications.length,2);assert.equal(service.snapshot().accounts[0].hasOlder,false);
});
test('older errors keep cursor/data, respect backoff, and removed accounts cannot reappear',async()=>{
  const {store,providers}=fixture();let clock=1000;
  const service=new NotificationService(store,providers,{now:()=>clock});
  providers.notifications=async()=>({items:[],continuation:{after:'next'},truncated:true});await service.refresh();
  providers.notifications=async()=>{throw Object.assign(Error('limited'),{status:429,retryAfterMs:90000});};
  await service.loadOlder('a');
  assert.equal(service.snapshot().accounts[0].olderError,'limited');assert.equal(service.snapshot().accounts[0].error,null);
  await assert.rejects(service.loadOlder('a'),/기다리는/);clock+=90001;
  let resolve;providers.notifications=()=>new Promise(yes=>resolve=yes);
  const pending=service.loadOlder('a');await new Promise(resolve=>setImmediate(resolve));
  service.removeAccount('a');resolve({items:[{id:'old',accountId:'a'}]});await pending;
  assert.equal(service.snapshot().notifications.length,0);assert.equal(service.snapshot().accounts.length,0);
});

test("own activity is hidden by account ID without mutating cached items or remote read state", async () => {
  const { store, providers } = fixture();
  store.accounts = () => [{ id: "a", userId: "self", name: "Same name" }, { id: "b", userId: "other-account" }];
  const items = [
    { id: "self", accountId: "a", actorId: "self", read: false },
    { id: "namesake", accountId: "a", actorId: "other", actorName: "Same name", read: false },
    { id: "unknown", accountId: "a", actorName: "Same name", read: false },
    { id: "mention", accountId: "a", actorId: "other", eventType: "mention", read: false },
    { id: "other-account", accountId: "b", actorId: "self", read: false },
  ];
  const service = new NotificationService(store, providers);
  service.cache.set("a", { items });
  let remoteChanges = 0;
  providers.markRead = async () => { remoteChanges++; };
  assert.deepEqual(service.snapshot().notifications.map(item => item.id), ["namesake", "unknown", "mention", "other-account"]);
  assert.equal(service.cache.get("a").items, items);
  assert.equal(items[0].read, false);
  service.updateSettings({ hideOwnActivity: false });
  assert.equal(service.snapshot().notifications.length, 5);
  service.updateSettings({ hideOwnActivity: true });
  assert.equal(service.snapshot().notifications.length, 4);
  assert.equal(remoteChanges, 0);
});

test("own arrivals do not emit desktop/inbox arrival events; other people's mentions still do", async () => {
  const { store, providers } = fixture();
  store.accounts = () => [{ id: "a", provider: "gitlab", userId: "self" }];
  let items = [];
  providers.notifications = async () => ({ items });
  const service = new NotificationService(store, providers);
  const events = [];
  service.on("new-notifications", items => events.push(items));
  await service.refresh();
  items = [{ id: "own", accountId: "a", actorId: "self", read: false }];
  await service.refresh();
  assert.equal(events.length, 0);
  items = [...items, { id: "mention", accountId: "a", actorId: "other", eventType: "mention", read: false }];
  await service.refresh();
  assert.deepEqual(events.map(items => items.map(item => item.id)), [["mention"]]);
  service.updateSettings({ hideOwnActivity: false });
  items = [...items, { id: "own-enabled", accountId: "a", actorId: "self", read: false }];
  await service.refresh();
  assert.deepEqual(events[1].map(item => item.id), ["own-enabled"]);
});

test("comment display rules apply to snapshots and arrivals while original items remain recoverable", async () => {
  const { store, providers } = fixture();
  let items = [];
  providers.notifications = async () => ({ items });
  const service = new NotificationService(store, providers);
  const arrivals = [];
  service.on("new-notifications", items => arrivals.push(items));
  await service.refresh();
  items = [{ id: "auto", accountId: "a", product: "jira", read: false, title: "댓글", url: "https://team.example/browse/DEMO-1", commentText: "Writer mentioned this issue in a commit of Team / App on branch fix/example:\nfix(app): Title" }];
  await service.refresh();
  assert.match(service.snapshot().notifications[0].title, /커밋에서 이 티켓을 언급/);
  assert.match(arrivals[0][0].title, /커밋에서 이 티켓을 언급/);
  assert.equal(service.cache.get("a").items[0].title, "댓글");
  service.updateSettings({ notificationRules: [] });
  assert.equal(service.snapshot().notifications[0].title, "댓글");
});

test("captured-actor filtering covers snapshots and arrivals without deleting cache; own ID filter stays first", async () => {
  const { store, providers } = fixture();
  store.accounts = () => [{ id: "a", provider: "gitlab", userId: "self" }];
  let items = []; providers.notifications = async () => ({ items });
  const service = new NotificationService(store, providers);
  const arrivals = []; service.on("new-notifications", items => arrivals.push(items));
  const { defaultNotificationRules } = require("../notification-rules.cjs");
  const rules = defaultNotificationRules(); rules[1].actorFilter = { mode: "blocklist", names: ["Writer"] };
  service.updateSettings({ notificationRules: rules });
  await service.refresh();
  const hidden = { id: "hidden", accountId: "a", actorId: "integration", actorName: "Bot", product: "jira", read: false, url: "https://team.example/browse/DEMO-1", commentText: "Writer mentioned this issue in a commit of Team / App:\ntest: Sample" };
  items = [hidden]; await service.refresh();
  assert.deepEqual(service.snapshot().notifications, []); assert.deepEqual(arrivals, []);
  assert.equal(service.cache.get("a").items[0], hidden); assert.equal(hidden.read, false);
  rules[1].actorFilter = { mode: "allowlist", names: ["Writer"] };
  service.updateSettings({ notificationRules: rules });
  assert.equal(service.snapshot().notifications.length, 1);
  items = [...items, { ...hidden, id: "own", actorId: "self" }, { ...hidden, id: "other" }];
  await service.refresh();
  assert.deepEqual(arrivals[0].map(item => item.id), ["other"]);
  assert.deepEqual(service.snapshot().notifications.map(item => item.id), ["hidden", "other"]);
});

test("polls prioritize new comments and finish retained older pages within one shared request budget", async () => {
  const { createProviders } = require("../providers.cjs");
  const { defaultNotificationRules } = require("../notification-rules.cjs");
  const { store, providers } = fixture();
  const account = { id: "a", provider: "atlassian", baseUrl: "https://home.atlassian.com",
    siteCloudId: "cloud", siteHostname: "team.atlassian.net" };
  store.accounts = () => [account];
  store.credentials = () => account;
  const node = id => ({ headNotification: { notificationId: id, readState: "UNREAD",
    timestamp: "2026-01-01T00:00:00Z", content: { type: "jira-issue-comment",
      message: "Integration user commented", actor: { displayName: "Integration user" },
      entity: { title: "Ticket", url: `https://team.atlassian.net/browse/DEMO-1?focusedCommentId=${id}` } } } });
  let reads = 0, newComment = false;
  const requestedComments = [];
  const remote = createProviders(async (url, options) => {
    if (String(url).includes("/comment/")) {
      reads++;
      const id = String(url).match(/\d+$/)[0];
      requestedComments.push(id);
      return new Response(JSON.stringify({ id,
        body: `${id === "21" ? "New writer" : "Writer"} mentioned this issue in a commit of Team / App:\n\nfeat(app): Example` }));
    }
    const after = Number(JSON.parse(options.body).variables.after || 0);
    return new Response(JSON.stringify({ data: { notifications: { notificationFeed: {
      pageInfo: { hasNextPage: after < 10, endCursor: String(after + 1) },
      nodes: after < 10 ? [...(newComment ? [node("21")] : []),
        { headNotification: { notificationId: "recent", readState: "READ",
          content: { message: "Recent", entity: { url: "https://team.atlassian.net/browse/DEMO-2" } } } }]
        : Array.from({ length: 20 }, (_, i) => node(String(i + 1))),
    } } } }));
  });
  Object.assign(providers, { notifications: remote.notifications,
    enrichNotificationComments: remote.enrichNotificationComments });
  const service = new NotificationService(store, providers);
  const arrivals = [];
  service.on("new-notifications", items => arrivals.push(...items));
  await service.refresh();
  await service.loadOlder("a");
  assert.equal(reads, 8);
  assert.equal(service.snapshot().notifications.filter(item => item.commentRuleId).length, 8);
  const original = service.cache.get("a").items.find(item => item.id === "12");
  await service.markRead("a", ["12"]);
  const rules = defaultNotificationRules();
  rules[1].actorFilter = { mode: "blocklist", names: ["New writer"] };
  service.updateSettings({ notificationRules: rules });
  newComment = true;
  await service.refresh();
  assert.equal(reads, 16);
  assert.equal(requestedComments[8], "21");
  assert.equal(service.snapshot().notifications.some(item => item.id === "21"), false);
  assert.deepEqual(arrivals, []);
  await service.refresh();
  assert.equal(reads, 21);
  assert.equal(service.snapshot().notifications.filter(item => item.commentRuleId).length, 20);
  const formatted = service.snapshot().notifications.find(item => item.id === "12");
  assert.equal(formatted.title, "Writer님이 커밋에서 이 티켓을 언급했습니다");
  assert.equal(formatted.actorName, "Integration user");
  assert.equal(formatted.url, original.url);
  assert.equal(formatted.read, true);
  assert.equal(original.read, false);
  assert.deepEqual(arrivals, []);
  rules[1].actorFilter = { mode: "blocklist", names: ["Writer", "New writer"] };
  service.updateSettings({ notificationRules: rules });
  assert.deepEqual(service.snapshot().notifications.map(item => item.id), ["recent"]);
  assert.equal(service.cache.get("a").items.length, 22);
});

test("enabling comment rules resumes retained older comments without fetching when rules are disabled", async () => {
  const { createJiraCommentDetails } = require("../jira-comment-details.cjs");
  const { defaultNotificationRules } = require("../notification-rules.cjs");
  const { store, providers } = fixture();
  store.accounts = () => [{ id: "a", provider: "atlassian" }];
  store.credentials = () => ({ id: "a", provider: "atlassian", siteCloudId: "cloud", siteHostname: "team.atlassian.net" });
  let reads = 0;
  providers.enrichNotificationComments = createJiraCommentDetails(async () => {
    reads++;
    return { id: "10", body: "Writer mentioned this issue in a commit of Team / App:\nfeat(app): Example" };
  });
  providers.notifications = async (_account, options) => {
    assert.equal(options.includeCommentDetails, false);
    return { items: [], continuation: null };
  };
  const service = new NotificationService(store, providers);
  const original = { id: "old", accountId: "a", product: "jira", read: true, title: "Integration user commented",
    url: "https://team.atlassian.net/browse/DEMO-1?focusedCommentId=10" };
  service.cache.set("a", { items: [original], historyLoaded: true });
  service.updateSettings({ notificationRules: [] });
  await service.refresh();
  assert.equal(reads, 0);
  assert.equal(service.snapshot().notifications[0].title, original.title);
  service.updateSettings({ notificationRules: defaultNotificationRules() });
  await service.refresh();
  assert.equal(reads, 1);
  assert.match(service.snapshot().notifications[0].title, /^Writer님이 커밋/);
  assert.equal(service.snapshot().notifications[0].read, true);
});

test("removing an account while retained comment details load cannot restore its cache", async () => {
  for (const older of [false, true]) {
    const { store, providers } = fixture();
    const credentials = store.credentials;
    store.credentials = id => ({ ...credentials(id), provider: "atlassian" });
    const service = new NotificationService(store, providers);
    let finish;
    providers.enrichNotificationComments = (_account, items) => new Promise(resolve => { finish = () => resolve(items); });
    service.cache.set("a", { items: [], continuation: { after: "older" }, historyLoaded: true });
    const pending = older ? service.loadOlder("a") : service.refresh();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof finish, "function");
    service.removeAccount("a");
    finish();
    await pending;
    assert.deepEqual(service.snapshot().notifications, []);
    assert.equal(service.cache.has("a"), false);
  }
});

test("account retry bypasses ordinary backoff only for its target and coalesces requests", async () => {
  const { store, providers } = fixture();
  const originalAccounts = store.accounts;
  store.accounts = () => [...originalAccounts(), { id: "b", provider: "gitlab" }];
  store.credentials = id => ({ id, provider: "gitlab" });
  providers.notifications = async account => ({ items: [{ id: account.id, accountId: account.id }] });
  const service = new NotificationService(store, providers, { now: () => 100 });
  await service.refresh();
  providers.notifications = async () => { throw Object.assign(new Error("forbidden"), { status: 403 }); };
  await service.syncAccount("a");
  assert.equal(service.snapshot().accounts[0].error, "forbidden");
  let calls = 0, finish;
  providers.notifications = account => {
    calls++;
    assert.equal(account.id, "a");
    return new Promise(resolve => { finish = resolve; });
  };
  const first = service.retryAccount("a"), second = service.retryAccount("a");
  await Promise.resolve();
  assert.equal(service.snapshot().accounts[0].syncing, true);
  assert.equal(service.snapshot().notifications.length, 2);
  finish({ items: [{ id: "recovered", accountId: "a" }] });
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  const account = service.snapshot().accounts[0];
  assert.equal(account.error, null);
  assert.equal(account.syncing, false);
  assert.equal(account.nextRetryAt, null);
  assert.ok(service.snapshot().notifications.some(item => item.id === "recovered"));
});

test("retry preserves server waits, rejects offline/unknown accounts and retains data on repeated failure", async () => {
  for (const failure of [{ status: 429 }, { status: 503, retryAfterMs: 120000 }]) {
    const { store, providers } = fixture();
    let now = 100, calls = 0;
    const service = new NotificationService(store, providers, { now: () => now });
    await service.refresh();
    providers.notifications = async () => { calls++; throw Object.assign(new Error("server wait"), failure); };
    await service.syncAccount("a");
    await assert.rejects(service.retryAccount("a"), /재시도 대기/);
    assert.equal(calls, 1);
    now += 300001;
    await service.retryAccount("a");
    assert.equal(calls, 2);
    assert.equal(service.snapshot().notifications.length, 1);
    assert.equal(service.snapshot().accounts[0].error, "server wait");
    service.setOnline(false);
    await assert.rejects(service.retryAccount("a"), /오프라인/);
    await assert.rejects(service.retryAccount({ id: "a" }), /계정/);
    await assert.rejects(service.retryAccount("missing"), /계정/);
    assert.equal(calls, 2);
  }
});
