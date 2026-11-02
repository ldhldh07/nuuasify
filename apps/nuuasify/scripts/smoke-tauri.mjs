import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, execFile, execFileSync } from "node:child_process";
import { pbkdf2Sync } from "node:crypto";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);

async function checkNativeCipher(executable, profile, serviceRoot) {
  const fixture = JSON.parse(await fs.readFile(path.join(root, "src-tauri/tests/fixtures/electron44-safe-storage.json"), "utf8"));
  const { createNativeEncryption } = require(path.join(serviceRoot, "runtime/encryption.cjs"));
  const { AccountStore } = require(path.join(serviceRoot, "electron/storage/account-store.cjs"));
  const derivedKey = pbkdf2Sync(fixture.keychainPassword, "saltysalt", 1003, 16, "sha1").toString("base64");
  let lookups = 0;
  const encryption = createNativeEncryption(executable, (file, args, options) => {
    if (["key-existing", "key-create"].includes(args[1])) {
      lookups++;
      return JSON.stringify({ value: derivedKey });
    }
    // Only the Keychain lookup is substituted. The signed app's native crypto
    // and the production Node adapter communicate through their real pipes.
    return execFileSync(file, args, options);
  });
  for (const item of fixture.fixtures) {
    assert.equal(encryption.encryptString(item.plaintext).toString("base64"), item.ciphertext);
    assert.equal(encryption.decryptString(Buffer.from(item.ciphertext, "base64")), item.plaintext);
  }
  const store = new AccountStore(path.join(profile, "cipher-proof"), encryption);
  const token = fixture.fixtures[0].plaintext;
  const id = store.add({ provider:"gitlab",baseUrl:"https://git.example.test",token }, {userId:"synthetic",name:"합성 계정"});
  assert.equal(new AccountStore(store.directory, encryption).credentials(id).token, token);
  assert.equal(lookups, 1, "Derived key lookup must be cached across operations");
  assert.equal(JSON.stringify(store.accounts()).includes(token), false);
  return { electronVersion:fixture.electron, fixtures:fixture.fixtures.length, persistedRoundTrip:true, derivedKeyLookups:lookups, realKeychainAccessed:false };
}

function parseOptions(args) {
  const options = {
    app: path.join(root, "src-tauri/target/release/bundle/macos/nuuasify.app"),
    output: path.resolve(root, "../../.workflow/tauri-migration/smoke"),
  };
  for (let index = 0; index < args.length; index += 2) {
    if (!["--app", "--output"].includes(args[index]) || !args[index + 1]) throw new Error("Usage: smoke-tauri.mjs [--app APP_PATH] [--output DIRECTORY]");
    options[args[index].slice(2)] = path.resolve(args[index + 1]);
  }
  return options;
}

async function waitFor(check, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (true) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await delay(50);
  }
}

