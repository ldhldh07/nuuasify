import test from "node:test";
import assert from "node:assert/strict";
import { presentMergeRequest, groupMergeRequests } from "./merge-request-presentation.js";

test("terminal state takes priority over draft and removes main badge", () => {
  for (const [state, label] of [["closed", "닫힘"], ["merged", "병합됨"]]) {
    const result = presentMergeRequest({ state, draft: true, relationship: "work" });
    assert.equal(result.statusLabel, label);
    assert.equal(result.group, "completed");
    assert.equal(result.relationshipLabel, "작업 MR");
  }
  assert.equal(presentMergeRequest({ state: "opened", draft: true, relationship: "work" }).statusLabel, "초안");
});
test("completed references stay references and unknown metadata is not archived", () => {
  const result = groupMergeRequests([
    { iid: 1, state: "closed", relationship: "work" },
    { iid: 2, state: "merged", relationship: "comment-mention" },
    { iid: 3, state: "opened", relationship: "work" },
    { iid: 4, state: "unknown", draft: true, relationship: "work" },
  ]);
  assert.deepEqual(result.completed.map(mr => mr.iid), [1]);
  assert.deepEqual(result.references.map(mr => mr.iid), [2]);
  assert.deepEqual(result.active.map(mr => mr.iid), [3, 4]);
  assert.equal(result.active[1].statusLabel, "상태 미확인");
});
