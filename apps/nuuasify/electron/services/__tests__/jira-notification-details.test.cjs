"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createJiraNotificationDetails } = require("../jira-notification-details.cjs");
const { describeUpdate, jiraUpdateIssueKey } = require("../jira-notification-model.cjs");
const { createProviders } = require("../providers.cjs");
const { plainText } = require("../notification-normalization.cjs");
const account = { id: "a", provider: "atlassian", siteCloudId: "cloud", siteHostname: "team.atlassian.net", baseUrl: "https://home.atlassian.com" };
const at = Date.parse("2026-10-30T01:49:24.373Z");
const item = { id: "1", accountId: "a", product: "jira", title: "Writer 님이 업무 항목을 업데이트했습니다", actorName: "Writer", subjectTitle: "Ticket", description: "Writer, Ticket", url: "https://team.atlassian.net/browse/DEMO-1", timestamp: new Date(at).toISOString(), read: false };
const history = { created: "2026-10-30T10:49:24.135+0900", author: { displayName: "Writer" }, items: [{ field: "QA상태", fieldId: "customfield_10125", fromString: null, toString: "Sandbox 확인완료" }] };

test("a unique same-author change just before the notification shows the field and transition", () => {
  const before = structuredClone(item);
  const value = describeUpdate(item, [history], plainText);
  assert.equal(value.title, "Writer님이 QA상태 항목을 변경했습니다");
  assert.match(value.description, /QA상태: 없음 → Sandbox 확인완료/);
  assert.deepEqual(item, before);
  assert.equal(value.id, item.id); assert.equal(value.read, item.read); assert.equal(value.url, item.url);
});

test("ambiguous, late, future, different-author, and malformed histories keep the original", () => {
  for (const histories of [[history, history], [{ ...history, created: new Date(at - 1001).toISOString() }],
    [{ ...history, created: new Date(at + 1).toISOString() }], [{ ...history, author: { displayName: "Other" } }],
    [null, {}], [{ ...history, items: [] }], [{ ...history, items: null }]]) {
    assert.equal(describeUpdate(item, histories, plainText), item);
  }
});

test("only generic updates on the connected Jira site are eligible", () => {
  assert.equal(jiraUpdateIssueKey(item, account.siteHostname), "DEMO-1");
  for (const patch of [{ title: "Writer commented" }, { product: "confluence" }, { actorName: "" },
    { url: "https://other.atlassian.net/browse/DEMO-1" }, { timestamp: "bad" }, { url: "javascript:alert(1)" },
    { url: "https://user:pass@team.atlassian.net/browse/DEMO-1" }]) {
    assert.equal(jiraUpdateIssueKey({ ...item, ...patch }, account.siteHostname), null);
  }
});

test("attachments are named while large description bodies are omitted", () => {
  const value = describeUpdate(item, [{ ...history, items: [
    { field: "Attachment", fieldId: "attachment", toString: "screen.png" },
    { field: "description", fieldId: "description", fromString: "old-private-body", toString: "new-private-body" },
  ] }], plainText);
  assert.match(value.title, /첨부파일, 설명/); assert.match(value.description, /screen.png/);
  assert.match(value.description, /설명 수정/); assert.doesNotMatch(value.description, /private-body/);
});

test("provider enriches the real feed normalization and deduplicates history reads", async () => {
  const calls = [];
  const providers = createProviders(async (url, options) => {
    calls.push(String(url));
    if (String(url).includes("/changelog")) return new Response(JSON.stringify({ total: 1, values: [history] }));
    assert.equal(options.method, "POST");
    return new Response(JSON.stringify({ data: { notifications: { notificationFeed: { pageInfo: { hasNextPage: false }, nodes: [{ headNotification: {
      notificationId: "1", timestamp: item.timestamp, readState: "UNREAD", content: {
        type: "jira-issue-update", actor: { displayName: item.actorName }, message: item.title, entity: { url: item.url, title: item.subjectTitle },
      },
    } }] } } } }));
  });
  const value = await providers.notifications(account);
  assert.match(value.items[0].title, /QA상태/); assert.equal(calls.length, 2);
});

