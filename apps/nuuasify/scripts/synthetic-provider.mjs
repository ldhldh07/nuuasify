// Shared isolated provider for packaged Tauri and native host regression checks.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pbkdf2Sync } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = fileURLToPath(new URL("../", import.meta.url));

export async function checkNativeCipher(executable) {
  const fixture = JSON.parse(await fs.readFile(path.join(root, "src-tauri/tests/fixtures/electron44-safe-storage.json"), "utf8"));
  const key = pbkdf2Sync(fixture.keychainPassword, "saltysalt", 1003, 16, "sha1").toString("base64");
  const call = (operation, value) => JSON.parse(execFileSync(executable, ["--storage", operation], {
    input: JSON.stringify({ key, value }),
    encoding: "utf8",
  })).value;
  for (const item of fixture.fixtures) {
    assert.equal(call("encrypt", item.plaintext), item.ciphertext);
    assert.equal(call("decrypt", item.ciphertext), item.plaintext);
  }
  return {
    electronVersion: fixture.electron,
    fixtures: fixture.fixtures.length,
    actualNativeBinary: true,
    persistedAccountsInSmoke: true,
    realKeychainAccessed: false,
  };
}

export function jiraWorkflowItems(accountId, read = false) {
  return [
    { id: "workflow-comment", eventType: "mentioned", title: "합성 검토자님이 댓글에서 회원님을 언급했습니다",
      url: "https://team.atlassian.net/browse/DEMO-3?focusedCommentId=42", commentText: "QA 확인을 부탁드립니다." },
    { id: "workflow-qa", eventType: "updated", title: "합성 검토자님이 QA 상태 항목을 변경했습니다",
      jiraChanges: [{ fieldId: "customfield_qa", field: "QA 상태", from: "검토 중", to: "확인 완료" }] },
    { id: "workflow-status", eventType: "updated", title: "합성 검토자님이 상태 항목을 변경했습니다",
      jiraChanges: [{ fieldId: "status", field: "상태", from: "진행 중", to: "완료" }] },
    { id: "workflow-attachment", eventType: "updated", title: "합성 검토자님이 첨부파일 항목을 변경했습니다",
      jiraAttachmentChange: { addedCount: 1 },
      jiraChanges: [{ fieldId: "attachment", field: "첨부파일", from: "", to: "검증.png" }] },
  ].map((item, index) => ({ accountId, product: "jira", actorId: "synthetic-reviewer", actorName: "합성 검토자",
    url: "https://team.atlassian.net/browse/DEMO-3", subjectTitle: "합성 QA 상태 확인 작업", read,
    description: "실제 업무가 아닌 합성 확인 기록", timestamp: `2026-11-02T00:54:5${index}Z`, ...item }));
}

export function jiraTemplateMentionItems(accountId, read = false) {
  return [
    ...[0, 15, 30].map((seconds, index) => ({ id: `template-commit-${index + 1}`, seconds,
      actor: "합성 커밋 작성자", kind: "a commit", subject: `합성 묶음 커밋 ${index + 1}` })),
    { id: "template-other-actor", seconds: 15, actor: "다른 합성 작성자", kind: "a commit", subject: "다른 작성자의 합성 커밋" },
    { id: "template-mr", seconds: 15, actor: "합성 커밋 작성자", kind: "a merge request", subject: "합성 MR" },
  ].map(({ id, seconds, actor, kind, subject }, index) => ({
    id, accountId, product: "jira", actorId: "synthetic-integration", actorName: "합성 연동 봇",
    eventType: "jira-issue-comment", title: "합성 연동 봇님이 업무 항목에 댓글을 추가했습니다",
    subjectTitle: "합성 템플릿 묶음 검증", description: "실제 업무가 아닌 합성 자동 댓글",
    commentText: `${actor} mentioned this issue in ${kind} of Sample / App:\n\nfix(app): ${subject}`,
    url: `https://team.atlassian.net/browse/DEMO-4?focusedCommentId=${200 + index}`,
    timestamp: `2026-11-02T00:54:${String(seconds).padStart(2, "0")}Z`, read,
  }));
}

