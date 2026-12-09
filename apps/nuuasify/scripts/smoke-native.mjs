import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { startFixture, checkNativeCipher, jiraWorkflowItems, jiraTemplateMentionItems } from "./synthetic-provider.mjs";
import { checkBundledRuntime } from "./release-check.mjs";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const { defaultNotificationRules } = require("../electron/services/notification-rules.cjs");

async function waitFor(check, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (true) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await delay(50);
  }
}

function options(args) {
  const result = { app: path.join(root, "native/build/nuuasify.app"), output: path.resolve(root, "../../.workflow/swift-rust-native/smoke"), items: 1 };
  for (let index = 0; index < args.length; index += 2) {
    if (!["--app", "--output", "--items"].includes(args[index]) || !args[index + 1]) throw new Error("Usage: smoke-native.mjs [--app APP] [--output DIRECTORY] [--items 500]");
    result[args[index].slice(2)] = args[index] === "--items" ? Number(args[index + 1]) : path.resolve(args[index + 1]);
  }
  assert.ok(Number.isInteger(result.items) && result.items >= 1 && result.items <= 500);
  return result;
}

async function main() {
  if (process.platform !== "darwin") throw new Error("Native smoke requires a graphical macOS session.");
  const { app, output, items } = options(process.argv.slice(2));
  const executable = path.join(app, "Contents/MacOS/nuuasify");
  await checkBundledRuntime(app);
  await fs.mkdir(output, { recursive: true });
  // Rust canonicalizes this path; /var/folders gains /private and can exceed
  // macOS's 104-byte Unix socket path limit with the agent/control.sock suffix.
  const profile = await fs.mkdtemp("/tmp/nuu-native-");
  const fixture = path.join(profile, "fixture.json"), script = path.join(profile, "commands.json");
  const socket = path.join(profile, "agent/control.sock");
  let server, child, failure, runtimeLog = "";
  const cleanup = { appExited: false, socketRemoved: false, profileRemoved: false };
  try {
    server = await startFixture(profile, executable, { itemCount: items, readDelayMs: 1500, includeWorkflow: true, includeTemplateMentions: true });
    await fs.writeFile(fixture, JSON.stringify(server.configuration), { mode: 0o600 });
    const rules = defaultNotificationRules();
    const blockedRules = rules.map(rule => ({ ...rule, actorFilter: { mode: "blocklist", names: ["예시 작성자"] } }));
    const activityTitle = "예시 작성자님이 댓글에서 회원님을 언급하고 첨부파일 2개를 추가했습니다";
    const activity = { id: "jira-activity:synthetic-mention", correlation: "proximity", attachmentCount: 2, hasMention: true, title: activityTitle };
    const activityItems = [
      { id: "mention", eventType: "mentioned", title: "예시 작성자님이 댓글에서 회원님을 언급했습니다",
        description: "@합성 사용자 검토 부탁드립니다.", url: "https://team.atlassian.net/browse/DEMO-3?focusedCommentId=42" },
      { id: "attachments", eventType: "updated", title: "예시 작성자님이 첨부파일 항목을 변경했습니다",
        description: "첨부파일: 화면.png, 설명.pdf", url: "https://team.atlassian.net/browse/DEMO-3" },
    ].map((item, index) => ({ ...item, accountId: "activity-sample", product: "jira", actorName: "예시 작성자",
      subjectTitle: "합성 댓글 언급과 첨부 확인", read: false, jiraActivity: activity,
      timestamp: new Date(Date.now() - 1000 + index * 300).toISOString() }));
    const workflowTitle = "합성 검토자님이 QA 상태, 상태, 첨부파일, 댓글 멘션 항목을 변경했습니다";
    const workflowSummary = ["QA 상태: 검토 중 → 확인 완료", "상태: 진행 중 → 완료", "첨부파일: 없음 → 검증.png", "댓글 1개, 회원님 언급 포함", "첨부파일 1개 추가"];
    const workflowMetadata = { id: "jira-activity-window:synthetic-qa", correlation: "activity-window",
      title: workflowTitle, summary: workflowSummary, attachmentCount: 1, hasMention: true, changeCount: 4 };
    const templateTitle = "합성 커밋 작성자님이 커밋에서 이 티켓을 언급했습니다 (3개)";
    const templateMetadata = { id: "jira-template-window:synthetic-commit", correlation: "template-window",
      actorName: "합성 커밋 작성자", title: templateTitle, changeCount: 3 };
    const templateItems = jiraTemplateMentionItems("template-sample").filter(item => item.id.startsWith("template-commit-"))
      .map((item, index) => ({ ...item, title: "합성 커밋 작성자님이 커밋에서 이 티켓을 언급했습니다",
        description: `fix(app): 합성 묶음 커밋 ${index + 1} / Sample / App`, commentRuleId: "gitlab-commit",
        commentRuleActor: "합성 커밋 작성자" }));
    const commands = [
      ["state"], ["native-capture"],
      ["native-press", "다시 연결"], ["native-wait-idle"], ["state"],
      ["native-press", "다시 연결"], ["native-wait-idle"], ["state"], ["native-capture"],
      ["native-select", "accounts"], ["native-capture"],
      ["native-select", "inbox"], ["native-press", "읽음으로 표시"], ["native-wait-idle"], ["native-ui-state"],
      ["work", true], ["workboard", { mode: "mine", query: "" }],
      ["native-select", "work"], ["native-capture"],
      ["native-work-state"],
      ["native-work-mode", "reviews"], ["native-work-state"],
      ["native-work-mode", "mine"], ["native-work-state"], ["native-capture"],
      ["native-work-group", "in-progress"], ["native-capture"],
      ["native-press", "활동 펼치기"], ["native-wait-idle"], ["native-ui-state"], ["native-capture"],
      ["native-select", "accounts"], ["native-select", "work"], ["native-ui-state"],
      ["native-press", "활동 접기"], ["native-ui-state"],
      ["native-work-group", "in-progress"], ["native-capture"],
      ["native-select", "accounts"], ["native-select", "work"], ["native-capture"],
      ["native-work-group", "in-progress"], ["native-capture"],
      ["full-context", { key: "DEMO-1", site: "team.atlassian.net" }],
      ["comment-rules-preview", { rules, text: "예시 작성자 mentioned this issue in a commit of Sample / App on branch fix/DEMO-1:\n\nfix(app): 합성 커밋을 확인한다" }],
      ["native-attempt", { method: "comment-rules-preview", args: [{ rules: [{ ...rules[0], pattern: "[" }], text: "합성 입력" }] }],
      ["settings", { notificationRules: blockedRules }], ["state"],
      ["settings", { notificationRules: rules }], ["state"],
      ["native-select", "settings"], ["native-capture"],
      ["native-press", "배너 알림 종류"], ["native-scroll", 235], ["native-capture"],
      ["native-click", { x: 465, y: 190 }], ["native-wait-idle"], ["state"],
      ["native-press", "배너 알림 종류"],
      ["native-presentation", "rules"], ["native-capture"],
      ["native-presentation", "rule-first"], ["native-capture"],
      ["native-presentation", "rules-preview"], ["native-capture"],
      ["install-cli"], ["native-wait", 4000],
      ["native-select", "inbox"], ["native-tray-state"],
      ["native-press", "불러온 알림 전체 읽음"], ["native-wait", 100], ["native-tray-state"],
      ["native-wait-idle"], ["native-tray-state"], ["native-capture"],
      ["native-presentation", "search"], ["native-capture"],
      ["native-presentation", "search"],
      ["native-select", "filters"], ["native-capture"],
      ["native-select", "accounts"], ["native-presentation", "account-dialog"], ["native-capture"],
      ["native-presentation", "cancel-dialog"], ["native-select", "inbox"],
      ["native-presentation", "demo"], ["native-capture"],
      ["native-select", "work"], ["native-capture"],
      ["native-presentation", "end-demo"], ["native-select", "inbox"],
      ["native-demo-fixture", {
        accounts: [{ id: "bundle-sample", provider: "atlassian", name: "합성 계정" }], online: true,
        notifications: [0, 1, 2].map(index => ({ id: `bundle-${index}`, accountId: "bundle-sample", product: "jira",
          actorName: "예시 작성자", title: "예시 작성자님이 업무 항목에 댓글을 추가했습니다",
          subjectTitle: "합성 묶음 알림 검증", description: `합성 댓글 ${index + 1}`, read: index === 0,
          url: `https://team.atlassian.net/browse/DEMO-2?focusedCommentId=${index}`,
          timestamp: new Date(Date.now() - 60000 + index * 5000).toISOString() })),
      }], ["native-capture"], ["native-presentation", "end-demo"],
      ["native-demo-fixture", {
        accounts: [{ id: "activity-sample", provider: "atlassian", name: "합성 Jira 계정" }], online: true,
        notifications: activityItems.map(({ jiraActivity, ...item }) => item),
      }], ["native-capture"], ["native-presentation", "end-demo"],
      ["native-demo-fixture", {
        accounts: [{ id: "activity-sample", provider: "atlassian", name: "합성 Jira 계정" }], online: true,
        settings: { markAsReadOnOpen: true },
        notifications: activityItems,
      }], ["native-capture"], ["native-press", "알림 묶음 접기"], ["native-capture"],
      ["native-press", "알림 묶음 펼치기"], ["native-capture"], ["native-ui-state"],
      ["native-press", activityTitle], ["native-wait", 100], ["native-ui-state"], ["native-capture"],
      ["native-presentation", "end-demo"],
      ["native-wait", 3500],
      ["native-demo-fixture", {
        accounts: [{ id: "workflow-sample", provider: "atlassian", name: "합성 QA 계정" }], online: true,
        notifications: jiraWorkflowItems("workflow-sample"),
      }], ["native-capture"], ["native-presentation", "end-demo"],
      ["native-demo-fixture", {
        accounts: [{ id: "workflow-sample", provider: "atlassian", name: "합성 QA 계정" }], online: true,
        settings: { markAsReadOnOpen: true },
        notifications: jiraWorkflowItems("workflow-sample").map(item => ({ ...item, jiraActivity: workflowMetadata })),
      }], ["native-capture"], ["native-press", "알림 묶음 접기"], ["native-capture"], ["native-ui-state"],
      ["native-press", workflowTitle], ["native-wait", 100], ["native-ui-state"], ["native-capture"],
      ["native-presentation", "end-demo"],
      ["native-wait", 3500],
      ["native-demo-fixture", {
        accounts: [{ id: "template-sample", provider: "atlassian", name: "합성 Jira 계정" }], online: true,
        notifications: templateItems,
      }], ["native-capture"], ["native-presentation", "end-demo"],
      ["native-demo-fixture", {
        accounts: [{ id: "template-sample", provider: "atlassian", name: "합성 Jira 계정" }], online: true,
        settings: { markAsReadOnOpen: true },
        notifications: templateItems.map(item => ({ ...item, jiraActivity: templateMetadata })),
      }], ["native-capture"], ["native-press", "알림 묶음 접기"], ["native-capture"],
      ["native-press", "알림 묶음 펼치기"], ["native-capture"], ["native-ui-state"],
      ["native-press", templateTitle], ["native-wait", 100], ["native-ui-state"], ["native-capture"],
      ["native-presentation", "end-demo"],
      ["native-demo-fixture", {
        accounts: [{ id: "scroll-sample", provider: "atlassian", name: "합성 스크롤 계정" }], online: true,
        notifications: Array.from({ length: 30 }, (_, index) => ({ id: `scroll-${index}`, accountId: "scroll-sample",
          product: "jira", title: `합성 스크롤 알림 ${index + 1}`, read: false,
          url: `https://team.atlassian.net/browse/DEMO-${index + 1}`, timestamp: new Date().toISOString() })),
      }], ["native-scroll", "bottom"], ["native-press", "맨 위로"], ["native-wait", 500], ["native-scroll"],
      ["native-presentation", "end-demo"],
    ];
    const trayFixtures = [
      { unread: 0, showCount: true, image: "trayTemplate" },
      { unread: 0, showCount: true, noAccounts: true, image: "trayTemplate" },
      { unread: 1, showCount: true, image: "tray-badges/dot" },
      { unread: 9, showCount: true, image: "tray-badges/dot" },
      { unread: 12, showCount: true, image: "tray-badges/dot" },
      { unread: 12, showCount: false, image: "tray-badges/dot" },
      { unread: 12, showCount: true, error: true, image: "tray-badges/dot" },
      { unread: 12, showCount: true, offline: true, image: "tray-badges/dot" },
    ];
    commands.push(...trayFixtures.map(({ unread, showCount, image, error = false, offline = false, noAccounts = false }) => [
      "native-tray-fixture", {
        notifications: Array.from({ length: unread }, () => ({ read: false, product: "jira", eventType: "jira-issue-comment" })),
        accounts: noAccounts ? [] : [{ error: error ? "합성 연결 오류" : "" }], online: !offline,
        settings: { showUnreadCount: showCount, desktopNotifications: false, desktopNotificationKinds: { jiraComments: false } },
        expectedImage: image,
      },
    ]));
    const scriptCommands = commands.map(([method, input]) => ({ method, args: input === undefined ? [] : [input] }));
    await fs.writeFile(script, JSON.stringify(scriptCommands), { mode: 0o600 });
    const env = { ...process.env, NUUASIFY_TEST_USER_DATA: profile, NUUASIFY_TEST_SCRIPT: script, NUUASIFY_TEST_FIXTURE: fixture, NUUASIFY_NATIVE_SMOKE_COMMANDS: script, NUUASIFY_SOCKET_PATH: socket };
    for (const key of ["NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE"]) delete env[key];
    child = spawn(executable, ["--native-smoke", output], { env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", data => { runtimeLog += data; });
    child.stderr.on("data", data => { runtimeLog += data; });
    const exited = new Promise((resolve, reject) => { child.on("error", reject); child.on("exit", (code, signal) => resolve({ code, signal })); });
    await fs.writeFile(path.join(output, "process.json"), JSON.stringify({ pid: child.pid, executable, profile }, null, 2));
    await waitFor(async () => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Native app exited early: ${runtimeLog}`);
      return fs.access(path.join(profile, "test-bin/nuuasify")).then(() => true, () => false);
    }, "native host installs isolated CLI");
    const cliEnv = { ...env, PATH: "/usr/bin:/bin" };
    const cli = async (file, args) => {
      const { stdout } = await execute(file, args, { env: cliEnv, timeout: 15000 });
      assert.equal(stdout.includes("synthetic-only-token"), false);
      const envelope = JSON.parse(stdout); assert.equal(envelope.ok, true, envelope.error);
      return envelope.result;
    };
    const doctor = await cli(executable, ["--cli", "doctor"]);
    assert.equal(doctor.appRunning, true); assert.equal(doctor.standaloneRuntime, true);
    assert.deepEqual(await cli(path.join(profile, "test-bin/nuuasify"), ["doctor"]), doctor);
    const work = await cli(executable, ["--cli", "work"]);
    assert.ok(work.items.some(item => item.key === "DEMO-1"));
    const exit = await Promise.race([exited, delay(30000).then(() => { throw new Error("Native smoke did not terminate"); })]);
    assert.equal(exit.code, 0, runtimeLog);
    cleanup.appExited = true;
    const report = JSON.parse(await fs.readFile(path.join(output, "report.json"), "utf8"));
    assert.equal(report.runtime, "swift"); assert.equal(report.serviceRuntime, "rust"); assert.equal(report.windowVisible, true);
    const states = report.actions.filter(action => action.method === "state").map(action => action.result);
    assert.match(states[0].accounts.find(account => account.id === "sample-gitlab").error, /실패 1/);
    assert.match(states[1].accounts.find(account => account.id === "sample-gitlab").error, /실패 2/);
    assert.equal(states[2].accounts.find(account => account.id === "sample-gitlab").error, null);
    assert.equal(states[0].notifications[0].title, "예시 작성자님이 커밋에서 이 티켓을 언급했습니다");
    assert.equal(states[3].notifications.some(item => item.id === "sample-comment"), false, "Body actor blocklist did not hide comment");
    assert.equal(states[4].notifications.find(item => item.id === "sample-comment").read, true);
    assert.equal(states[5].settings.desktopNotificationKinds.jiraComments, true, "Clicking the visible Jira comment switch must save its preference");
    assert.equal(states[5].settings.desktopNotifications, false, "Changing a banner kind must leave the master switch off");
    const workflow = states[0].notifications.filter(item => item.id.startsWith("workflow-"));
    assert.equal(workflow.length, 4, "Actual Rust snapshot must preserve every workflow original");
    assert.equal(new Set(workflow.map(item => item.jiraActivity.id)).size, 1);
    assert.ok(workflow.every(item => item.jiraActivity.correlation === "activity-window"));
    assert.equal(workflow[0].jiraActivity.title, workflowTitle);
    assert.deepEqual(workflow[0].jiraActivity.summary, workflowSummary);
    const template = states[0].notifications.filter(item => item.id.startsWith("template-commit-"));
    assert.equal(template.length, 3, "Actual Rust snapshot must preserve all three original commit mentions");
    assert.equal(new Set(template.map(item => item.jiraActivity?.id)).size, 1);
    assert.ok(template.every(item => item.commentRuleActor === "합성 커밋 작성자"
      && item.jiraActivity?.correlation === "template-window" && item.jiraActivity.actorName === "합성 커밋 작성자"));
    assert.equal(template[0].jiraActivity.title, templateTitle);
    for (const id of ["template-other-actor", "template-mr"]) {
      const separate = states[0].notifications.find(item => item.id === id);
      assert.ok(separate && !separate.jiraActivity, "A shared integration bot must not merge different body actors or template kinds");
    }
    assert.equal(report.actions.find(action => action.method === "native-attempt").ok, false, "Malformed rule must return an error");
    const context = report.actions.find(action => action.method === "full-context").result;
    assert.equal(context.full, true);
    assert.ok(Array.isArray(context.timeline.items));
    assert.ok(JSON.stringify(report.actions.find(action => action.method === "comment-rules-preview").result).includes("예시 작성자님이 커밋에서"));
    assert.equal(JSON.stringify(report).includes("synthetic-only-token"), false);
    const disclosures = report.actions.filter(action => action.method === "native-work-group");
    assert.deepEqual(disclosures.map(action => action.expandedGroupIDs), [["in-progress"], [], ["in-progress"]]);
    const workStates = report.actions.filter(action => action.method === "native-work-state");
    assert.deepEqual(workStates.map(action => action.workMode), ["mine", "reviews", "mine"]);
    assert.ok(workStates.every(action => action.expandedGroupIDs.length === 0 && !action.isWorkBoardLoading),
      "New sessions and completed mode switches keep work categories collapsed");
    assert.ok(workStates[0].workCardIDs.length > 0);
    assert.deepEqual(workStates[2].workCardIDs, workStates[0].workCardIDs,
      "Returning to mine restores its own projection without changing disclosure choices");
    const controls = report.actions.filter(action => action.method === "native-press");
    assert.deepEqual(controls.map(action => action.label),
      commands.filter(([method]) => method === "native-press").map(([, label]) => label));
    assert.ok(controls.every(action => action.pressed), "Actual native controls must accept their accessibility actions");
    const ui = report.actions.filter(action => action.method === "native-ui-state");
    assert.equal(ui[0].unread, states[2].notifications.filter(item => !item.read).length - 1,
      "Actual read control must update its row while preserving unrelated unread notifications");
    assert.equal(ui[1].expandedActivityIDs.length, 1);
    assert.ok(ui[1].contextCount > 0, "Actual activity disclosure must load its Rust context");
    assert.deepEqual(ui[2].expandedActivityIDs, ui[1].expandedActivityIDs, "Page teardown must preserve activity intent");
    assert.deepEqual(ui[3].expandedActivityIDs, [], "Actual collapse control must close the activity");
    assert.equal(ui[4].unread, 2, "Separate bundle disclosure must preserve both unread members");
    assert.equal(ui[5].unread, 0, "Actual bundle title must read both members together in the synthetic sample");
    assert.equal(ui[6].unread, 4, "Collapsed workflow must preserve all four unread original activities");
    assert.equal(ui[7].unread, 0, "One workflow title press must read QA, status, comment and attachment together");
    assert.equal(ui[8].unread, 3, "Expanding the commit bundle must preserve its three unread originals");
    assert.equal(ui[9].unread, 0, "One template header press must read all three commit mentions together");
    const scroll = report.actions.filter(action => action.method === "native-scroll").slice(-2);
    assert.ok(scroll.every(action => action.applicationRunning), "Scroll acceptance requires the real application event loop");
    assert.ok(scroll[0].offset > 100 && scroll[1].offset < 1,
      "Actual top control must move the real native viewport to its beginning");
    const readTray = report.actions.filter(action => action.method === "native-tray-state");
    assert.equal(readTray.length, 3);
    assert.ok(readTray[0].redPixels > 10 && readTray[0].unread > 0);
    assert.equal(readTray[1].reading, true, "Delayed provider must still be awaiting its read response");
    assert.equal(readTray[1].unread, 0);
    assert.equal(readTray[1].redPixels, 0, "Actual menu bar dot must disappear before the provider read completes");
    assert.equal(readTray[2].redPixels, 0, "Acknowledgement must keep the dot cleared");
    const screenshots = report.actions.filter(action => action.capture).map(action => action.capture);
    const trayResults = report.actions.filter(action => action.method === "native-tray-fixture");
    assert.equal(trayResults.length, trayFixtures.length);
    for (const [index, action] of trayResults.entries()) {
      const fixture = trayFixtures[index];
      assert.equal(action.title, fixture.error ? "!" : "", "Unread count must not add menu bar text");
      assert.equal(action.template, false, "Template rendering strips the red badge color");
      assert.equal(action.matchesCroppedArtwork, true, "Transparent trimming must preserve every original artwork pixel");
      assert.equal(action.width, 20); assert.equal(action.height, 18);
      assert.equal(action.redPixels > 10, fixture.unread > 0, "Badge must retain actual red pixels");
      assert.equal(action.tooltip, `nuuasify, ${fixture.offline ? "오프라인" : fixture.error ? "연결 확인 필요" : fixture.noAccounts ? "계정을 연결해 주세요" : `${fixture.unread}개 읽지 않음`}`);
    }
    assert.equal(new Set(trayResults.filter((_, index) => !trayFixtures[index].error)
      .map(action => action.buttonWidth)).size, 1, "Normal menu bar width must stay stable across unread counts and legacy settings");
    const settingsStart = commands.findIndex(([method, input]) => method === "native-select" && input === "settings");
    const bannerSettingsScreenshot = `capture-${settingsStart + 4}.png`;
    assert.ok(screenshots.includes(bannerSettingsScreenshot), "Expanded banner controls must be rendered by the packaged app");
    for (const name of ["trayTemplate.png", ...["dot", "1", "2", "3", "4", "5", "6", "7", "8", "9", "9plus"].map(badge => `tray-badges/${badge}.png`)]) {
      assert.deepEqual(await fs.readFile(path.join(app, "Contents/Resources", name)), await fs.readFile(path.join(root, "assets", name)), "Packaged tray assets must match Electron/Tauri originals");
    }
    for (const name of [...screenshots, "window.png"]) {
      const data = await fs.readFile(path.join(output, name));
      assert.equal(data.subarray(1, 4).toString(), "PNG");
      const minimum = name.startsWith("tray-") ? [24, 18] : [500, 400];
      assert.ok(data.readUInt32BE(16) >= minimum[0] && data.readUInt32BE(20) >= minimum[1]);
    }
    const metrics = JSON.parse(await fs.readFile(path.join(profile, "metrics.json"), "utf8"));
    // Further inbox activations may legitimately refresh the recovered account.
    assert.ok(metrics.gitlabAttempts >= 3); assert.ok(metrics.contextReads >= 1); assert.equal(metrics.unexpectedNetwork, 0);
    const cipher = await checkNativeCipher(executable);
    const templateStart = commands.findIndex(([method, input]) => method === "native-demo-fixture" && input.accounts?.[0]?.id === "template-sample");
    const templateScreenshots = Object.fromEntries(Object.entries({ before: 1, after: 6, expanded: 8, read: 13 })
      .map(([name, offset]) => [name, `capture-${templateStart + offset}.png`]));
    assert.ok(Object.values(templateScreenshots).every(name => screenshots.includes(name)), "Template evidence must reference actual captures");
    const workStart = commands.findIndex(([method, input]) => method === "native-select" && input === "work");
    const workScreenshots = { collapsed: `capture-${workStart + 1}.png`, returned: `capture-${workStart + 7}.png`, expanded: `capture-${workStart + 9}.png` };
    assert.ok(Object.values(workScreenshots).every(name => screenshots.includes(name)));
    await fs.writeFile(path.join(output, "result.json"), JSON.stringify({ passed: true, actualPackagedNative: true, synthetic: true, nativeScreenshots: screenshots, templateScreenshots, workScreenshots, bannerSettingsScreenshot, cli: doctor, cipher, metrics, liveCompanyAccountVerified: false, nativeInteractionCoverage: "in-window click for the banner switch; accessibility press for retry, read, Jira mention/attachment and template bundles, activity expand/collapse and page teardown; host-driven work mode switches and rendered views; delayed projection regression in WorkFlowTests; physical keyboard and VoiceOver not exercised" }, null, 2));
    console.log("Packaged SwiftUI smoke passed: Rust services, retry, rules, read, work/context, native screens and standalone CLI.");
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await waitFor(() => child.exitCode !== null || child.signalCode !== null, "owned native process exits", 10000).catch(async () => {
        child.kill("SIGKILL"); await waitFor(() => child.exitCode !== null || child.signalCode !== null, "owned native process killed", 5000);
      });
    }
    cleanup.appExited = !child || child.exitCode !== null || child.signalCode !== null;
    await server?.close();
    cleanup.socketRemoved = !(await fs.stat(socket).catch(error => { if (error.code === "ENOENT") return null; throw error; }));
    await fs.writeFile(path.join(output, "runtime.log"), runtimeLog);
    if (cleanup.appExited) { await fs.rm(profile, { recursive: true, force: true }); cleanup.profileRemoved = true; }
    await fs.writeFile(path.join(output, "cleanup.json"), JSON.stringify(cleanup, null, 2));
    if (!failure) assert.ok(cleanup.appExited && cleanup.socketRemoved, "Native smoke left an owned process or socket behind");
  }
}

await main().catch(error => { console.error(error.message); process.exitCode = 1; });
