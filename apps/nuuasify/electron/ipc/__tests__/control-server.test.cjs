"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const net = require("node:net");
const {
  createControlHandler,
  startControlServer,
} = require("../control-server.cjs");

function fixture() {
  const calls = [];
  const state = {
    online: true,
    accounts: [
      {
        id: "a",
        provider: "atlassian",
        name: "Person",
        token: "super-secret",
        encryptedToken: "cipher-secret",
      },
    ],
    notifications: [
      {
        id: "1",
        accountId: "a",
        product: "jira",
        title: "예약 확인",
        read: false,
        url: "https://example.com/1",
        token: "super-secret",
      },
      {
        id: "2",
        accountId: "a",
        product: "confluence",
        title: "가이드",
        read: true,
      },
    ],
  };
  const service = {
    snapshot: () => state,
    refresh: async () => calls.push("refresh"),
    markRead: async (...args) => calls.push(args),
  };
  const handler = createControlHandler({
    service,
    version: "test",
    openExternal: async (url) => calls.push(url),
    show: () => calls.push("show"),
    hide: () => calls.push("hide"),
  });
  return { state, calls, handler };
}

test("CLI responses expose only public fields and filter the cached inbox", async () => {
  const { handler } = fixture();
  const status = await handler({ command: "status" });
  const list = await handler({
    command: "list",
    params: { query: "예약", product: "jira", unread: true, limit: 1 },
  });
  assert.equal(status.unread, 1);
  assert.equal(list.total, 1);
  assert.equal(list.items[0].id, "1");
  assert.doesNotMatch(
    JSON.stringify({ status, list }),
    /super-secret|cipher-secret|encryptedToken/,
  );
  await assert.rejects(
    handler({ command: "credentials" }),
    /지원하지 않는 명령/,
  );
  await assert.rejects(
    handler({ command: "list", params: { limit: 999 } }),
    /limit/,
  );
});

test("CLI opens without marking read and validates all IDs before explicit writes", async () => {
  const { handler, calls, state } = fixture();
  await handler({ command: "open", params: { id: "1" } });
  assert.deepEqual(calls, ["https://example.com/1"]);
  await handler({
    command: "read",
    params: { accountId: "a", ids: ["1", "1"] },
  });
  assert.deepEqual(calls[1], ["a", ["1"], true]);
  await assert.rejects(
    handler({
      command: "read",
      params: { accountId: "a", ids: ["1", "missing"] },
    }),
  );
  assert.equal(calls.length, 2);
  state.notifications.push({ ...state.notifications[0], accountId: "b" });
  await assert.rejects(
    handler({ command: "open", params: { id: "1" } }),
    /--account/,
  );
  await handler({ command: "refresh" });
  await handler({ command: "show" });
  await handler({ command: "hide" });
  assert.deepEqual(calls.slice(2), ["refresh", "show", "hide"]);
});

test("CLI supports opaque Atlassian IDs longer than 256 bytes and searches issue keys in URLs", async () => {
  const { state, handler, calls } = fixture();
  const id = "opaque-atlassian-id-".repeat(22);
  state.notifications[0].id = id;
  state.notifications[0].url =
    "https://example.com/browse/OBT-2424?focusedCommentId=1";
  const list = await handler({
    command: "list",
    params: { query: "OBT-2424" },
  });
  assert.equal(list.items[0].id, id);
  await handler({ command: "open", params: { id, accountId: "a" } });
  await handler({ command: "read", params: { ids: [id], accountId: "a" } });
  assert.deepEqual(calls[1], ["a", [id], true]);
  await assert.rejects(
    handler({ command: "open", params: { id: "x".repeat(4097) } }),
  );
});

