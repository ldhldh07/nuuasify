import test from "node:test";
import assert from "node:assert/strict";
import { workFollowUp } from "../work-follow-up.js";
const issue = { assignedToMe: true, statusCategory: "indeterminate" };
const mr = state => ({ relationship: "work", state });
test("closed abandoned work does not block guidance for merged main work", () => {
  assert.equal(workFollowUp(issue, [mr("merged"), mr("closed")], "ticket").kind, "jira-status-check");
});
test("closed-only, pending, unknown, completed or others' work never prompts completion", () => {
  for (const mrs of [[], [mr("closed")], [mr("merged"), mr("opened")], [mr("merged"), mr("unknown")], [{ relationship: "comment-mention", state: "merged" }]]) {
    assert.equal(workFollowUp(issue, mrs, "ticket"), null);
  }
  assert.equal(workFollowUp({ ...issue, statusCategory: "done" }, [mr("merged")], "ticket"), null);
  assert.equal(workFollowUp({ ...issue, assignedToMe: false }, [mr("merged")], "ticket"), null);
});

test("release-ready Jira work no longer needs the merged-MR completion reminder", () => {
  for (const status of ["Ready for Release", "ready FOR release", " Ready for Release ", "Ready for Merge", " READY FOR MERGE "]) {
    assert.equal(workFollowUp({ ...issue, status }, [mr("merged")], "ticket"), null);
  }
});

test("explicit Jira Dev deployment suppresses guidance without inferring unknown values", () => {
  assert.equal(workFollowUp({ ...issue, deploymentStatus: "Dev 배포" }, [mr("merged")], "ticket"), null);
  for (const deploymentStatus of [null, "", "Dev 배포 예정", "Dev 배포 실패"]) {
    assert.ok(workFollowUp({ ...issue, deploymentStatus }, [mr("merged")], "ticket"));
  }
});
