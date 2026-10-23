import test from "node:test";
import assert from "node:assert/strict";
import { createAppState, createAppStore, inboxModePatch } from "../store.js";

test("account membership invalidates server caches, while polling and UI selection remain independent", () => {
  const store = createAppStore(createAppState());
  store.applyServerSnapshot({ accounts: [{ id: "a" }] });
  store.update({ query: "ticket", workMode: "reviews", workLoadedAt: 100,
    timelines: new Map([["ticket", { value: {} }]]) });
  const original = store.getState();
  store.applyServerSnapshot({ accounts: [{ id: "a", syncing: true }] });
  assert.equal(store.getState().accountGeneration, original.accountGeneration);
  assert.equal(store.getState().timelines, original.timelines);
  store.applyServerSnapshot({ accounts: [{ id: "b" }] });
  assert.equal(store.getState().accountGeneration, original.accountGeneration + 1);
  assert.equal(store.getState().timelines.size, 0);
  assert.equal(store.getState().workLoadedAt, 0);
  assert.equal(store.getState().query, "ticket");
  assert.equal(store.getState().workMode, "reviews");
});

test("mode changes reset transient navigation immutably and subscriptions can be disposed", () => {
  const initial = { ...createAppState(), groupExpansion: new Map([["jira", false]]), focusedKey: "a:1" };
  const store = createAppStore(initial);
  let renders = 0;
  const unsubscribe = store.subscribe(() => renders++);
  store.update(state => inboxModePatch(state, false));
  assert.equal(store.getState().groupExpansion.size, 0);
  assert.equal(initial.groupExpansion.size, 1);
  assert.equal(store.getState().focusedKey, null);
  unsubscribe(); store.update({ query: "hello" });
  assert.equal(renders, 1);
});
