"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { WorkService } = require("../work-service.cjs");
function fixture() {
  let now = 1000;
  let accounts = [{ id: "a", provider: "atlassian", name: "Person" }, { id: "g", provider: "gitlab", name: "Person" }];
  let online = true;
  const store = { accounts: () => accounts, credentials: id => ({ ...accounts.find(a => a.id === id), token: "not-for-renderer" }) };
  const calls = [];
  const providers = { work: async (account, keys) => {
    calls.push({ id: account.id, keys });
    return { issues: account.provider === "atlassian" ? [{ key: "DEMO-1" }] : [], mergeRequests: [] };
  } };
  const service = new WorkService(store, providers, { now: () => now, isOnline: () => online });
  return { service, providers, calls, advance: ms => { now += ms; }, remove: id => { accounts = accounts.filter(a => a.id !== id); }, offline: () => { online = false; } };
}
test("work coalesces requests, links freshly assigned keys, uses a two-minute cache and keeps credentials private", async () => {
  const { service, calls, advance } = fixture();
  await Promise.all([service.refresh(), service.refresh()]);
  assert.deepEqual(calls.map(c => c.id), ["a", "g"]);
  assert.deepEqual(calls[1].keys, ["DEMO-1"]);
  await service.refresh(); assert.equal(calls.length, 2);
  advance(120000); await service.refresh(); assert.equal(calls.length, 4);
  assert.ok(!JSON.stringify(service.snapshot()).includes("not-for-renderer"));
});
test("a partial failure preserves cached work and honors Retry-After even on manual refresh", async () => {
  const { service, providers, calls, advance } = fixture();
  await service.refresh();advance(120000);
  const previous = providers.work;
  providers.work = async (account, keys) => {
    if (account.id === "a") throw Object.assign(new Error("limited"), { status: 429, retryAfterMs: 400000 });
    return previous(account, keys);
  };
  await service.refresh();
  const snapshot = service.snapshot();
  assert.equal(snapshot.accounts[0].issues.length, 1);
  assert.equal(snapshot.accounts[0].lastSyncAt, 1000);
  assert.equal(snapshot.accounts[0].nextRetryAt, 521000);
  assert.equal(snapshot.accounts[1].error, null);
  providers.work = previous;await service.refresh({ minAgeMs: 0 });
  assert.equal(service.snapshot().accounts[0].error, "limited");
  advance(400000);await service.refresh();assert.equal(service.snapshot().accounts[0].error, null);
  assert.ok(calls.length >= 5);
});
test("removed accounts cannot return through pending responses, and offline refresh does not request data", async () => {
  const { service, providers, remove, offline, calls } = fixture();
  let finish;
  providers.work = () => new Promise(resolve => { finish = resolve; });
  const loading = service.refresh();await Promise.resolve();await Promise.resolve();
  remove("a");remove("g");finish({ issues: [{ key: "DEMO-1" }] });await loading;
  assert.deepEqual(service.snapshot().accounts, []);
  offline();await service.refresh();assert.equal(calls.length, 0);
});

test("work passes configured GitLab origins to Jira and freshly extracted links to GitLab without credentials", async () => {
  const store={accounts:()=>[{id:"a",provider:"atlassian"},{id:"g",provider:"gitlab",baseUrl:"https://git.example.com"}],credentials:id=>({id,provider:id==="a"?"atlassian":"gitlab",token:"synthetic-private"})};
  const calls=[];
  const providers={work:async(account,keys,context)=>{calls.push({id:account.id,keys,context});return {issues:account.id==="a"?[{key:"DEMO-1",url:"https://team.atlassian.net/browse/DEMO-1",mergeRequestLinks:[{url:"https://git.example.com/a/b/-/merge_requests/7",source:"comment"}]}]:[],mergeRequests:[]};}};
  await new WorkService(store,providers).refresh();
  assert.deepEqual(calls[0].context.gitlabOrigins,["https://git.example.com"]);
  assert.equal(calls[1].context.references[0].issueUrl,"https://team.atlassian.net/browse/DEMO-1");
  assert.ok(!JSON.stringify(calls).includes("synthetic-private"));
});

test("an in-flight successful work fetch cannot clear a newer shared context retry deadline",async()=>{
 const {service,providers}=fixture();let finish;
 providers.work=async account=>account.id==='a'?new Promise(resolve=>finish=()=>resolve({issues:[],mergeRequests:[]})):{issues:[],mergeRequests:[]};
 const pending=service.refresh();await Promise.resolve();await Promise.resolve();
 service.deferAccount('a',{retryAfterMs:400000});finish();await pending;
 assert.equal(service.retryAt('a'),401000);
});
