import test from "node:test";
import assert from "node:assert/strict";
import { notificationLinks } from "../notification-links.js";
import { notificationCard, notificationBundleCard } from "../adapter.js";
import { bundleNotifications } from "../../../../domain/notification-bundles.js";
import { renderInbox } from "../view.js";

const update = {
  id: "1", accountId: "a", product: "confluence", actorName: "Writer",
  title: "Writer 님이 페이지를 업데이트했습니다", eventType: "confluence-page-updated",
  url: "https://team.atlassian.net/wiki/spaces/OBT/pages/123/Example?source=email",
  timestamp: "2026-10-28T00:00:00Z", read: false,
};
const options = { now: Date.parse(update.timestamp), expandedBundles: new Set() };

test("page updates open current history while preserving the original URL and input", () => {
  const before = structuredClone(update);
  const links = notificationLinks(update);
  assert.equal(links.url, "https://team.atlassian.net/wiki/spaces/OBT/history/123/Example");
  assert.equal(links.originalUrl, update.url);
  assert.match(links.label, /현재 최신 버전/);
  assert.deepEqual(update, before);
  assert.equal(notificationLinks({ ...update, url: "https://team.atlassian.net/wiki/spaces/OBT/pages/123" }).url,
    "https://team.atlassian.net/wiki/spaces/OBT/history/123");
});

test("cached notifications without event metadata still recognize Korean and English updates", () => {
  for (const title of [update.title, "Writer updated a page", "Writer updated the page", "Page updated"]) {
    assert.ok(notificationLinks({ ...update, eventType: "", title }).originalUrl);
  }
  assert.ok(notificationLinks({ ...update, title: "Example", eventType: "page-update" }).originalUrl);
});

test("comments, mentions, new pages, and other products keep their original destinations", () => {
  for (const patch of [
    { product: "jira" }, { product: "gitlab" },
    { eventType: "confluence-comment-created" }, { category: "mentioned" },
    { eventType: "confluence-page-created" }, { title: "Writer 님이 댓글을 추가했습니다" },
    { title: "Writer mentioned you" }, { title: "페이지를 생성했습니다" },
    { title: "Example", eventType: "unknown" },
  ]) {
    const notification = { ...update, ...patch };
    assert.deepEqual(notificationLinks(notification), { url: notification.url, originalUrl: null, label: "" });
  }
});

test("explicit section/comment/version links and unrecognized URLs are never rewritten", () => {
  for (const url of [
    `${update.url}#section`, `${update.url}&focusedCommentId=42`,
    `${update.url}&pageVersion=8`, `${update.url}&version=8`,
    "https://team.atlassian.net/wiki/pages/diffpagesbyversion.action?pageId=123&originalVersion=7&revisedVersion=8",
    "https://team.atlassian.net/wiki/spaces/OBT/history/123/Example",
    "https://team.atlassian.net/wiki/x/abcd", "https://team.atlassian.net/wiki/spaces/OBT/pages/123abc",
    "https://team.atlassian.net/wiki/spaces/OBT/pages/1234evil/path",
    "http://team.atlassian.net/wiki/spaces/OBT/pages/123",
    "https://user:password@team.atlassian.net/wiki/spaces/OBT/pages/123",
    "javascript:alert(1)", "", undefined,
  ]) assert.deepEqual(notificationLinks({ ...update, url }), { url, originalUrl: null, label: "" });
});

test("single and bundled cards expose history and original links without changing bundle identity", () => {
  const card = notificationCard(update, options);
  const bundle = bundleNotifications([update, { ...update, id: "2", timestamp: "2026-10-28T00:00:10Z" }])[0];
  const bundleCard = notificationBundleCard(bundle, options);
  assert.equal(bundleCard.kind, "bundle");
  assert.ok(bundleCard.items.every(item => item.url === card.url && item.originalUrl === update.url));
  const markup = renderInbox({ status: "ready", accountAlerts: [], groups: [{
    product: "confluence", key: "product:confluence", notificationCount: 1,
    accounts: [{ rows: [card] }],
  }] });
  assert.match(markup, /href="https:\/\/team.atlassian.net\/wiki\/spaces\/OBT\/history\/123\/Example"/);
  assert.match(markup, /data-open-original="true"/);
  assert.match(markup, /최근 수정 보기/);
  assert.match(markup, /원문 보기/);
});
