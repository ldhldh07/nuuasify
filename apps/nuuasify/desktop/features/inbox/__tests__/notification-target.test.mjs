import test from "node:test";
import assert from "node:assert/strict";
import { createAppState } from "../../../app/store.js";
import { notificationTargetPatch } from "../notification-target.js";

test("system alert reveals a read row inside its collapsed bundle and clears hiding filters", () => {
  const notifications = [1, 2].map(id => ({ id: String(id), accountId: "a", product: "jira",
    title: "님이 댓글을 추가했습니다", actorName: "Writer", read: true,
    url: `https://team.atlassian.net/browse/DEMO-1?focusedCommentId=${id}`,
    timestamp: `2026-10-22T00:00:0${id}Z` }));
  const state = { ...createAppState(), view: "work", query: "unrelated", products: ["gitlab"],
    demo: {}, live: { notifications } };
  const before = structuredClone(state);
  const patch = notificationTargetPatch(state, [{ id: "1", accountId: "a" }]);
  assert.equal(patch.view, "inbox");
  assert.equal(patch.demo, null);
  assert.equal(patch.query, "");
  assert.deepEqual(patch.products, []);
  assert.equal(patch.unreadOnly, false);
  assert.equal(patch.groupExpansion.get("product:jira"), true);
  assert.deepEqual([...patch.expandedBundles], ["a:bundle:1"]);
  assert.equal(patch.focusedKey, "a:1");
  assert.deepEqual(state, before);
});

test("missing targets fall back to inbox without matching another account's notification", () => {
  const state = createAppState();
  state.live.notifications = [{ id: "1", accountId: "other", product: "jira" }];
  const patch = notificationTargetPatch(state, [{ id: "1", accountId: "deleted" }]);
  assert.equal(patch.view, "inbox");
  assert.equal(patch.focusedKey, null);
  assert.equal(patch.unreadOnly, true);
});
