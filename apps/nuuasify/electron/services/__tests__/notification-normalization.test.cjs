"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeAtlassianNotification, normalizeGitlabNotification } = require("../notification-normalization.cjs");

test("Atlassian transport data becomes a notification without credentials or input mutations", () => {
  const input = { notificationId: "event", timestamp: "2026-10-30T00:00:00Z", readState: "READ", category: "watching", content: {
    type: "jira-issue-comment", message: "<b>Writer</b> commented", actor: { displayName: "Writer", ari: "ari:cloud:identity::user/user-1" },
    entity: { title: "Ticket &amp; details", url: "https://team.example/browse/DEMO-1" }, path: { title: "Project" },
  } };
  const before = structuredClone(input);
  assert.deepEqual(normalizeAtlassianNotification("account-1", input), {
    id: "event", accountId: "account-1", product: "jira", actorName: "Writer", actorId: "user-1",
    eventType: "jira-issue-comment", category: "watching", subjectTitle: "Ticket & details", title: "Writer commented",
    description: "Writer, Project, Ticket & details", url: "https://team.example/browse/DEMO-1", timestamp: input.timestamp, read: true,
  });
  assert.deepEqual(input, before);
  assert.equal(normalizeAtlassianNotification("a", null), null);
  assert.equal(normalizeAtlassianNotification("a", {}), null);
  for (const [url, product] of [["https://team.example/wiki/page", "confluence"], ["https://bitbucket.org/project", "bitbucket"]]) {
    const value = normalizeAtlassianNotification("a", { notificationId: "fallback", content: { url } });
    assert.equal(value.product, product);
    assert.equal(value.title, "새 알림");
    assert.equal(value.actorId, "");
  }
});

test("GitLab To-do normalization preserves its own read and identity contracts", () => {
  const input = { id: 42, action_name: "mentioned", author: { id: 7, name: "Writer" }, target: { title: "<b>Review</b>" },
    project: { name_with_namespace: "Team / App" }, target_url: "https://gitlab.example/app/-/merge_requests/1", created_at: "2026-10-30T00:00:00Z", state: "done" };
  const before = structuredClone(input);
  assert.deepEqual(normalizeGitlabNotification("account-2", input), {
    id: "42", accountId: "account-2", product: "gitlab", eventType: "mentioned", actorName: "Writer", actorId: "7",
    title: "Review", description: "Team / App, Writer", url: input.target_url, timestamp: input.created_at, read: true,
  });
  assert.deepEqual(input, before);
  const fallback = normalizeGitlabNotification("a", { id: 0, body: "Body", state: "pending" });
  assert.equal(fallback.title, "Body");
  assert.equal(fallback.read, false);
  assert.equal(fallback.actorId, "");
});
