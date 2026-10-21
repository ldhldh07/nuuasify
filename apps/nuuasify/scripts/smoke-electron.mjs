import { _electron as electron } from "playwright-core";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const output = path.resolve(root, "../../artifacts/nudge-rea-verification");
await fs.mkdir(output, { recursive: true });
const profile = await fs.mkdtemp(path.join(os.tmpdir(), "nudge-smoke-"));
const errors = [];
let app;
const executablePath =
  process.env.NUDGE_SMOKE_EXECUTABLE || require("electron");
const args = process.env.NUDGE_SMOKE_EXECUTABLE ? [] : [root];
const env = {
  ...process.env,
  NUDGE_TEST_USER_DATA: profile,
  NUDGE_DIAGNOSTIC_LOG: path.join(output, "runtime.log"),
};
delete env.ELECTRON_RUN_AS_NODE;
async function waitFor(check, label) {
  const deadline = Date.now() + 8000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
}
async function launch() {
  const logOffset = (await fs.readFile(env.NUDGE_DIAGNOSTIC_LOG, "utf8").catch(() => "")).length;
  app = await electron.launch({ executablePath, args, env, timeout: 30000 });
  const page = await app.firstWindow();
  page.on("pageerror", (error) => errors.push(error.message));
  await page
    .getByRole("button", { name: "계정 연결하기", exact: true })
    .waitFor();
  await waitFor(
    () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
    "prepared UI becomes visible",
  );
  await waitFor(async () => (await fs.readFile(env.NUDGE_DIAGNOSTIC_LOG, "utf8"))
    .slice(logOffset).includes("background-sync-started"), "background sync starts after UI");
  return page;
}
try {
  let page = await launch();
  const displayName = await page.title();
  assert.equal(await page.title(), "nuuasify");
  assert.equal(await page.locator(".brand").getAttribute("title"), "nuuasify");
  const identity = await app.evaluate(({ app }) => ({
    name: app.getName(),
    userData: app.getPath("userData"),
    appVersion: app.getVersion(),
  }));
  assert.equal(identity.name, "Nudge");
  assert.equal(identity.userData, profile);
  // Use the real native reopen event and original service method, without a live account.
  const openRefreshes = await app.evaluate(({ app, BrowserWindow }) => {
    const require = process
      .getBuiltinModule("node:module")
      .createRequire(`${app.getAppPath()}/package.json`);
    const {
      NotificationService,
    } = require("./electron/notification-service.cjs");
    const original = NotificationService.prototype.refreshOnOpen;
    let calls = 0;
    NotificationService.prototype.refreshOnOpen = function (...args) {
      calls++;
      return original.apply(this, args);
    };
    try {
      BrowserWindow.getAllWindows()[0].hide();
      app.emit("second-instance", {}, [], process.cwd());
      return calls;
    } finally {
      NotificationService.prototype.refreshOnOpen = original;
    }
  });
  assert.equal(openRefreshes, 1);
  if (process.env.NUDGE_MIGRATION_FIXTURE) {
    const fixture = JSON.parse(
      await fs.readFile(process.env.NUDGE_MIGRATION_FIXTURE, "utf8"),
    );
    const decrypted = await app.evaluate(
      ({ safeStorage }, cipher) =>
        safeStorage.decryptString(Buffer.from(cipher, "base64")),
      fixture.cipher,
    );
    assert.equal(decrypted, "nuuasify-synthetic-migration");
  }
  assert.deepEqual(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getSize(),
    ),
    [500, 400],
  );
  if (process.platform === "darwin") {
    assert.equal(await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].isVisibleOnAllWorkspaces()), true);
  }
  // Delay the renderer's readiness handshake across a real reload. Reopening
  // during this interval must not expose the empty native window.
  await page.addInitScript(() => {
    if (sessionStorage.getItem("readyGateTestDone")) return;
    window.testNativeRAF = window.requestAnimationFrame;
    window.testReadyFrames = [];
    window.requestAnimationFrame = (callback) => window.testReadyFrames.push(callback);
  });
  await page.reload();
  await app.evaluate(({ app }) => app.emit("second-instance", {}, [], process.cwd()));
  assert.equal(await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].isVisible()), false);
  await page.evaluate(() => {
    sessionStorage.setItem("readyGateTestDone", "yes");
    window.requestAnimationFrame = window.testNativeRAF;
    for (const callback of window.testReadyFrames) requestAnimationFrame(callback);
  });
  await waitFor(() => app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].isVisible()), "deferred reopen after UI readiness");
  await page.screenshot({ path: path.join(output, "01-onboarding.png") });
  await page
    .getByRole("button", { name: "계정 연결하기", exact: true })
    .click();
  assert.equal(
    await page.locator("#tokenInput").getAttribute("type"),
    "password",
  );
  await page.locator("#providerInput").selectOption("gitlab");
  await page.locator("#serverInput").fill("http://gitlab.example.com");
  await page.locator("#tokenInput").fill("synthetic-invalid-token");
  await page.getByRole("button", { name: "연결하기", exact: true }).click();
  await waitFor(
    () => page.locator("#accountError").isVisible(),
    "invalid host rejection",
  );
  assert.match(await page.locator("#accountError").innerText(), /https/);
  await page.screenshot({
    path: path.join(output, "02-account-validation.png"),
  });
  await page.getByRole("button", { name: "취소", exact: true }).click();
  assert.equal(await page.locator("#tokenInput").inputValue(), "");
  await page.getByRole("button", { name: /샘플 알림으로/ }).click();
  assert.equal(await page.locator(".product-header").count(), 3);
  assert.equal(await page.locator(".notification").count(), 5);
  assert.equal(await page.locator(".account-group").count(), 3);
  assert.equal(await page.locator(".account-header").count(), 0);
  assert.deepEqual(await page.locator(".product-header").evaluateAll(headers => headers.map(header => header.dataset.group)), ["product:jira", "product:gitlab", "product:confluence"]);
  assert.equal(await page.locator('.product-header[aria-expanded="true"]').count(), 3);
  assert.doesNotMatch(await page.locator("body").innerText(), /mattermost/i);
  assert.match(await page.locator("#syncStatus").innerText(), /데모/);
  await page.screenshot({ path: path.join(output, "03-grouped-inbox.png") });
  await page.getByRole("button", { name: "필터", exact: true }).click();
  assert.equal(await page.locator("#inboxModes").isHidden(), true);
  assert.equal(await page.locator("#unreadButton").isDisabled(), true);
  assert.equal(await page.locator("#unreadButton").getAttribute("aria-pressed"), "false");
  await page.locator("#unreadButton").dispatchEvent("click");
  await page.locator('[data-product="jira"]').check();
  await page.screenshot({ path: path.join(output, "06-filter-disabled-unread.png") });
  await page.getByRole("button", { name: "목록 보기", exact: true }).click();
  assert.equal(await page.locator("#unreadButton").isEnabled(), true);
  assert.equal(await page.locator("#unreadButton").getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator(".product-header").count(), 1);
  await page.getByRole("button", { name: "필터", exact: true }).click();
  await page.getByRole("button", { name: "초기화", exact: true }).click();
  await page.getByRole("button", { name: "목록 보기", exact: true }).click();
  await page.locator(".product-header").first().click();
  assert.equal(await page.locator(".notification:visible").count(), 3);
  await page.locator(".product-header").first().click();
  await page.getByRole("button", { name: "검색", exact: true }).click();
  await page.locator("#searchInput").fill("예약");
  assert.equal(await page.locator(".notification:visible").count(), 1);
  await page.locator("#searchInput").fill("");
  await page.getByRole("button", { name: "검색", exact: true }).click();
  await page.keyboard.press("j");
  assert.equal(await page.locator(".notification.keyboard-focus").count(), 1);
  assert.equal(await page.locator(".notification.keyboard-focus").getAttribute("data-item-id"), "demo-0");
  await page.keyboard.press("j");
  assert.equal(await page.locator(".notification.keyboard-focus").getAttribute("data-item-id"), "demo-1");
  await page.keyboard.press("j");
  assert.equal(await page.locator(".notification.keyboard-focus").getAttribute("data-item-id"), "demo-3");
  await page
    .getByRole("button", { name: "읽음으로 표시", exact: true })
    .first()
    .click();
  assert.equal(await page.locator(".notification").count(), 4);
  await page
    .getByRole("button", { name: "전체", exact: true })
    .click();
  assert.equal(await page.locator(".notification").count(), 5);
  assert.equal(await page.locator(".notification.read").count(), 1);
  assert.equal(await page.locator('.product-header[aria-expanded="false"]').count(), 3);
  assert.equal(await page.locator(".notification:visible").count(), 0);
  await page.screenshot({ path: path.join(output, "20-all-default-collapsed.png") });
  await page.locator("#unreadButton").click();
  assert.equal(await page.locator(".notification").count(), 4);
  assert.equal(await page.locator('.product-header[aria-expanded="true"]').count(), 3);
  await page.locator("#unreadButton").click();
  assert.equal(await page.locator(".notification").count(), 4);
  await page.locator("#allNotificationsButton").click();
  assert.equal(await page.locator(".notification").count(), 5);
  await page.evaluate(() => window.nudge.updateSettings({unreadOnly:false}));
  await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].hide());
  await waitFor(()=>app.evaluate(({BrowserWindow})=>!BrowserWindow.getAllWindows()[0].isVisible()),"native hidden before unread reopen");
  await app.evaluate(({app})=>app.emit("second-instance",{},[],process.cwd()));
  await waitFor(()=>page.locator("#unreadButton").getAttribute("aria-pressed").then(value=>value==="true"),"unread default on native reopen");
  assert.equal(await page.locator(".notification").count(),4);
  assert.equal(await page.locator('.product-header[aria-expanded="true"]').count(),3);
  await page.locator("#allNotificationsButton").click();
  await page.screenshot({ path: path.join(output, "13-inbox-view-modes.png") });
  await page
    .getByRole("button", { name: "보이는 알림 모두 읽기", exact: true })
    .click();
  assert.equal(await page.locator(".notification.read").count(), 5);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  assert.equal(await page.locator("#inboxModes").isHidden(), true);
  assert.equal(await page.locator("#unreadButton").isDisabled(), true);
  assert.match(await page.locator(".settings-footnote").innerText(), /30초/);
  await page
    .getByRole("checkbox", { name: "다른 창을 눌러도 유지", exact: true })
    .check();
  await waitFor(
    () =>
      page
        .getByRole("checkbox", { name: "다른 창을 눌러도 유지", exact: true })
        .isChecked(),
    "settings saved",
  );
  await page.screenshot({ path: path.join(output, "04-settings.png") });
  await page.getByRole("button", { name: "계정 관리", exact: true }).click();
  assert.match(
    await page.locator("#content").innerText(),
    /아직 연결한 계정이 없어요/,
  );
  await page.getByRole("button", { name: "데모 끝내기", exact: true }).click();
  await page.getByRole("button", { name: "알림", exact: true }).click();
  assert.match(
    await page.locator("#syncStatus").innerText(),
    /연결된 계정 없음/,
  );
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send("nudge:changed", {
      accounts: ["one", "two"].map(id => ({ id, name: "Same user", provider: "gitlab", baseUrl: `https://${id}.example.invalid`, lastSyncAt: 1234 })),
      notifications: ["one", "two"].map(id => ({ id, accountId: id, product: "gitlab", title: `Review ${id}`, read: false, timestamp: new Date().toISOString() })),
      online: true,
    });
  });
  await waitFor(() => page.locator(".account-header").count().then(count => count === 2), "multiple accounts are disambiguated under one service");
  assert.equal(await page.locator(".product-header").count(), 1);
  assert.deepEqual(await page.locator(".account-host").allTextContents(), ["one.example.invalid", "two.example.invalid"]);
  await page.screenshot({ path: path.join(output, "19-multi-account-service.png") });
  await app.evaluate(async ({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send("nudge:changed", {
      accounts: [
        {
          id: "synthetic",
          name: "Test",
          provider: "gitlab",
          baseUrl: "https://gitlab.example.com",
          lastSyncAt: 1234,
          error: "인증을 확인해 주세요.",
        },
      ],
      notifications: [
        {
          id: "xss",
          accountId: "synthetic",
          product: "gitlab",
          read: false,
          title: '<img src=x onerror="window.executed=true">',
          description: "synthetic",
          timestamp: new Date().toISOString(),
        },
      ],
      online: false,
    });
  });
  await waitFor(
    () =>
      page
        .locator(".notification")
        .count()
        .then((count) => count === 1),
    "synthetic error-state rendering",
  );
  assert.equal(await page.locator("#content img").count(), 0);
  assert.match(await page.locator(".notification-title").innerText(), /<img/);
  assert.match(await page.locator("#syncStatus").innerText(), /오프라인/);
  assert.match(await page.locator("#content .error-message").innerText(), /^GitLab · /);
  await page.screenshot({ path: path.join(output, "05-offline-error.png") });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send("nudge:changed", {
    accounts: [{ id: "unavailable", name: "Test", provider: "gitlab", error: "서비스에 연결할 수 없어요." }],
    notifications: [], online: true,
  }));
  await waitFor(() => page.locator("#content .error-message").innerText().then(text => text.includes("서비스에 연결할 수 없어요")), "connection errors remain visible without any service rows");
  assert.equal(await page.locator(".product-header").count(), 0);
  // Cached empty inboxes keep the same layout throughout background polling.
  for (const syncing of [false, true, false]) {
    await app.evaluate(({ BrowserWindow }, syncing) => {
      BrowserWindow.getAllWindows()[0].webContents.send("nudge:changed", {
        accounts: [{ id: "cached-empty", name: "Test", provider: "gitlab", lastSyncAt: 1234, syncing }],
        notifications: [], online: true,
      });
    }, syncing);
    await waitFor(async () =>
      await page.locator("#refreshButton").getAttribute("aria-busy") === String(syncing)
      && (await page.locator("#content").innerText()).includes("모두 확인했어요"),
    "background sync state");
    assert.equal(await page.locator(".account-header").count(), 0);
    assert.match(await page.locator("#content").innerText(), /모두 확인했어요/);
  }
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send("nudge:changed", {
      accounts: [{ id: "initial-empty", name: "Test", provider: "gitlab", lastSyncAt: null, syncing: true }],
      notifications: [], online: true,
    });
  });
  await waitFor(() => page.locator("#content").innerText()
    .then(text => text.includes("알림을 가져오고 있어요")), "initial sync loading");
  assert.equal(await page.locator(".account-header").count(), 0);
  assert.equal(await page.locator("#totalCount").innerText(),"");
  assert.equal(await page.locator("#totalCount.skeleton-count").count(),1);
  assert.equal(await page.locator(".skeleton-notification").count(),3);
  await page.screenshot({path:path.join(output,"17-inbox-loading-skeleton.png")});
  // These writes and external links stay inside the temporary synthetic profile.
  await page.locator("#allNotificationsButton").click();
  await page.evaluate(() => window.nudge.updateSettings({ markAsReadOnOpen: false }));
  await app.evaluate(({ app, BrowserWindow, shell }) => {
    const require = process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    const { NotificationService } = require("./electron/notification-service.cjs");
    globalThis.bundleReadOriginal = NotificationService.prototype.markRead;
    globalThis.bundleOpenOriginal = shell.openExternal;
    globalThis.bundleWrites = [];
    globalThis.bundleOpened = [];
    const now = Date.now();
    globalThis.bundleFixture = {
      accounts: [{ id: "bundle-test", name: "테스트 사용자 · Atlassian", provider: "atlassian", baseUrl: "https://home.atlassian.com", lastSyncAt: now }],
      notifications: [0, 2, 4, 31].map((seconds, i) => ({
        id: `comment-${i}`, accountId: "bundle-test", product: "jira", actorName: "샘플 작성자",
        eventType: "comment", category: "work", subjectTitle: "예제 화면 필드 반영",
        title: "샘플 작성자 님이 업무 항목에 댓글을 추가했습니다", description: "샘플 작성자 · 예제 화면 필드 반영",
        url: `https://team.example.invalid/browse/DEMO-2424?focusedCommentId=${i}`,
        timestamp: new Date(now - 60000 + seconds * 1000).toISOString(), read: i === 1,
      })), online: true,
    };
    NotificationService.prototype.markRead = async function (accountId, ids, read) {
      globalThis.bundleWrites.push({ accountId, ids, read });
      globalThis.bundleFixture.notifications = globalThis.bundleFixture.notifications.map(item =>
        item.accountId === accountId && ids.includes(item.id) ? { ...item, read } : item);
      return { ...this.snapshot(), ...globalThis.bundleFixture };
    };
    shell.openExternal = async (url) => { globalThis.bundleOpened.push(url); };
    BrowserWindow.getAllWindows()[0].webContents.send("nudge:changed", globalThis.bundleFixture);
  });
  await page.locator("[data-bundle]").waitFor({state:"attached"});
  const jiraService = page.locator('[data-group="product:jira"]');
  assert.equal(await jiraService.getAttribute("aria-expanded"), "false");
  await jiraService.click();
  await page.locator("[data-bundle]").waitFor();
  await page.locator("#allNotificationsButton").click();
  assert.equal(await jiraService.getAttribute("aria-expanded"), "true");
  await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.send("nudge:changed",globalThis.bundleFixture));
  assert.equal(await jiraService.getAttribute("aria-expanded"), "true");
  await jiraService.click();
  await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.send("nudge:changed",globalThis.bundleFixture));
  assert.equal(await jiraService.getAttribute("aria-expanded"), "false");
  await jiraService.click();
  assert.equal(await page.locator(".bundle-summary").count(), 1);
  assert.equal(await page.locator(".notification:visible").count(), 2);
  assert.match(await page.locator(".bundle-title").innerText(), /DEMO-2424 · 댓글 3개/);
  assert.match(await page.locator(".bundle-note").innerText(), /읽지 않음 2개/);
  await page.screenshot({ path: path.join(output, "08-nuua-comment-bundle.png") });
  await page.locator("[data-bundle]").click();
  assert.equal(await page.locator(".bundle-children .notification:visible").count(), 3);
  await page.locator(".bundle-children .open-notification").first().click();
  assert.deepEqual(await app.evaluate(() => globalThis.bundleOpened), [
    "https://team.example.invalid/browse/DEMO-2424?focusedCommentId=2",
  ]);
  assert.deepEqual(await app.evaluate(() => globalThis.bundleWrites), []);
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  assert.equal(await page.locator(".bundle-summary.keyboard-focus").count(), 1);
  await page.keyboard.press("Enter");
  assert.equal(await page.locator(".bundle-children .notification:visible").count(), 0);
  await page.getByRole("button", { name: "묶음 3개 모두 읽음으로 표시", exact: true }).click();
  await waitFor(() => page.locator(".bundle-summary.read").count().then(n => n === 1), "bundle read state");
  assert.deepEqual(await app.evaluate(() => globalThis.bundleWrites), [
    { accountId: "bundle-test", ids: ["comment-2", "comment-1", "comment-0"], read: true },
  ]);
  await page.getByRole("button", { name: "묶음 3개 모두 읽지 않음으로 표시", exact: true }).click();
  await waitFor(() => page.locator(".bundle-summary.read").count().then(n => n === 0), "bundle unread state");
  assert.match(await page.locator(".bundle-note").innerText(), /읽지 않음 3개/);
  await page.keyboard.press("e");
  await waitFor(() => page.locator(".bundle-summary.read").count().then(n => n === 1), "keyboard bundle read");
  await page.evaluate(() => { window.testRefreshIcon = document.querySelector("#refreshButton .icon"); });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send("nudge:changed", {
    ...globalThis.bundleFixture,
    accounts: globalThis.bundleFixture.accounts.map(account => ({ ...account, syncing: true })),
  }));
  await waitFor(() => page.locator("#refreshButton").getAttribute("aria-busy").then(v => v === "true"), "refresh status");
  assert.equal(await page.evaluate(() => window.testRefreshIcon === document.querySelector("#refreshButton .icon")), true);
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.jiraBundleFixture = structuredClone(globalThis.bundleFixture);
    const started = Date.now() - 180000;
    globalThis.bundleFixture = { ...globalThis.bundleFixture, notifications: [0, .1, 50, 74].map((seconds, i) => ({
      id: `cf-${i}`, accountId: "bundle-test", product: "confluence", actorName: "샘플 작성자",
      eventType: "page-update", title: "샘플 작성자 님이 페이지를 업데이트했습니다", subjectTitle: `샘플 문서 ${i}`,
      url: `https://team.example.invalid/wiki/spaces/DEMO/pages/${100 + i}`, timestamp: new Date(started + seconds * 1000).toISOString(), read: i === 1,
    })) };
    BrowserWindow.getAllWindows()[0].webContents.send("nudge:changed", globalThis.bundleFixture);
  });
  await waitFor(() => page.locator(".bundle-title").innerText().then(text => text.includes("페이지 업데이트 4개")), "Confluence multi-page bundle");
  assert.equal(await page.locator('[data-group="product:confluence"]').getAttribute("aria-expanded"),"false");
  await page.locator('[data-group="product:confluence"]').click();
  assert.match(await page.locator(".bundle-note").innerText(), /2분 이내/);
  await page.locator("[data-bundle]").click();
  assert.equal(await page.locator(".bundle-children .notification:visible").count(), 4);
  await page.locator(".bundle-children .open-notification").first().click();
  assert.equal((await app.evaluate(() => globalThis.bundleOpened)).at(-1), "https://team.example.invalid/wiki/spaces/DEMO/pages/103");
  await page.getByRole("button", { name: "묶음 4개 모두 읽음으로 표시", exact: true }).click();
  await waitFor(() => page.locator(".bundle-summary.read").count().then(n => n === 1), "Confluence bundle read");
  assert.deepEqual((await app.evaluate(() => globalThis.bundleWrites)).at(-1).ids, ["cf-3", "cf-2", "cf-1", "cf-0"]);
  await page.keyboard.press("j");await page.keyboard.press("Enter");
  assert.equal(await page.locator(".bundle-children .notification:visible").count(), 0);
  await page.screenshot({ path: path.join(output, "12-confluence-bundle.png") });
  await app.evaluate(() => { globalThis.bundleFixture = globalThis.jiraBundleFixture; });
  await app.evaluate(({ app, shell, BrowserWindow }) => {
    const require = process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    require("./electron/notification-service.cjs").NotificationService.prototype.markRead = globalThis.bundleReadOriginal;
    shell.openExternal = globalThis.bundleOpenOriginal;
    BrowserWindow.getAllWindows()[0].webContents.send("nudge:changed", { accounts: [], notifications: [], online: true });
  });
  // Work queries and opened links use synthetic state inside this temporary app.
  await app.evaluate(({ app, shell, BrowserWindow }) => {
    const require = process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    const { WorkService } = require("./electron/work-service.cjs");
    const { NotificationService } = require("./electron/notification-service.cjs");
    globalThis.workOriginal = { refresh: WorkService.prototype.refresh, snapshot: WorkService.prototype.snapshot, open: shell.openExternal, feed: NotificationService.prototype.refreshOnOpen };
    NotificationService.prototype.refreshOnOpen = () => new Promise(resolve => { globalThis.finishWorkFeed = resolve; });
    const issue = (key, patch = {}) => ({ key, title: "Synthetic task", url: `https://team.example.invalid/browse/${key}`, assignedToMe: true, assignee: "Test", status: "진행 중", statusCategory: "indeterminate", links: [], ...patch });
    globalThis.workFixture = { loaded: true, online: true, accounts: [
      { accountId: "bundle-test", provider: "atlassian", lastSyncAt: Date.now(), issues: [issue("DEMO-2424", { parent: {key:"DEMO-100",title:"Parent initiative with a longer summary that should truncate cleanly",url:"https://team.example.invalid/browse/DEMO-100"}, referencedByMe: true, mergeRequestLinks: [{url:"https://git.example.invalid/team/web/-/merge_requests/1",iid:1,project:"team/web",source:"comment",commentUrl:"https://team.example.invalid/browse/DEMO-2424?focusedCommentId=42"}] }), issue("DEMO-999", { assignedToMe: false, reportedByMe: true, statusCategory: "done", status: "완료" })] },
      { accountId: "work-gitlab", provider: "gitlab", lastSyncAt: Date.now(), mergeRequests: [
        { id: "linked", accountId: "work-gitlab", iid: 1, project: "example-web", title: "Linked MR", state:"opened", metadataKnown:true, url: "https://git.example.invalid/team/web/-/merge_requests/1", linkedKeys: ["DEMO-2424"], reviewerAssigned: true, reviewState: "unreviewed", pipelineStatus: "success" },
        { id:"historical", accountId:"work-gitlab", iid:3, project:"example-web", title:"Historical MR", state:"merged", linkedKeys:["DEMO-2424"], reviewerAssigned:true, reviewState:"unreviewed", url:"https://git.example.invalid/team/web/-/merge_requests/3" },
        { id: "unlinked", accountId: "work-gitlab", iid: 2, project: "example-ds", title: "Standalone MR", url: "https://git.example.invalid/team/web/-/merge_requests/2", linkedKeys: [], reviewerAssigned: true, reviewState: "unknown" },
      ] },
    ] };
    WorkService.prototype.snapshot = () => globalThis.workFixture;
    WorkService.prototype.refresh = () => new Promise(resolve => { globalThis.finishWork = () => resolve(globalThis.workFixture); });
    globalThis.workOpened = [];
    shell.openExternal = async url => { globalThis.workOpened.push(url); };
    BrowserWindow.getAllWindows()[0].webContents.send("nudge:changed", { ...globalThis.bundleFixture, notifications: globalThis.bundleFixture.notifications.map(item => ({ ...item, read: true })) });
  });
  await page.getByRole("button", { name: "업무", exact: true }).click();
  await page.getByRole("status", { name:"담당 업무와 리뷰 요청을 가져오고 있어요.", exact:true }).waitFor();
  assert.equal(await page.locator(".work-tabs .skeleton-count").count(),3);
  assert.equal(await page.locator(".skeleton-card").count(),2);
  await page.screenshot({path:path.join(output,"16-work-loading-skeleton.png")});
  assert.equal(await page.locator(".work-tabs .skeleton-count").first().evaluate(el=>getComputedStyle(el).animationName),"skeleton-pulse");
  await page.emulateMedia({reducedMotion:"reduce"});
  assert.equal(await page.locator(".work-tabs .skeleton-count").first().evaluate(el=>getComputedStyle(el).animationName),"none");
  await page.emulateMedia({reducedMotion:"no-preference"});
  await waitFor(() => app.evaluate(() => typeof globalThis.finishWorkFeed === "function"), "work waits for initial feed");
  assert.equal(await app.evaluate(() => typeof globalThis.finishWork), "undefined");
  await app.evaluate(() => globalThis.finishWorkFeed());
  await waitFor(() => app.evaluate(() => typeof globalThis.finishWork === "function"), "work starts after initial feed");
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.send("nudge:work-changed",{...globalThis.workFixture,accounts:[globalThis.workFixture.accounts[0],{provider:"gitlab",lastSyncAt:null,loading:true,mergeRequests:[]}]}));
  await waitFor(()=>page.locator(".work-card").count().then(n=>n===1),"partial Jira work stays visible while GitLab loads");
  assert.equal(await page.locator(".work-tabs .skeleton-count").count(),3);
  assert.equal(await page.locator(".skeleton-card").count(),0);
  await app.evaluate(() => globalThis.finishWork());
  await waitFor(() => page.locator(".work-card").count().then(n => n === 1), "my work excludes review-only cards");
  assert.equal(await page.locator(".work-tabs .skeleton-count").count(),0);
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.send("nudge:work-changed",{...globalThis.workFixture,accounts:globalThis.workFixture.accounts.map(account=>({...account,loading:true}))}));
  assert.equal(await page.locator(".work-card").count(),1);
  assert.equal(await page.locator(".work-tabs .skeleton-count").count(),0);
  assert.equal(await page.locator("#inboxModes").isHidden(), true);
  assert.equal(await page.locator("#unreadButton").isDisabled(), true);
  assert.doesNotMatch(await page.locator(".workboard").innerText(), /리뷰 지정 · 상태 미확인/);
  await page.locator('[data-work-mode="reviews"]').click();
  assert.equal(await page.locator(".work-card").count(),2);
  assert.match(await page.locator(".workboard").innerText(), /리뷰 지정 · 상태 미확인/);
  assert.doesNotMatch(await page.locator(".workboard").innerText(), /Historical MR/);
  await page.screenshot({path:path.join(output,"15-review-requests.png")});
  await page.locator('[data-work-mode="mine"]').click();
  assert.match(await page.locator(".workboard").innerText(), /빌드 성공/);
  assert.match(await page.locator(".work-tabs").innerText(), /내 업무/);
  assert.doesNotMatch(await page.locator(".work-tabs").innerText(), /내 차례/);
  await page.screenshot({ path: path.join(output, "10-work-my-turn.png") });
  await page.locator('[data-work-mode="tickets"]').click();
  assert.equal(await page.locator(".work-card").count(), 3);
  assert.equal(await page.locator(".work-card-heading [data-role=reporter]").count(), 1);
  assert.equal(await page.locator(".work-card-heading [data-role=reference]").count(), 1);
  assert.equal(await page.locator(".work-card-heading [data-role=assignee]").count(), 1);
  const workCard = page.locator('[data-work-card="https://team.example.invalid:DEMO-2424"]');
  assert.equal(await workCard.locator(":scope > .work-card-heading > .work-status").evaluate(el => getComputedStyle(el).whiteSpace), "nowrap");
  assert.equal(await workCard.getByRole("button", { name: "티켓 열기", exact: true }).count(),0);
  const writesBeforeParent = await app.evaluate(() => globalThis.bundleWrites.length);
  await workCard.locator(".work-parent-link").click();
  assert.equal(await app.evaluate(() => globalThis.bundleWrites.length), writesBeforeParent);
  assert.equal(await workCard.locator(".work-parent-link").evaluate(el => el.scrollWidth > el.clientWidth), true);
  await workCard.locator("button.work-key").click();
  await workCard.locator(".work-title-link").click();
  assert.deepEqual(await app.evaluate(() => globalThis.workOpened), ["https://team.example.invalid/browse/DEMO-100", ...Array(2).fill("https://team.example.invalid/browse/DEMO-2424")]);
  assert.equal(await workCard.locator(".work-mr").count(), 2);
  assert.doesNotMatch(await workCard.innerText(), /댓글에서 연결/);
  assert.match(await workCard.innerText(), /병합됨/);
  await workCard.getByRole("button", { name:"Linked MR", exact:true }).click();
  assert.equal(await workCard.getByRole("button", { name:"연결 댓글", exact:true }).count(),0);
  assert.deepEqual((await app.evaluate(() => globalThis.workOpened)).slice(3), ["https://git.example.invalid/team/web/-/merge_requests/1"]);
  const writesBeforeWork = await app.evaluate(() => globalThis.bundleWrites.length);
  const workDisclosure = workCard.locator(".work-disclosure-row [data-work-expand]");
  assert.equal(await workDisclosure.getAttribute("aria-expanded"), "false");
  assert.deepEqual(await workDisclosure.evaluate(el => ({
    background: getComputedStyle(el).backgroundColor,
    border: getComputedStyle(el).borderTopWidth,
    arrow: getComputedStyle(el.querySelector("svg")).transform,
  })), { background: "rgba(0, 0, 0, 0)", border: "0px", arrow: "matrix(0, 1, -1, 0, 0, 0)" });
  await workDisclosure.hover();
  assert.deepEqual(await workDisclosure.evaluate(el => ({
    label: getComputedStyle(el.querySelector(".work-disclosure-label")).textDecorationLine,
    action: getComputedStyle(el.querySelector(".work-disclosure-action")).textDecorationLine,
    separated: el.querySelector(".work-disclosure-action").getBoundingClientRect().left > el.querySelector(".work-disclosure-label").getBoundingClientRect().right + 20,
  })), { label: "none", action: "underline", separated: true });
  await page.keyboard.press("Tab");
  await workDisclosure.focus();
  assert.equal(await workDisclosure.evaluate(el => el.matches(":focus-visible")), true);
  await workDisclosure.press("Enter");
  assert.equal(await workCard.locator(".work-events > div").count(), 4);
  assert.equal(await workDisclosure.getAttribute("aria-expanded"), "true");
  const bottomDisclosure = workCard.getByRole("button", { name:"알림 접기", exact:true });
  assert.deepEqual(await bottomDisclosure.evaluate(el => ({
    background: getComputedStyle(el).backgroundColor,
    arrow: getComputedStyle(el.querySelector("svg")).transform,
  })), { background: "rgba(0, 0, 0, 0)", arrow: "matrix(0, -1, 1, 0, 0, 0)" });
  await page.screenshot({ path: path.join(output, "18-work-text-disclosure.png") });
  await bottomDisclosure.press("Space");
  assert.equal(await workCard.locator(".work-events").count(), 0);
  assert.equal(await workDisclosure.getAttribute("aria-expanded"), "false");
  assert.equal(await app.evaluate(() => globalThis.bundleWrites.length), writesBeforeWork);
  if (await page.locator("#searchRow").isHidden()) await page.locator("#searchButton").click();
  await page.locator("#searchInput").fill("example-ds");
  assert.equal(await page.locator(".work-card").count(), 1);
  await page.locator("#searchInput").fill("");
  await page.locator("#searchButton").click();
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.workFixture.accounts[1].mergeRequests[0].state="merged";
    globalThis.workFixture.accounts[1].error = "업무 조회 권한을 확인해 주세요.";
    BrowserWindow.getAllWindows()[0].webContents.send("nudge:work-changed", globalThis.workFixture);
  });
  await page.getByText(/GitLab 업무 · 업무 조회 권한/).waitFor();
  await workCard.getByRole("button",{name:"Jira 상태 확인",exact:true}).click();
  assert.equal((await app.evaluate(()=>globalThis.workOpened)).at(-1),"https://team.example.invalid/browse/DEMO-2424");
  assert.equal(await app.evaluate(() => globalThis.bundleWrites.length), writesBeforeWork);
  assert.equal(await page.locator(".work-card").count(), 3);
  await page.screenshot({ path: path.join(output, "11-work-partial-error.png") });
  await app.evaluate(({ app, shell, BrowserWindow }) => {
    const require = process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    const { WorkService } = require("./electron/work-service.cjs");
    require("./electron/notification-service.cjs").NotificationService.prototype.refreshOnOpen = globalThis.workOriginal.feed;
    WorkService.prototype.refresh = globalThis.workOriginal.refresh;
    WorkService.prototype.snapshot = globalThis.workOriginal.snapshot;
    shell.openExternal = globalThis.workOriginal.open;
    BrowserWindow.getAllWindows()[0].webContents.send("nudge:changed", { accounts: [], notifications: [], online: true });
  });
  const encryption = await app.evaluate(({ safeStorage }) => ({
    available: safeStorage.isEncryptionAvailable(),
    roundtrip: safeStorage.decryptString(
      safeStorage.encryptString("synthetic-canary"),
    ),
  }));
  assert.equal(encryption.available, true);
  assert.equal(encryption.roundtrip, "synthetic-canary");
  await page.keyboard.press("Escape");
  await waitFor(
    () =>
      app.evaluate(
        ({ BrowserWindow }) => !BrowserWindow.getAllWindows()[0].isVisible(),
      ),
    "Escape hides window",
  );
  await app.close();
  page = await launch();
  await page.getByRole("button", { name: "설정", exact: true }).click();
  assert.equal(
    await page
      .getByRole("checkbox", { name: "다른 창을 눌러도 유지", exact: true })
      .isChecked(),
    true,
  );
  await app.evaluate(async ({ BrowserWindow }) => {
    const popup = BrowserWindow.getAllWindows()[0];
    globalThis.testPopup = popup;
    globalThis.testOtherWindow = new BrowserWindow({
      width: 150,
      height: 100,
      show: true,
    });
    await globalThis.testOtherWindow.loadURL("data:text/html,<title>Focus target</title>Focus target");
    globalThis.testOtherWindow.focus();
  });
  await waitFor(() => app.evaluate(() => globalThis.testOtherWindow.isFocused()), "other window takes focus");
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(
    await app.evaluate(() => globalThis.testPopup.isVisible()),
    true,
  );
  await app.evaluate(() => {
    globalThis.testOtherWindow.close();
    globalThis.testPopup.show();
    globalThis.testPopup.focus();
  });
  await page
    .getByRole("checkbox", { name: "다른 창을 눌러도 유지", exact: true })
    .uncheck();
  await waitFor(async () => JSON.parse(await fs.readFile(path.join(profile, "accounts.json"), "utf8"))
    .settings.keepWindowOnBlur === false, "blur preference persisted");
  await page.getByRole("button", { name: "알림", exact: true }).click();
  await app.evaluate(async ({ BrowserWindow }) => {
    globalThis.testOtherWindow = new BrowserWindow({
      width: 150,
      height: 100,
      show: true,
    });
    await globalThis.testOtherWindow.loadURL("data:text/html,<title>Focus target</title>Focus target");
    globalThis.testOtherWindow.focus();
  });
  await waitFor(() => app.evaluate(() => globalThis.testOtherWindow.isFocused()), "blur focus target ready");
  await waitFor(
    () => app.evaluate(() => !globalThis.testPopup.isVisible()),
    "blur hides window",
  );
  await app.evaluate(() => globalThis.testOtherWindow.close());
  const crashLogOffset = (await fs.readFile(env.NUDGE_DIAGNOSTIC_LOG, "utf8")).length;
  const rendererCrashed = page.waitForEvent("crash");
  await app.evaluate(({ app }) => {
    app.emit("second-instance", {}, [], process.cwd());
    globalThis.testPopup.webContents.forcefullyCrashRenderer();
  });
  await rendererCrashed;
  await waitFor(async () => {
    const log = (await fs.readFile(env.NUDGE_DIAGNOSTIC_LOG, "utf8")).slice(crashLogOffset);
    return log.includes("renderer-gone") && log.includes("renderer-ready");
  }, "renderer crash recovery");
  assert.equal(await app.evaluate(() => globalThis.testPopup.webContents.executeJavaScript(
    'Boolean(document.querySelector(".welcome .primary"))',
  )), true);
  await waitFor(() => app.evaluate(() =>
    globalThis.testPopup.isVisible()), "recovered renderer is visible");
  await app.evaluate(async (_electron, screenshotPath) => {
    const capture = await globalThis.testPopup.webContents.capturePage();
    process.getBuiltinModule("fs").writeFileSync(screenshotPath, capture.toPNG());
  }, path.join(output, "07-renderer-recovered.png"));
  await app.evaluate(({ app }) => {
    globalThis.testPopup.hide();
    app.emit("activate", {}, false);
  });
  assert.equal(await app.evaluate(() => globalThis.testPopup.isVisible()), true);
  assert.deepEqual(errors, []);
  await fs.writeFile(
    path.join(output, "result.json"),
    JSON.stringify(
      {
        passed: true,
        executablePath,
        appVersion: identity.appVersion,
        displayName,
        legacyEncryptionVerified: Boolean(process.env.NUDGE_MIGRATION_FIXTURE),
        checks: [
          "onboarding",
          "native reopen refresh",
          "all-workspaces popover",
          "deferred open until renderer ready",
          "renderer crash recovery",
          "launcher activation reopen",
          "credential validation",
          "explicit demo",
          "account/product grouping",
          "collapse",
          "search",
          "keyboard navigation",
          "read/unread",
          "bulk read",
          "inbox-only explicit all/unread modes, stable selection and product filter",
          "30-second comment bundle, expand and original links",
          "two-minute Confluence multi-page bundle, original links, group read and keyboard",
          "explicit bundle read/unread and keyboard navigation",
          "refresh icon continuity and busy state",
          "stable empty inbox during background sync and initial loading",
          "work cards link exact Jira keys, MR state and original events",
          "my turn keeps assigned work after reading notifications and opens without marking read",
          "work loading, search, unknown review state and retained cards on partial failure",
          "reporter and cc reference relationships are distinct from assignee actions",
          "MR title, state, deduplication and original MR links without provenance labels or comment buttons",
          "bottom collapse closes ticket notifications without remote writes",
          "work and pending reviews have separate tabs",
          "native reopen defaults to unread even when legacy setting is all",
          "role badges, Jira title/key links and conditional post-merge guidance",
          "cold count/list skeletons, partial work loading, cached refresh and reduced motion",
          "offline/error state",
          "XSS escaping",
          "settings persistence",
          "macOS safeStorage",
          "Escape hide",
          "blur hide",
          "keep-on-blur",
        ],
        rendererErrors: errors,
      },
      null,
      2,
    ),
  );
  console.log(`Electron smoke passed: ${output}`);
} catch (cause) {
  if (app) {
    try {
      const page = (await app.windows())[0];
      if (page)
        await page.screenshot({ path: path.join(output, "failure.png") });
    } catch {}
  }
  throw cause;
} finally {
  if (app) await app.close().catch(() => {});
  await fs.rm(profile, { recursive: true, force: true });
}
