const test = require("node:test");
const assert = require("node:assert/strict");
const { createInboxArrivalTracker } = require("../inbox-arrivals.cjs");

test("only fresh arrivals redirect; visiting the visible inbox acknowledges them", () => {
  const window = { visible: false };
  const tracker = createInboxArrivalTracker({ isWindowActive: () => window.visible });
  assert.equal(tracker.navigation(), null);
  tracker.receive();
  tracker.selectInbox(true); // A hidden inbox has not been observed.
  assert.deepEqual(tracker.navigation(), { unreadInbox: true });
  window.visible = true;
  tracker.selectInbox(true);
  assert.equal(tracker.navigation(), null);
  tracker.selectInbox(false);
  assert.equal(tracker.navigation(), null); // Reading is not required.
});

test("arrivals never move a visible work screen and visible inbox arrivals are already observed", () => {
  const tracker = createInboxArrivalTracker({ isWindowActive: () => true });
  tracker.selectInbox(false);
  tracker.receive();
  assert.deepEqual(tracker.navigation(), { unreadInbox: true });
  tracker.selectInbox(true);
  tracker.receive();
  assert.equal(tracker.navigation(), null);
});

test("an inbox left in the background is observed only when the window regains focus", () => {
  const window = { active: false };
  const tracker = createInboxArrivalTracker({ isWindowActive: () => window.active });
  tracker.selectInbox(true);
  tracker.receive();
  tracker.observe();
  assert.deepEqual(tracker.navigation(), { unreadInbox: true });
  window.active = true;
  tracker.observe();
  assert.equal(tracker.navigation(), null);
});