// Executed inside the packaged WKWebView. All actions use the real renderer,
// Tauri command bridge and service process, with an isolated synthetic provider.
async function rendererChecks() {
  if (window.__nuuasifySmokeStarted) return;
  window.__nuuasifySmokeStarted = true;
  const errors = [];
  window.addEventListener("error", event => errors.push(String(event.message)));
  window.addEventListener("unhandledrejection", event => errors.push(String(event.reason?.message || event.reason)));
  const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  const check = (value, message) => { if (!value) throw new Error(message); };
  const wait = async (predicate, message, timeout = 20000) => {
    const deadline = Date.now() + timeout;
    while (true) {
      const value = await predicate();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`Timed out: ${message}`);
      await sleep(40);
    }
  };
  const $ = selector => document.querySelector(selector);
  const native = (method, ...args) => window.__TAURI__.core.invoke("desktop_request", { method, args });
  const click = selector => { const element = $(selector); check(element, `Missing ${selector}`); element.click(); };
  const screenshots = [];
  const nativeWindows = [];
  const capture = async name => {
    await Promise.race([new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))), sleep(300)]);
    await sleep(150);
    // Remote Macs can have an occluded display. Finish finite animations so a
    // native WebView snapshot shows the committed state rather than a paused transition.
    if (document.visibilityState === "hidden") {
      for (const animation of document.getAnimations()) {
        if (animation.effect?.getComputedTiming().iterations !== Infinity) animation.finish();
      }
    }
    const captured = await native("test-capture", name);
    check(captured.windowVisible, "The native app window was never shown");
    nativeWindows.push(captured.windowVisible);
    screenshots.push(name);
  };
  const setInput = (selector, value) => { const element = $(selector); check(element, `Missing ${selector}`); element.value = value; element.dispatchEvent(new Event("input", { bubbles: true })); element.dispatchEvent(new Event("change", { bubbles: true })); };
  const checks = {};
  let stage = "renderer startup";
  try {
    await wait(() => window.nuuasify && $("#content"), "desktop bridge");
    const api = window.nuuasify;
    const runtime = await api.getRuntime();
    check(runtime.runtime === "tauri", "Expected native Tauri runtime");
    check(!window.require && !window.process, "Node objects must not enter WKWebView");
    checks.nativeBridge = true;
    await wait(async () => {
      const state = await api.getState();
      return state.accounts.length === 2 && state.accounts.find(account => account.id === "sample-gitlab")?.error && state.notifications.some(item => item.id === "sample-comment");
    }, "initial synthetic sync");
    const initial = await api.getState();
    const comment = initial.notifications.find(item => item.id === "sample-comment");
    check(comment.title === "예시 작성자님이 커밋에서 이 티켓을 언급했습니다", "Commit comment template did not run");
    check(comment.actorName === "연동 사용자", "Integration actor must remain distinct from body actor");
    check(!JSON.stringify(initial).includes("synthetic-only-token"), "State leaked fixture credentials");
    check(initial.settings.keepWindowOnBlur === true, "Fixture settings not preserved");
    checks.initialStateAndCommentTemplate = true;

    stage = "failed account retry";
    await wait(() => $('[data-retry-account="sample-gitlab"]'), "inbox retry button");
    click('[data-retry-account="sample-gitlab"]');
    await wait(() => $('[data-retry-account="sample-gitlab"]')?.disabled, "retry loading state");
    check($('[data-retry-account="sample-gitlab"]').textContent.includes("연결 중"), "Retry loading text missing");
    click('[data-retry-account="sample-gitlab"]');
    await wait(async () => (await api.getState()).accounts.find(account => account.id === "sample-gitlab")?.error?.includes("실패 2"), "retry failure remains actionable");
    await wait(() => $('[data-retry-account="sample-gitlab"]') && !$('[data-retry-account="sample-gitlab"]').disabled, "retry re-enabled after failure");
    checks.retryLoadingAndFailure = true;

    stage = "successful retry from account screen";
    click('[data-view="accounts"]');
    await wait(() => $("#viewTitle").textContent === "계정", "account view");
    click('[data-retry-account="sample-gitlab"]');
    await wait(async () => {
      const state = await api.getState();
      return !state.accounts.find(account => account.id === "sample-gitlab")?.error && state.notifications.some(item => item.id === "sample-todo");
    }, "retry recovers GitLab account");
    await wait(() => !$('[data-retry-account="sample-gitlab"]'), "successful retry removes error control");
    const recovered = await api.getState();
    check(recovered.notifications.some(item => item.id === "sample-comment" && item.url === comment.url && item.read === comment.read), "Other account state changed during retry");
    checks.retrySuccessAndAccountIsolation = true;
    click('[data-view="inbox"]');
    await wait(() => $('[data-item-id="sample-todo"]'), "GitLab inbox row");
    for (const button of document.querySelectorAll('[data-group][aria-expanded="false"]')) button.click();
    await capture("tauri-inbox.png");

    stage = "read state";
    click('[data-read="sample-comment"]');
    await wait(async () => (await api.getState()).notifications.find(item => item.id === "sample-comment")?.read === true, "read action reaches provider");
    checks.readMutation = true;

    stage = "rule editor preview and save";
    click('[data-view="settings"]');
    await wait(() => $('[data-action="toggle-comment-rules"]'), "settings view");
    check(!$(".exit-ghost"), "Inbox animations outlived the inbox view");
    click('[data-action="toggle-comment-rules"]');
    await wait(() => $("#commentRulePanel") && !$("#commentRulePanel").hidden, "rule editor");
    const sample = "예시 작성자 mentioned this issue in a commit of Sample / App:\n\nfeat(app): 합성 커밋을 확인한다";
    setInput("#commentRulesSample", sample);
    click('[data-action="preview-comment-rules"]');
    await wait(() => $(".comment-rule-preview")?.textContent.includes("예시 작성자님이 커밋에서"), "real rule preview engine");
    click("#comment-rule-1-summary");
    click("#comment-rule-1-advanced > summary");
    const validPattern = $("#comment-rule-1-pattern").value;
    setInput("#comment-rule-1-pattern", "[");
    click('[data-action="preview-comment-rules"]');
    await wait(() => $("#commentRulePanel").getAttribute("aria-busy") === "false" && $(".comment-rule-error[role=alert]")?.textContent.trim().length > 0, "native rule validation error reaches accessible UI");
    setInput("#comment-rule-1-pattern", validPattern);
    click('[data-action="preview-comment-rules"]');
    await wait(() => $("#commentRulePanel").getAttribute("aria-busy") === "false" && !$(".comment-rule-error") && $(".comment-rule-preview")?.textContent.includes("예시 작성자님이 커밋에서"), "rule preview recovers after validation failure");
    click("#comment-rule-1-advanced > summary");
    checks.ruleValidationErrorAndRecovery = true;
    setInput("#comment-rule-1-mode", "blocklist");
    setInput("#comment-rule-1-names", "예시 작성자");
    click('[data-action="preview-comment-rules"]');
    await wait(() => $(".comment-rule-preview")?.textContent.includes("알림에서 숨깁니다"), "body actor blocklist preview");
    $(".comment-rule-preview").scrollIntoView({ block: "center" });
    await capture("tauri-rule-preview.png");
    click('[data-action="save-comment-rules"]');
    await wait(async () => {
      const state = await api.getState();
      return state.settings.notificationRules[1].actorFilter?.names[0] === "예시 작성자" && !state.notifications.some(item => item.id === "sample-comment");
    }, "saved actor filter applies to inbox");
    check((await api.getState()).notifications.some(item => item.id === "sample-todo"), "Actor filter removed unrelated account notification");
    checks.rulePreviewSaveAndCapturedActor = true;
    await api.updateSettings({ notificationRules: initial.settings.notificationRules });

    stage = "CLI installation from settings";
    click('[data-action="install-cli"]');
    await wait(() => $("#cliInstallResult")?.textContent.includes("설치됨:"), "packaged CLI installation");
    const installationText = $("#cliInstallResult").textContent;
    check(installationText.includes("test-bin/nuuasify"), "Smoke must never install into user bin directory");
    $('[data-action="install-cli"]').scrollIntoView({ block: "center" });
    check($(".topbar").getBoundingClientRect().top === 0, "Scrolling settings moved the app header");
    check($(".app-shell").getBoundingClientRect().bottom === innerHeight, "Scrolling settings moved the app shell");
    await capture("tauri-settings.png");
    checks.isolatedCliInstallation = true;

    stage = "work view and context";
    click('[data-view="work"]');
    await wait(() => $(".work-card")?.textContent.includes("합성 Tauri 마이그레이션 검증"), "work card rendering");
    check(!$(".exit-ghost"), "Inbox animations leaked into the work view");
    click("[data-work-expand]");
    await wait(() => $(".work-timeline") && $(".work-timeline").getAttribute("aria-busy") === "false", "ticket context timeline");
    check(!$(".timeline-warning"), "Synthetic context returned a timeline error");
    await capture("tauri-work.png");
    checks.workAndTicketContext = true;

    stage = "bridge authorization";
    let denied = 0;
    for (const [method, args] of [["native-result", [{ id: 1, ok: true }]], ["unknown-command", []], ["open", ["file:///etc/passwd"]]]) {
      try { await window.__TAURI__.core.invoke("desktop_request", { method, args }); }
      catch { denied++; }
    }
    check(denied === 3, "Host accepted a private, unknown or unsafe request");
    let commandError;
    try { await api.openExternal("file:///etc/passwd"); }
    catch (cause) { commandError = cause; }
    check(commandError instanceof Error && commandError.message === "HTTPS 링크만 열 수 있어요.", "Native rejection lost the renderer Error.message contract");
    checks.commandAndUrlBoundary = true;
    check(errors.length === 0, `Renderer errors: ${errors.join("; ")}`);
    const selectedNavigation = $('.nav-button[aria-current="page"]');
    const renderedUi = { visibility: document.visibilityState, nativeWindowsVisible: nativeWindows.every(Boolean), selectedView: selectedNavigation?.dataset.view, selectedBackground: getComputedStyle(selectedNavigation).backgroundColor, selectedColor: getComputedStyle(selectedNavigation).color };
    await native("test-report", { passed: true, synthetic: true, actualPackagedTauri: true, actualWKWebView: true, actualBridgeAndSidecar: true, runtime, checks, screenshots, renderedUi, rendererErrors: errors, liveCompanyAccountVerified: false });
  } catch (cause) {
    try { await capture("tauri-failure.png"); } catch {}
    await native("test-report", { passed: false, stage, error: String(cause?.message || cause), checks, screenshots, rendererErrors: errors });
  }
}