test("work/context use the shared read-only model, filter precisely, and whitelist nested credentials", async () => {
  const { state, calls } = fixture();
  state.notifications[0].url = "https://team.atlassian.net/browse/DEMO-1";
  const issue = { key: "DEMO-1", title: "Task", url: state.notifications[0].url, assignedToMe: true, reportedByMe: true, referencedByMe: false, watching: true, statusCategory: "indeterminate", token: "nested-secret", mergeRequestLinks: [{url:"https://git.example.com/a/b/-/merge_requests/7",iid:7,source:"comment",commentUrl:"https://team.atlassian.net/browse/DEMO-1?focusedCommentId=2",token:"nested-secret"}], links: [{ kind: "design", url: "https://www.figma.com/design/synthetic", encryptedToken: "nested-cipher" }] };
  const work = { online: true, accounts: [{ accountId: "a", provider: "atlassian", token: "account-secret", issues: [issue] }] };
  issue.parent = {key:"DEMO-10",title:"Parent",url:"https://team.atlassian.net/browse/DEMO-10",token:"nested-secret",fields:{encryptedToken:"nested-cipher"}};
  issue.children = { items: [{ key:"DEMO-2",title:"Child",url:"https://team.atlassian.net/browse/DEMO-2",status:"Done",statusCategory:"done",assignee:"Other",token:"nested-secret" }], truncated:false,unavailable:false,token:"nested-secret" };
  const refreshes = [];
  const handler = createControlHandler({ service: { snapshot: () => state }, getWork: async manual => { refreshes.push(manual); return work; } });
  const list = await handler({ command: "work", params: { query: "Task", limit: 1 } });
  assert.equal(list.total, 1);assert.equal(list.readOnly, true);assert.equal(list.items[0].notificationCount, 1);
  assert.equal(list.items[0].notifications, undefined);
  const context = await handler({ command: "context", params: { key: "demo-1", refresh: true } });
  assert.equal(context.card.mergeRequests[0].source, "comment");assert.equal(context.card.mergeRequests[0].metadataKnown, false);
  assert.equal(context.card.notifications[0].id, "1");assert.equal(context.card.issue.assignedToMe, true);
  assert.equal(context.card.issue.reportedByMe, true);assert.equal(context.card.issue.referencedByMe, false);
  assert.deepEqual(context.card.issue.parent, {key:"DEMO-10",title:"Parent",url:"https://team.atlassian.net/browse/DEMO-10"});
  assert.equal(context.card.issue.children.items[0].assignee, "Other");
  assert.equal(context.card.issue.children.items[0].statusCategory, "done");
  assert.deepEqual(context.card.relationships, ["assignee", "reporter", "watcher"]);
  assert.doesNotMatch(JSON.stringify({ list, context }), /super-secret|nested-secret|nested-cipher|account-secret|encryptedToken/);
  assert.deepEqual(refreshes, [false, true]);assert.deepEqual(calls, []);
  work.accounts[0].issues.push({ ...issue, url: "https://other.atlassian.net/browse/DEMO-1" });
  await assert.rejects(handler({ command: "context", params: { key: "DEMO-1" } }), /--site/);
  assert.equal((await handler({ command: "context", params: { key: "DEMO-1", site: "team.atlassian.net" } })).card.url, issue.url);
  await assert.rejects(handler({ command: "work", params: { limit: 201 } }), /limit/);
  await assert.rejects(handler({ command: "context", params: { key: "DEMO-1", site: "https://evil.invalid/path" } }), /site/);
});

async function exchange(socketPath, chunks) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    let data = "";
    client.on("error", reject);
    client.on("data", (chunk) => {
      data += chunk.toString();
    });
    client.on("end", () => resolve(JSON.parse(data)));
    client.on("connect", () => {
      for (const chunk of chunks) client.write(chunk);
    });
  });
}