export async function startFixture(profile, executable, { failureCount = 2, itemCount = 1, readDelayMs = 0, includeWorkflow = false, includeTemplateMentions = false, includeFigma = false, workOverride } = {}) {
  const cipherFixture = JSON.parse(await fs.readFile(path.join(root, "src-tauri/tests/fixtures/electron44-safe-storage.json"), "utf8"));
  const derivedKey = pbkdf2Sync(cipherFixture.keychainPassword, "saltysalt", 1003, 16, "sha1").toString("base64");
  const encryptedToken = JSON.parse(execFileSync(executable, ["--storage", "encrypt"], {
    input: JSON.stringify({ key: derivedKey, value: "synthetic-only-token" }),
    encoding: "utf8",
  })).value;
  await fs.writeFile(path.join(profile, "accounts.json"), JSON.stringify({
    accounts: [
      {
        id: "sample-atlassian",
        provider: "atlassian",
        baseUrl: "https://home.atlassian.com",
        siteHostname: "team.atlassian.net",
        siteCloudId: "sample-cloud",
        username: "sample@example.test",
        userId: "self",
        name: "합성 Jira 계정",
        encryptedToken,
      },
      ...(includeFigma ? [{
        id: "sample-figma", provider: "figma", baseUrl: "https://api.figma.com",
        userId: "self", name: "합성 Figma 계정", encryptedToken,
        figmaFiles: ["SyntheticWorking", "SyntheticRestricted"],
      }] : []),
      {
        id: "sample-gitlab",
        provider: "gitlab",
        baseUrl: "https://git.example.test",
        userId: "self",
        name: "합성 GitLab 계정",
        encryptedToken,
      },
    ],
    settings: {
      keepWindowOnBlur: true,
      unreadOnly: false,
      hideOwnActivity: false,
      desktopNotifications: false,
    },
  }), { mode: 0o600 });
  const metrics = {
    gitlabAttempts: 0,
    atlassianReads: 0,
    readMutations: [],
    contextReads: 0,
    unexpectedNetwork: 0,
  };
  const save = () => fs.writeFile(path.join(profile, "metrics.json"), JSON.stringify(metrics));
  const issue = {
    key: "DEMO-1",
    title: "합성 Tauri 마이그레이션 검증",
    url: "https://team.atlassian.net/browse/DEMO-1",
    status: "진행 중",
    statusCategory: "indeterminate",
    assignedToMe: true,
    assignee: "예시 담당자",
    referenceKnown: true,
    mergeRequestLinks: [],
    links: [],
  };
  let read = false, gitlabRead = false;
  const templateReadStates = new Map();
  const pendingRequests = new Set();
  const server = createServer((request, response) => {
    const pending = handleRequest(request, response);
    pendingRequests.add(pending);
    void pending.finally(() => pendingRequests.delete(pending)).catch(() => {});
  });
  async function handleRequest(request, response) {
    try {
      let data = "";
      for await (const part of request) data += part;
      // The 500-item benchmark sends its full synthetic enrichment batch.
      assert.ok(Buffer.byteLength(data) < 4 * 1024 * 1024);
      const input = JSON.parse(data);
      const account = input.account;
      assert.equal(account.token, undefined);
      assert.equal(account.encryptedToken, undefined);
      let value;
      switch (input.method) {
        case "profile":
          value = {
            userId: account.userId,
            name: account.name,
            ...(account.siteHostname ? { siteHostname: account.siteHostname, siteCloudId: account.siteCloudId } : {}),
          };
          break;
        case "notifications":
          if (account.provider === "gitlab") {
            metrics.gitlabAttempts++;
            await save();
            await delay(500);
            if (metrics.gitlabAttempts <= failureCount) {
              response.end(JSON.stringify({ ok: false, error: { message: "합성 GitLab 연결 실패 " + metrics.gitlabAttempts } }));
              return;
            }
            value = {
              items: [{
                id: "sample-todo",
                accountId: account.id,
                product: "gitlab",
                title: "합성 검증 MR 리뷰 요청",
                description: "Sample / App",
                url: "https://git.example.test/sample/app/-/merge_requests/7",
                timestamp: "2026-11-02T01:00:00Z",
                read: gitlabRead,
              }],
              continuation: null,
            };
          } else if (account.provider === "figma") {
            value = {
              items: ["reply", "reaction"].map(eventType => ({
                id: `figma-${eventType}:SyntheticWorking:demo`,
                accountId: account.id, product: "figma", eventType,
                title: `합성 Figma ${eventType}`, read: false,
                timestamp: new Date().toISOString(),
                url: "https://www.figma.com/file/SyntheticWorking?comment-id=demo",
              })),
              figmaFileIssues: { SyntheticRestricted: "forbidden" },
            };
          } else {
            metrics.atlassianReads++;
            value = {
              items: [...Array.from({ length: itemCount }, (_, index) => ({
                id: index === 0 ? "sample-comment" : `sample-comment-${index}`,
                accountId: account.id,
                product: "jira",
                title: "연동 사용자님이 업무 항목에 댓글을 추가했습니다",
                subjectTitle: issue.title,
                description: issue.title,
                actorName: "연동 사용자",
                actorId: "integration",
                eventType: "jira-issue-comment",
                commentText: "예시 작성자 mentioned this issue in a commit of Sample / App:\n\nfeat(app): 합성 커밋을 확인한다",
                url: issue.url + `?focusedCommentId=${index + 1}`,
                timestamp: "2026-11-02T00:55:00Z",
                read,
              })), ...(includeWorkflow ? jiraWorkflowItems(account.id, read) : []),
              ...(includeTemplateMentions ? jiraTemplateMentionItems(account.id)
                .map(item => ({ ...item, read: templateReadStates.get(item.id) ?? false })) : [])],
              continuation: null,
            };
          }
          break;
        case "enrichNotificationComments":
          value = input.items;
          break;
        case "markRead":
          metrics.readMutations.push({ ids: input.ids, read: input.read });
          if (includeTemplateMentions && account.provider === "atlassian") {
            for (const id of input.ids.filter(id => id.startsWith("template-"))) templateReadStates.set(id, input.read);
          }
          if (readDelayMs > 0) await delay(readDelayMs);
          if (account.provider === "gitlab") gitlabRead = input.read;
          else read = input.read;
          value = null;
          break;
        case "work":
          value = workOverride ? await workOverride(account) : { issues: account.provider === "atlassian" ? [issue] : [], mergeRequests: [] };
          break;
        case "context":
          metrics.contextReads++;
          value = {
            issue,
            description: { text: "실제 업무가 아닌 합성 검증 데이터입니다.", truncated: false },
            comments: { total: 0, items: [], truncated: false, unavailable: false },
            changes: { items: [], truncated: false, unavailable: false },
          };
          break;
        default:
          metrics.unexpectedNetwork++;
          throw new Error("Unknown fixture method");
      }
      await save();
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ ok: true, value }));
    } catch {
      metrics.unexpectedNetwork++;
      await save();
      response.statusCode = 500;
      response.end("fixture failure");
    }
  }
  const close = async () => {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
    // Delayed handlers may still be saving metrics after their socket closes.
    await Promise.allSettled([...pendingRequests]);
  };
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    await save();
    return {
      configuration: { derivedKey, endpoint: `http://127.0.0.1:${server.address().port}/provider` },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
