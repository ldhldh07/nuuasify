import test from "node:test";
import assert from "node:assert/strict";
import {
  visibleNotifications,
  groupNotifications,
  syncLabel,
  escapeHtml,
  bundleNotifications,
} from "./inbox-model.js";
const items = [
  {
    id: "1",
    accountId: "a",
    product: "jira",
    title: "결제 이슈",
    description: "OBT",
    read: false,
  },
  { id: "2", accountId: "b", product: "jira", title: "결제 문서", read: true },
];
test("search/read/product filters compose without mixing accounts", () => {
  assert.deepEqual(
    visibleNotifications(items, {
      query: "결제",
      unreadOnly: true,
      products: ["jira"],
    }).map((item) => item.id),
    ["1"],
  );
  const groups = groupNotifications([{ id: "a" }, { id: "b" }], items);
  assert.equal(groups[0].groups[0].items[0].id, "1");
  assert.equal(groups[1].groups[0].items[0].id, "2");
});
test("disconnected/demo/failed states never claim successful synchronization", () => {
  assert.equal(syncLabel({ accounts: [], online: true }), "연결된 계정 없음");
  assert.equal(syncLabel({}, true), "데모 · 샘플 알림");
  assert.equal(
    syncLabel({ accounts: [{ error: "denied" }], online: true }),
    "연결 확인 필요",
  );
});
test("background sync does not add empty account headers or move visible notification groups", () => {
  const original = visibleNotifications(items, { unreadOnly: true });
  for (const syncing of [false, true, false]) {
    const accounts = [
      { id: "a", name: "테스트 사용자", syncing, lastSyncAt: 1000 },
      { id: "b", name: "테스트 사용자", syncing, lastSyncAt: 1000 },
    ];
    assert.deepEqual(groupNotifications(accounts, original).map(account => account.id), ["a"]);
    assert.equal(groupNotifications(accounts, []).length, 0);
    assert.equal(groupNotifications(accounts.map(account => ({ ...account, error: "접근 거부" })), []).length, 2);
  }
});
test("remote text cannot become markup in the inbox", () => {
  assert.equal(
    escapeHtml('<img src=x onerror="run()">'),
    "&lt;img src=x onerror=&quot;run()&quot;&gt;",
  );
});

function comment(id, seconds, patch = {}) {
  return { id, accountId: "a", product: "jira", actorName: "발신자",
    title: "발신자 님이 업무 항목에 댓글을 추가했습니다",
    subjectTitle: "렌터카 예약", eventType: "comment", category: "work",
    url: `https://team.example.invalid/browse/DEMO-2424?focusedCommentId=${id}`,
    timestamp: new Date(Date.parse("2026-10-20T11:00:00Z") + seconds * 1000).toISOString(),
    read: false, ...patch };
}
test("a burst keeps original links/read state and uses a fixed 30-second window, not a chained gap", () => {
  const originals = [comment("4", 40), comment("3", 30), comment("2", 20, { read: true }), comment("1", 0)];
  const before = structuredClone(originals);
  const rows = bundleNotifications(originals);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, "4");
  const bundle = rows[1];
  assert.equal(bundle.issueKey, "DEMO-2424");
  assert.deepEqual(bundle.items.map(item => item.id), ["3", "2", "1"]);
  assert.equal(bundle.unreadCount, 2);
  assert.equal(bundle.read, false);
  assert.equal(bundle.items[1].read, true);
  assert.equal(bundle.items[0].url, originals[1].url);
  assert.deepEqual(originals, before);
  assert.equal(bundleNotifications(originals.map(item => ({ ...item, read: true })))[1].read, true);
});
test("bundles never mix accounts, sites, issues, actors, event kinds, or missing metadata", () => {
  const variants = [
    { accountId: "b" }, { actorName: "다른 발신자" }, { actorName: "" },
    { url: "https://team.example.invalid/browse/DEMO-999?focusedCommentId=2" },
    { url: "https://other.atlassian.net/browse/DEMO-2424?focusedCommentId=2" },
    { url: "https://team.example.invalid/browse/DEMO-2424" },
    { eventType: "mention" }, { category: "personal" },
    { title: "발신자님이 나를 댓글에서 언급했습니다" },
    { product: "confluence" }, { timestamp: "unknown" },
  ];
  for (const patch of variants) {
    assert.equal(bundleNotifications([comment("1", 0), comment("2", 1, patch)]).length, 2,
      `must remain separate: ${JSON.stringify(patch)}`);
  }
});
test("independent bursts remain separate and filtering counts original notifications", () => {
  const input = [comment("1", 0), comment("2", 1), comment("3", 300), comment("4", 301)];
  const rows = bundleNotifications(input);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => row.items.length), [2, 2]);
  assert.equal(visibleNotifications(input, { query: "DEMO-2424" }).length, 4);
  assert.equal(bundleNotifications(visibleNotifications(input.map((item, i) => ({ ...item, read: i === 0 })), {}))[1].kind, undefined);
});