function fixtureSource(serviceRoot) {
  return `"use strict";
const fs = require("node:fs"), path = require("node:path");
const { AccountStore } = require(${JSON.stringify(path.join(serviceRoot, "electron/storage/account-store.cjs"))});
module.exports = async ({ directory }) => {
  const encryption = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from("synthetic:" + value), decryptString: value => value.toString().slice(10) };
  const store = new AccountStore(directory, encryption);
  store.data.accounts = [
    { id: "sample-atlassian", provider: "atlassian", baseUrl: "https://home.atlassian.com", siteHostname: "team.atlassian.net", siteCloudId: "sample-cloud", username: "sample@example.test", userId: "self", name: "합성 Jira 계정", encryptedToken: Buffer.from("synthetic:synthetic-only-token").toString("base64") },
    { id: "sample-gitlab", provider: "gitlab", baseUrl: "https://git.example.test", userId: "self", name: "합성 GitLab 계정", encryptedToken: Buffer.from("synthetic:synthetic-only-token").toString("base64") }
  ];
  store.updateSettings({ keepWindowOnBlur: true, unreadOnly: false, hideOwnActivity: false, desktopNotifications: false });
  const metrics = { gitlabAttempts: 0, atlassianReads: 0, readMutations: [], contextReads: 0, unexpectedNetwork: 0 };
  const saveMetrics = () => fs.writeFileSync(path.join(directory, "metrics.json"), JSON.stringify(metrics));
  const issue = { key: "DEMO-1", title: "합성 Tauri 마이그레이션 검증", url: "https://team.atlassian.net/browse/DEMO-1", status: "진행 중", statusCategory: "indeterminate", assignedToMe: true, assignee: "예시 담당자", referenceKnown: true, mergeRequestLinks: [], links: [] };
  let read = false;
  const providers = {
    profile: async account => ({ userId: account.userId, name: account.name, ...(account.siteHostname ? { siteHostname: account.siteHostname, siteCloudId: account.siteCloudId } : {}) }),
    notifications: async account => {
      if (account.provider === "gitlab") {
        metrics.gitlabAttempts++; saveMetrics();
        await new Promise(resolve => setTimeout(resolve, 500));
        if (metrics.gitlabAttempts <= 2) throw new Error("합성 GitLab 연결 실패 " + metrics.gitlabAttempts);
        return { items: [{ id: "sample-todo", accountId: account.id, product: "gitlab", title: "합성 검증 MR 리뷰 요청", description: "Sample / App", url: "https://git.example.test/sample/app/-/merge_requests/7", timestamp: "2026-11-02T01:00:00Z", read: false }], continuation: null };
      }
      metrics.atlassianReads++; saveMetrics();
      return { items: [{ id: "sample-comment", accountId: account.id, product: "jira", title: "연동 사용자님이 업무 항목에 댓글을 추가했습니다", subjectTitle: issue.title, description: issue.title, actorName: "연동 사용자", actorId: "integration", eventType: "jira-issue-comment", commentText: "예시 작성자 mentioned this issue in a commit of Sample / App:\\n\\nfeat(app): 합성 커밋을 확인한다", url: issue.url + "?focusedCommentId=1", timestamp: "2026-11-02T00:55:00Z", read }], continuation: null };
    },
    markRead: async (_account, ids, value) => { metrics.readMutations.push({ ids, read: value }); read = value; saveMetrics(); },
    work: async account => ({ issues: account.provider === "atlassian" ? [issue] : [], mergeRequests: [] }),
    context: async () => { metrics.contextReads++; saveMetrics(); return { issue, description: { text: "실제 업무가 아닌 합성 검증 데이터입니다.", truncated: false }, comments: { total: 0, items: [], truncated: false, unavailable: false }, changes: { items: [], truncated: false, unavailable: false } }; }
  };
  globalThis.fetch = async () => { metrics.unexpectedNetwork++; saveMetrics(); throw new Error("Smoke fixture forbids network"); };
  saveMetrics();
  return { store, encryption, providers };
};
`;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

async function main() {
  if (process.platform !== "darwin") throw new Error("Packaged Tauri smoke requires a graphical macOS session.");
  const { app, output } = parseOptions(process.argv.slice(2));
  const executable = path.join(app, "Contents/MacOS/nuuasify");
  await fs.access(executable, fs.constants.X_OK);
  await fs.mkdir(output, { recursive: true });
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "nuuasify-tauri-smoke-"));
  const fixture = path.join(profile, "fixture.cjs"), script = path.join(profile, "renderer.js");
  const socket = path.join(profile, "agent/control.sock");
  await fs.writeFile(fixture, fixtureSource(path.join(app, "Contents/Resources/service")), { mode: 0o600 });
  await fs.writeFile(script, `void (${rendererChecks.toString()})();`, { mode: 0o600 });
  const environment = { ...process.env, NUUASIFY_TEST_USER_DATA: profile, NUUASIFY_TEST_FIXTURE: fixture, NUUASIFY_TEST_SCRIPT: script };
  for (const key of ["NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "ELECTRON_RUN_AS_NODE"]) delete environment[key];
  let child, runtimeLog = "", sidecarPids = [], result;
  const cleanup = { appExited: false, sidecarExited: false, socketRemoved: false, profileRemoved: false };
  try {
    child = spawn(executable, [], { env: environment, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", data => { runtimeLog += data; });
    child.stderr.on("data", data => { runtimeLog += data; });
    child.on("error", error => { runtimeLog += error.message; });
    await fs.writeFile(path.join(output, "process.json"), JSON.stringify({ appPid: child.pid, profile, executable }, null, 2));
    await waitFor(async () => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Tauri exited before renderer result: ${child.exitCode ?? child.signalCode}`);
      const processList = (await execute("/bin/ps", ["-axo", "pid=,ppid=,command="])).stdout;
      sidecarPids = processList.split("\n").flatMap(line => {
        const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
        return match && Number(match[2]) === child.pid && match[3].includes("nuuasify-node") ? [Number(match[1])] : [];
      });
      try { result = JSON.parse(await fs.readFile(path.join(profile, "result.json"), "utf8")); return result; }
      catch (error) { if (error.code === "ENOENT" || error instanceof SyntaxError) return false; throw error; }
    }, "packaged WKWebView result", 90000);
    for (const name of result.screenshots || []) {
      const data = await fs.readFile(path.join(profile, name));
      assert.equal(data.subarray(1, 4).toString(), "PNG", `Native capture is not PNG: ${name}`);
      assert.ok(data.readUInt32BE(16) >= 500 && data.readUInt32BE(20) >= 400, `Unexpected capture dimensions: ${name}`);
      await fs.writeFile(path.join(output, name), data);
    }
    await fs.writeFile(path.join(output, "renderer-result.json"), JSON.stringify(result, null, 2));
    assert.equal(result.passed, true, `${result.stage}: ${result.error}`);
    assert.ok(sidecarPids.length === 1, "Expected exactly one owned Node sidecar");
    const cliEnv = { ...environment, PATH: "/usr/bin:/bin", NUUASIFY_SOCKET_PATH: socket };
    const runCli = async (file, args) => {
      const { stdout } = await execute(file, args, { env: cliEnv, timeout: 15000 });
      assert.equal(stdout.includes("synthetic-only-token"), false, "CLI leaked fixture credentials");
      const response = JSON.parse(stdout);
      assert.equal(response.ok, true, response.error);
      return response.result;
    };
    const doctor = await runCli(executable, ["--cli", "doctor"]);
    assert.equal(doctor.appInstalled, true);
    assert.equal(doctor.standaloneRuntime, true);
    assert.equal(doctor.appRunning, true);
    const status = await runCli(executable, ["--cli", "status"]);
    assert.equal(status.accounts.length, 2);
    const installedDoctor = await runCli(path.join(profile, "test-bin/nuuasify"), ["doctor"]);
    assert.deepEqual(installedDoctor, doctor);
    const work = await runCli(executable, ["--cli", "work"]);
    assert.ok(work.items.some(item => item.key === "DEMO-1"));
    const metrics = JSON.parse(await fs.readFile(path.join(profile, "metrics.json"), "utf8"));
    assert.equal(metrics.gitlabAttempts, 3, "Duplicate retry issued an extra provider request");
    assert.deepEqual(metrics.readMutations, [{ ids: ["sample-comment"], read: true }]);
    assert.ok(metrics.contextReads >= 1);
    assert.equal(metrics.unexpectedNetwork, 0);
    const nativeCipherCompatibility = await checkNativeCipher(executable, profile, path.join(app, "Contents/Resources/service"));
    result = { ...result, packagedCli: { minimalPath: cliEnv.PATH, doctor, installedLauncher: true, work: true }, nativeCipherCompatibility, metrics, liveCompanyAccountVerified: false };
    await fs.writeFile(path.join(output, "result.json"), JSON.stringify(result, null, 2));
    console.log("Packaged Tauri smoke passed: WKWebView UI, retry, rules, read, work/context and standalone CLI.");
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    if (child?.pid) {
      try { await waitFor(() => !alive(child.pid), "owned Tauri exits", 10000); cleanup.appExited = true; }
      catch { child.kill("SIGKILL"); await waitFor(() => !alive(child.pid), "owned Tauri killed", 5000); cleanup.appExited = true; }
    }
    for (const pid of sidecarPids) {
      try { await waitFor(() => !alive(pid), "owned sidecar exits", 10000); }
      catch { process.kill(pid, "SIGTERM"); await waitFor(() => !alive(pid), "owned sidecar terminated", 5000); }
    }
    cleanup.sidecarExited = sidecarPids.every(pid => !alive(pid));
    cleanup.socketRemoved = !(await fs.stat(socket).catch(error => { if (error.code === "ENOENT") return null; throw error; }));
    await fs.writeFile(path.join(output, "runtime.log"), runtimeLog);
    const pageLog = await fs.readFile(path.join(profile, "page-load.log"), "utf8").catch(() => "");
    await fs.writeFile(path.join(output, "page-load.log"), pageLog);
    await fs.rm(profile, { recursive: true, force: true });
    cleanup.profileRemoved = true;
    await fs.writeFile(path.join(output, "cleanup.json"), JSON.stringify(cleanup, null, 2));
    assert.ok(cleanup.appExited && cleanup.sidecarExited && cleanup.socketRemoved, "Smoke left an owned process or socket behind");
  }
}

await main().catch(error => { console.error(error.message); process.exitCode = 1; });