test("history cache is isolated by account and refreshed for a new event", async () => {
  let time = at + 500, calls = 0;
  const enrich = createJiraNotificationDetails(async () => { calls++; return { total: 1, values: [history] }; }, plainText, () => time);
  await enrich(account, [item, { ...item, id: "2" }]); assert.equal(calls, 1);
  await enrich(account, [item]); assert.equal(calls, 1);
  await enrich({ ...account, id: "b" }, [item]); assert.equal(calls, 2);
  time += 2000;
  await enrich(account, [{ ...item, timestamp: new Date(time - 100).toISOString() }]); assert.equal(calls, 3);
});

test("oldest-first pagination reads the recent tail and uses a short optional timeout", async () => {
  const calls = [];
  const enrich = createJiraNotificationDetails(async (_account, url, options) => {
    calls.push(url); assert.equal(options.timeoutMs, 3000);
    return url.includes("startAt=0&") ? { total: 250, values: [{}] } : { total: 250, values: [history] };
  }, plainText, () => at + 500);
  const [value] = await enrich(account, [item]); assert.match(value.title, /QA상태/);
  assert.equal(calls.length, 2); assert.match(calls[1], /startAt=150/);
});

test("permission failures preserve the feed; rate limits and network errors stop enrichment with backoff", async () => {
  for (const status of [403, 429, 503, undefined]) {
    let calls = 0;
    const enrich = createJiraNotificationDetails(async () => { calls++; throw Object.assign(new Error("unavailable"), { status }); }, plainText, () => at + 500);
    assert.deepEqual(await enrich(account, [item]), [item]);
    assert.deepEqual(await enrich(account, [item]), [item]);
    assert.equal(calls, 1);
  }
});

test("fetch budget limits each sync to eight distinct tickets", async () => {
  let calls = 0;
  const enrich = createJiraNotificationDetails(async () => { calls++; return { total: 0, values: [] }; }, plainText);
  const many = Array.from({ length: 20 }, (_, i) => ({ ...item, id: String(i), url: `https://team.atlassian.net/browse/DEMO-${i}` }));
  assert.deepEqual(await enrich(account, many), many); assert.equal(calls, 8);
  await enrich(account, many); assert.equal(calls, 16);
});

test("unchanged successful history avoids periodic reads for fifteen minutes", async () => {
  const start = at + 500;
  let time = start, calls = 0;
  const enrich = createJiraNotificationDetails(async () => { calls++; return { total: 1, values: [history] }; }, plainText, () => time);
  for (let poll = 0; poll < 30; poll++) {
    time = start + poll * 30000;
    const [value] = await enrich(account, [item]);
    assert.match(value.description, /QA상태: 없음 → Sandbox 확인완료/);
  }
  assert.equal(calls, 1);
  time = start + 15 * 60000;
  await enrich(account, [item]);
  assert.equal(calls, 2);
});

test("a newly delivered notification invalidates history even when its event predates the cached read", async () => {
  let calls = 0;
  const enrich = createJiraNotificationDetails(async () => { calls++; return { total: 1, values: [history] }; }, plainText, () => at + 5000);
  await enrich(account, [item]);
  const lateArrival = { ...item, id: "late-arrival", timestamp: new Date(at - 2000).toISOString() };
  await enrich(account, [item, lateArrival]);
  assert.equal(calls, 2);
  await enrich(account, [{ ...item, read: true }, lateArrival]);
  assert.equal(calls, 2);
});

