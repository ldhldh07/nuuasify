import test from "node:test";
import assert from "node:assert/strict";
import { orderMyWork, workGroup } from "../work-order.js";
const card = (id, statusCategory, priority = "Medium", updatedAt = "2026-10-22T10:00:00Z", followUp = null) => ({ id, issue: { statusCategory, priority, updatedAt }, followUp });
test("follow-up then ongoing then backlog, ordered by priority and issue update", () => {
  const cards = [card("backlog", "new", "Highest"), card("older", "indeterminate", "High", "2026-10-21"), card("normal", "indeterminate"), card("recent", "indeterminate", "High"), card("check", "indeterminate", "Low", "2026-10-20", {})];
  assert.deepEqual(orderMyWork(cards).map(c => c.id), ["check", "recent", "older", "normal", "backlog"]);
  assert.equal(cards[0].id, "backlog");
});
test("unknown/completed mention cards are kept in other; custom priorities sort last", () => {
  assert.equal(workGroup({}), "other");
  assert.equal(workGroup(card("done", "done")), "other");
  assert.deepEqual(orderMyWork([card("custom", "new", "Custom"), card("low", "new", "Low")]).map(c => c.id), ["low", "custom"]);
});
