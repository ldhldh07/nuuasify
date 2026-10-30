"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createJiraCommentDetails } = require("../jira-comment-details.cjs");
const { createProviders } = require("../providers.cjs");
const { createNotificationFormatter } = require("../notification-rules.cjs");
const account = { id: "a", provider: "atlassian", siteCloudId: "cloud", siteHostname: "team.atlassian.net", baseUrl: "https://home.atlassian.com" };
const item = { id: "event", accountId: "a", product: "jira", title: "Writer commented", url: "https://team.atlassian.net/browse/DEMO-1?focusedCommentId=10", read: false };
const comment = { id: "10", body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Writer mentioned this issue in a commit of Team / App on branch fix/example:\nfix(app): Title" }] }] } };

test("comment details are bounded, immutable and deduplicated across notifications", async () => {
  let calls = 0;
  const enrich = createJiraCommentDetails(async (_a, url, options) => {
    calls++; assert.match(url, /issue\/DEMO-1\/comment\/10$/); assert.equal(options.timeoutMs, 3000); return comment;
  });
  const before = structuredClone(item);
  const values = await enrich(account, [item, { ...item, id: "second" }]);
  assert.equal(calls, 1); assert.match(values[0].commentText, /mentioned this issue/);
  assert.equal(values[0].url, item.url); assert.equal(values[0].read, false); assert.deepEqual(item, before);
  const huge = createJiraCommentDetails(async () => ({ id: "10", body: "x".repeat(6000) }));
  const [bounded] = await huge(account, [item]);
  assert.equal(bounded.commentText.length, 4000); assert.equal(bounded.commentTextTruncated, true);
});

test("only numeric comment references on the connected HTTPS Jira site are read", async () => {
  let calls = 0;
  const enrich = createJiraCommentDetails(async () => { calls++; return comment; });
  for (const patch of [{ product: "confluence" }, { url: "https://evil.example/browse/DEMO-1?focusedCommentId=10" },
    { url: "http://team.atlassian.net/browse/DEMO-1?focusedCommentId=10" }, { url: "https://user:pass@team.atlassian.net/browse/DEMO-1?focusedCommentId=10" },
    { url: "https://team.atlassian.net/browse/DEMO-1?focusedCommentId=../../other" }, { url: "https://team.atlassian.net/browse/DEMO-1" }]) {
    const value = { ...item, ...patch }; assert.deepEqual(await enrich(account, [value]), [value]);
  }
  assert.equal(calls, 0);
  await enrich(account, [{ ...item, url: "https://team.atlassian.net/browse/DEMO-1#comment-10" }]);
  assert.equal(calls, 1);
});

test("body cache isolates accounts and refreshes after TTL or a new notification ID", async () => {
  let time = 1, calls = 0;
  const enrich = createJiraCommentDetails(async () => { calls++; return comment; }, () => time);
  await enrich(account, [item]); await enrich(account, [item]); assert.equal(calls, 1);
  await enrich({ ...account, id: "b" }, [item]); assert.equal(calls, 2);
  await enrich(account, [{ ...item, id: "late" }]); assert.equal(calls, 3);
  time += 15 * 60000; await enrich(account, [item]); assert.equal(calls, 4);
});

test("permissions cache briefly; throttling stops new reads but preserves usable cached comments", async () => {
  let time = 1, calls = 0, status = 403;
  const enrich = createJiraCommentDetails(async () => { calls++; throw Object.assign(new Error("unavailable"), { status }); }, () => time);
  assert.deepEqual(await enrich(account, [item]), [item]); await enrich(account, [item]); assert.equal(calls, 1);
  time += 2 * 60000; await enrich(account, [item]); assert.equal(calls, 2);
  let throttled = false, reads = 0;
  const cached = createJiraCommentDetails(async () => {
    reads++; if (throttled) throw Object.assign(new Error("slow down"), { status: 429, retryAfterMs: 90000 }); return comment;
  }, () => time);
  await cached(account, [item]); throttled = true;
  const other = { ...item, id: "new", url: item.url.replace("=10", "=11") };
  const value = await cached(account, [other, item]);
  assert.equal(value[0], other); assert.match(value[1].commentText, /mentioned/); assert.equal(reads, 2);
  await cached(account, [other, item]); assert.equal(reads, 2);
});

test("fetch budget progresses to uncached comments and ignores a mismatched response", async () => {
  let calls = 0;
  const enrich = createJiraCommentDetails(async (_a, url) => { calls++; return { ...comment, id: url.match(/\d+$/)[0] }; });
  const items = Array.from({ length: 12 }, (_, i) => ({ ...item, id: String(i), url: item.url.replace("=10", `=${i}`) }));
  await enrich(account, items); assert.equal(calls, 8);
  await enrich(account, items); assert.equal(calls, 12);
  const wrong = createJiraCommentDetails(async () => ({ ...comment, id: "wrong" }));
  assert.deepEqual(await wrong(account, [item]), [item]);
});

test("provider, body normalization and formatting compose through the existing feed contract", async () => {
  const providers = createProviders(async url => {
    if (String(url).includes("/comment/")) return new Response(JSON.stringify(comment));
    return new Response(JSON.stringify({ data: { notifications: { notificationFeed: { pageInfo: {}, nodes: [{ headNotification: {
      notificationId: item.id, readState: "UNREAD", content: { type: "jira-issue-comment", message: item.title, entity: { url: item.url }, actor: { displayName: "Writer" } },
    } }] } } } }));
  });
  const { items } = await providers.notifications(account);
  assert.match(createNotificationFormatter()(items)[0].title, /커밋에서 이 티켓을 언급/);
  assert.equal(items[0].title, item.title);
  const disabled = await providers.notifications(account, { includeCommentDetails: false });
  assert.equal(disabled.items[0].commentText, undefined);
});