test("empty, malformed, and permission-denied histories still retry after two minutes", async () => {
  for (const status of [null, "malformed", "empty-field", 403]) {
    let time = at + 500, calls = 0;
    const enrich = createJiraNotificationDetails(async () => {
      calls++;
      if (status === "malformed") return { total: 1, values: [{}] };
      if (status === "empty-field") return { total: 1, values: [{ ...history, items: [{ field: "" }] }] };
      if (status) throw Object.assign(new Error("denied"), { status });
      return { total: 0, values: [] };
    }, plainText, () => time);
    await enrich(account, [item]);
    time += 119999;
    await enrich(account, [item]);
    assert.equal(calls, 1);
    time++;
    await enrich(account, [item]);
    assert.equal(calls, 2);
  }
});

test("bounded history cache retains recently used tickets when it evicts old entries", async () => {
  let calls = 0;
  const enrich = createJiraNotificationDetails(async () => { calls++; return { total: 1, values: [history] }; }, plainText, () => at + 500);
  const ticket = i => ({ ...item, id: String(i), url: `https://team.atlassian.net/browse/DEMO-${i}` });
  for (let i = 0; i < 100; i += 8) await enrich(account, Array.from({ length: Math.min(8, 100 - i) }, (_, j) => ticket(i + j)));
  assert.equal(calls, 100);
  await enrich(account, [ticket(0)]);
  await enrich(account, [ticket(100)]);
  await enrich(account, [ticket(0)]);
  assert.equal(calls, 101);
  await enrich(account, [ticket(1)]);
  assert.equal(calls, 102);
});


test("generic updates support story, task and custom issue types while comment edits stay untouched", () => {
  for (const type of ["업무 항목을", "스토리를", "작업을", "버그를", "에픽을", "사용자 정의 요청을"]) {
    assert.equal(jiraUpdateIssueKey({ ...item, title: `Writer님이 ${type} 업데이트했습니다` }, account.siteHostname), "DEMO-1");
  }
  for (const type of ["story", "task", "bug", "epic"]) {
    assert.equal(jiraUpdateIssueKey({ ...item, title: `Writer updated the ${type}` }, account.siteHostname), "DEMO-1");
  }
  for (const title of ["Writer님이 댓글을 업데이트했습니다", "Writer님이 코멘트를 업데이트했습니다", "Writer updated a comment", "Writer님이 스토리에 댓글을 추가했습니다", "Writer님이 스토리를 완료로 변경했습니다"]) {
    assert.equal(jiraUpdateIssueKey({ ...item, title }, account.siteHostname), null);
  }
});

test("story feed events show separate attachment and QA changes from one shared history fetch", async () => {
  const firstAt = at - 3000;
  const notifications = [firstAt, at].map((timestamp, index) => ({ notificationId: String(index), timestamp: new Date(timestamp).toISOString(), readState: "UNREAD", content: {
    type: "updated", actor: { displayName: "Writer" }, message: "Writer 님이 스토리를 업데이트했습니다", entity: { url: item.url, title: "Sample story" },
  } }));
  let historyReads = 0;
  const providers = createProviders(async url => {
    if (String(url).includes("/changelog")) {
      historyReads++;
      return new Response(JSON.stringify({ total: 2, values: [
        { created: new Date(firstAt - 200).toISOString(), author: { displayName: "Writer" }, items: [1, 2, 3, 4].map(n => ({ field: "Attachment", fieldId: "attachment", fromString: null, toString: `sample-${n}.png` })) },
        history,
      ] }));
    }
    return new Response(JSON.stringify({ data: { notifications: { notificationFeed: { pageInfo: { hasNextPage: false }, nodes: notifications.map(headNotification => ({ headNotification })) } } } }));
  });
  const { items } = await providers.notifications(account);
  assert.equal(historyReads, 1);
  assert.equal(items[0].title, "Writer님이 첨부파일 항목을 변경했습니다");
  assert.match(items[0].description, /sample-1.png.*sample-2.png.*sample-3.png.*외 1개/);
  assert.equal(items[1].title, "Writer님이 QA상태 항목을 변경했습니다");
  assert.match(items[1].description, /QA상태: 없음 → Sandbox 확인완료/);
  assert.equal(items[0].id, "0"); assert.equal(items[0].read, false); assert.equal(items[0].url, item.url);
});
