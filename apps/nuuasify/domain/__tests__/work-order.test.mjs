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

test("release-ready work stays after active work regardless of priority or stale follow-up", () => {
  const ready = { ...card("ready", "indeterminate", "Highest", undefined, {}), issue: { status: " Ready For Release ", statusCategory: "indeterminate" } };
  assert.equal(workGroup(ready), "awaiting-next-step");
  assert.deepEqual(orderMyWork([ready, card("backlog", "new"), card("active", "indeterminate")]).map(item => item.id), ["active", "backlog", "ready"]);
  assert.equal(workGroup({ issue: { status: "Not Ready for Release", statusCategory: "indeterminate" } }), "in-progress");
});

test("Ready for Merge is awaiting next steps, not active work or completion guidance", () => {
  assert.equal(workGroup({issue:{status:"Ready for Merge",statusCategory:"indeterminate"},followUp:{}}), "awaiting-next-step");
  assert.equal(workGroup({issue:{status:"Not Ready for Merge",statusCategory:"indeterminate"}}), "in-progress");
});

test("Dev deployment remains ongoing in a distinct group, respecting workflow handoff", () => {
  const issue = { status: "진행중", statusCategory: "indeterminate", deploymentStatus: "Dev 배포" };
  assert.equal(workGroup({ issue, followUp: {} }), "dev-deployed");
  assert.equal(issue.status, "진행중");
  assert.equal(workGroup({ issue: { ...issue, deploymentStatus: null } }), "in-progress");
  assert.equal(workGroup({ issue: { ...issue, status: "Ready for Merge" } }), "awaiting-next-step");
  assert.equal(workGroup({ issue: { ...issue, statusCategory: "done" } }), "other");
});
