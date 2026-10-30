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


test("service message prefixes attach 님 to the known author without rewriting user titles or other words", () => {
  const normalize = content => normalizeAtlassianNotification("a", { notificationId: "1", content });
  const author = { displayName: "Sample Writer" };
  for (const suffix of ["님이 귀하에게 업무 항목을 할당했습니다", "님이 댓글을 추가했습니다", "님께서 페이지를 수정했습니다"]) {
    const value = normalize({ actor: author, message: "<b>Sample Writer</b>  " + suffix, entity: { title: "Sample Writer 님의 티켓" } });
    assert.equal(value.title, "Sample Writer" + suffix);
    assert.equal(value.actorName, "Sample Writer");
    assert.equal(value.subjectTitle, "Sample Writer 님의 티켓");
  }
  assert.equal(normalize({ actor: author, entity: { title: "Sample Writer 님의 티켓" } }).title, "Sample Writer 님의 티켓");
  assert.equal(normalize({ message: "Sample Writer 님이 댓글을 추가했습니다" }).title, "Sample Writer 님이 댓글을 추가했습니다");
  assert.equal(normalize({ actor: author, message: "다른 작성자가 Sample Writer 님을 언급했습니다" }).title, "다른 작성자가 Sample Writer 님을 언급했습니다");
  assert.equal(normalize({ actor: author, message: "Sample Writer updated a page" }).title, "Sample Writer updated a page");
});
