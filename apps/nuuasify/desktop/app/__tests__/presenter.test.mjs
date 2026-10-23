import test from "node:test";
import assert from "node:assert/strict";
import { createAppState } from "../store.js";
import { selectAppView } from "../presenter.js";
import { selectWorkView } from "../../features/work/presenter.js";
import { renderSegmentedControl } from "../../shared/ui/segmented-control.js";
import { notificationCard } from "../../features/inbox/adapter.js";

test("relative time is a projection of the supplied clock rather than ambient time", () => {
  const notification = Object.freeze({ id: "n", accountId: "a", product: "jira", timestamp: "2026-10-21T00:00:00Z" });
  const options = { isDemo: false, focusedKey: null, now: Date.parse("2026-10-21T00:02:00Z") };
  assert.equal(notificationCard(notification, options).timeLabel, "2분");
  assert.equal(notificationCard(notification, { ...options, now: options.now + 60000 }).timeLabel, "3분");
  assert.deepEqual(notificationCard(notification, options), notificationCard(notification, options));
});

test("account and work client models project only explicit display fields, without mutating server data", () => {
  const secret = "never-display-this";
  const state = createAppState();
  state.view = "accounts"; state.live.accounts = [{ id: "a", name: "Name", provider: "atlassian", baseUrl: "https://team.atlassian.net", token: secret }];
  const accounts = selectAppView(state);
  assert.equal(accounts.page.model[0].host, "team.atlassian.net");
  assert.doesNotMatch(JSON.stringify(accounts), new RegExp(secret));
  const work = { loaded: true, accounts: [{ lastSyncAt: 10, issues: [{ key: "DEMO-1", url: "https://team.atlassian.net/browse/DEMO-1", title: "Task", assignedToMe: true, secret }] }] };
  const before = JSON.stringify(work), model = selectWorkView(work, []);
  assert.equal(model.cards[0].title, "Task");
  assert.doesNotMatch(JSON.stringify(model), new RegExp(secret));
  assert.equal(JSON.stringify(work), before);
});
test("cold loading, known empty, disconnected failure and cached refresh have explicit distinct screen states", () => {
  assert.equal(selectAppView(createAppState({ hasBridge: true })).page.model.status, "loading");
  assert.equal(selectAppView(createAppState()).page.model.status, "welcome");
  assert.equal(selectAppView({ ...createAppState(), view: "work" }).page.model.status, "empty");
  assert.equal(selectWorkView({ loaded: false, accounts: [] }, []).status, "loading");
  assert.equal(selectWorkView({ loaded: true, accounts: [] }, []).status, "empty");
  assert.equal(selectWorkView({ loaded: false, accounts: [] }, [], { error: "offline" }).status, "error");
});
test("two and three choices share escaped accessible segmented markup and the same geometry contract", () => {
  for (const count of [2, 3]) {
    const markup = renderSegmentedControl({ name: "test", label: '<script>', value: "1", options: Array.from({ length: count }, (_, index) => ({ value: String(index), label: String(index) })) });
    assert.match(markup, /role="group"/); assert.match(markup, /aria-label="&lt;script&gt;"/);
    assert.equal((markup.match(/aria-pressed="true"/g) || []).length, 1);
    assert.match(markup, new RegExp(`--segment-count:${count};--segment-index:1`));
    assert.equal((markup.match(/class="segmented-indicator"/g) || []).length, 1);
  }
});