test("Unix socket protects its directory and handles split UTF-8, malformed and oversized commands", async () => {
  const directory = await fs.mkdtemp("/tmp/nuuasify-control-");
  const socketPath = `${directory}/control.sock`;
  const { handler } = fixture();
  const server = await startControlServer(socketPath, handler);
  try {
    assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
    assert.equal((await fs.stat(socketPath)).mode & 0o777, 0o600);
    const data = Buffer.from(
      JSON.stringify({ command: "list", params: { query: "예약" } }) + "\n",
    );
    const split = data.indexOf(Buffer.from("예약")) + 1;
    const response = await exchange(socketPath, [
      data.subarray(0, split),
      data.subarray(split),
    ]);
    assert.equal(response.result.items[0].title, "예약 확인");
    assert.equal((await exchange(socketPath, ["not json\n"])).ok, false);
    assert.equal((await exchange(socketPath, ["x".repeat(140000)])).ok, false);
    await assert.rejects(
      startControlServer(socketPath, handler),
      /이미 실행 중/,
    );
  } finally {
    await server.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("Unix socket does not overwrite regular files or use public directories", async () => {
  const directory = await fs.mkdtemp("/tmp/nuuasify-control-");
  const socketPath = `${directory}/control.sock`;
  try {
    await fs.writeFile(socketPath, "keep");
    await assert.rejects(
      startControlServer(socketPath, async () => {}),
      /덮어쓰지/,
    );
    assert.equal(await fs.readFile(socketPath, "utf8"), "keep");
    await fs.chmod(directory, 0o755);
    await assert.rejects(
      startControlServer(socketPath, async () => {}),
      /현재 사용자만/,
    );
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("work CLI review mode is separate and rejects conflicting options", async () => {
  const {state}=fixture();
  const handler=createControlHandler({service:{snapshot:()=>state}, getWork:async()=>({accounts:[{provider:"gitlab",mergeRequests:[{id:"review",accountId:"g",iid:1,reviewerAssigned:true,reviewState:"unreviewed",state:"opened",title:"Review",url:"https://git.example.com/a/b/-/merge_requests/1"}]}]})});
  assert.equal((await handler({command:"work"})).total,0);
  const result=await handler({command:"work",params:{reviews:true}});
  assert.equal(result.view,"reviews");assert.equal(result.total,1);assert.equal(result.totalReviews,1);
  await assert.rejects(handler({command:"work",params:{all:true,reviews:true}}),/함께/);
});

test("brief and attention group explicit facts with bounded public data and no writes",async()=>{
 const {state,calls}=fixture();
 state.notifications=[{id:"mention",accountId:"a",product:"jira",read:false,eventType:"mention",url:"https://team.atlassian.net/browse/DEMO-1",token:"mention-secret"},{id:"read",read:true,eventType:"mention"}];
 const work={online:true,accounts:[{provider:"atlassian",lastSyncAt:1234,issues:[1,2].map(id=>({key:`DEMO-${id}`,title:"Task",url:`https://team.atlassian.net/browse/DEMO-${id}`,assignedToMe:true,statusCategory:"indeterminate"}))},{provider:"gitlab",lastSyncAt:1234,mergeRequests:[{id:"mr",accountId:"g",iid:1,title:"Review",linkedKeys:["DEMO-1"],url:"https://git.example.com/a/b/-/merge_requests/1",state:"opened",pipelineStatus:"failed",reviewerAssigned:true,reviewState:"unreviewed",token:"mr-secret"}]}]};
 const handler=createControlHandler({service:{snapshot:()=>state},getWork:async()=>work});
 const attention=await handler({command:"work",params:{attention:true}});
 assert.equal(attention.total,1);assert.deepEqual(attention.items[0].attention.map(a=>a.kind),["review-request","pipeline-failed"]);
 const brief=await handler({command:"brief",params:{limit:1}});
 assert.deepEqual(brief.summary,{work:2,reviews:1,unreadMentions:1,attention:1});
 assert.equal(brief.sections.work.truncated,true);assert.equal(brief.sections.mentions.items[0].id,"mention");
 assert.ok(!JSON.stringify(brief).includes("mention-secret"));assert.ok(!JSON.stringify(brief).includes("mr-secret"));assert.deepEqual(calls,[]);
});
test("full context can return an uncached ticket and whitelists description/comments/source fields",async()=>{
 const {state}=fixture();let options;
 const handler=createControlHandler({service:{snapshot:()=>state},getFullContext:async(key,opts)=>{options=opts;return {work:{online:true,accounts:[{accountId:"a",provider:"atlassian",lastSyncAt:1234,issues:[{key,title:"Outside cache",url:`https://team.atlassian.net/browse/${key}`,assignedToMe:true,statusCategory:"indeterminate",token:"issue-secret"}]}]},description:{text:"Business description",truncated:false,token:"body-secret"},comments:{items:[{id:"1",text:"A comment",token:"comment-secret"}],total:1,truncated:false,unavailable:false},fetchedAt:1234,stale:false};}});
 const result=await handler({command:"context",params:{key:"DEMO-99",full:true,accountId:"a"}});
 assert.equal(result.card.key,"DEMO-99");assert.equal(result.description.text,"Business description");assert.equal(result.externalContent,true);assert.equal(options.accountId,"a");
 assert.doesNotMatch(JSON.stringify(result),/issue-secret|body-secret|comment-secret/);
 assert.ok(result.timeline);assert.equal(result.timeline.undated,0);assert.equal(result.partial,false);
 await assert.rejects(handler({command:"context",params:{key:"DEMO-1",accountId:"a"}}),/--full/);
});
