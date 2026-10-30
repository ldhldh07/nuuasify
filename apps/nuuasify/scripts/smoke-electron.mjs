import { _electron as electron } from "playwright-core";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const output = path.resolve(root, "../../artifacts/nuuasify-rea-verification");
await fs.mkdir(output, { recursive: true });
const profile = await fs.mkdtemp(path.join(os.tmpdir(), "nuuasify-smoke-"));
const errors = [];
const uiOnly=process.env.NUUASIFY_SMOKE_UI_ONLY === "1";
if (uiOnly && process.env.NUUASIFY_MIGRATION_FIXTURE) throw new Error("UI-only smoke cannot verify an encryption migration fixture.");
const compatibility = JSON.parse(await fs.readFile(path.join(root,"identity.json"),"utf8"));
let app;
let nativeFocusVerified = false;
const executablePath =
  process.env.NUUASIFY_SMOKE_EXECUTABLE || require("electron");
const args = process.env.NUUASIFY_SMOKE_EXECUTABLE ? [] : [root];
const env = {
  ...process.env,
  NUUASIFY_TEST_USER_DATA: profile,
  NUUASIFY_DIAGNOSTIC_LOG: path.join(output, "runtime.log"),
};
delete env.ELECTRON_RUN_AS_NODE;
async function waitFor(check, label) {
  const deadline = Date.now() + 8000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
}
async function assertIconCentered(locator) {
  const delta=await locator.evaluate(button=>{
    const box=button.getBoundingClientRect(),icon=button.querySelector("svg").getBoundingClientRect();
    return {x:Math.abs((box.left+box.right-icon.left-icon.right)/2),y:Math.abs((box.top+box.bottom-icon.top-icon.bottom)/2)};
  });
  assert.ok(delta.x<=0.5 && delta.y<=0.5,JSON.stringify(delta));
}
async function assertSegmentIndicator(page, selector = ".work-tabs") {
  await waitFor(()=>page.locator(`${selector} .segmented-indicator`).evaluate(el=>el.getAnimations().length===0),'tab selection settles');
  const delta=await page.locator(selector).evaluate(tabs=>{
    const background=tabs.querySelector('.segmented-indicator').getBoundingClientRect();
    const selected=tabs.querySelector('[aria-pressed="true"]').getBoundingClientRect();
    return {left:Math.abs(background.left-selected.left),width:Math.abs(background.width-selected.width),top:Math.abs(background.top-selected.top),height:Math.abs(background.height-selected.height)};
  });
  assert.ok(Object.values(delta).every(value=>value<=0.5),JSON.stringify(delta));
}
async function launch() {
  const logOffset = (await fs.readFile(env.NUUASIFY_DIAGNOSTIC_LOG, "utf8").catch(() => "")).length;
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
  await waitFor(async () => (await fs.readFile(env.NUUASIFY_DIAGNOSTIC_LOG, "utf8"))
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
  assert.equal(identity.name, compatibility.encryptionAppName);
  assert.equal(identity.userData, profile);
  if (process.env.NUUASIFY_SMOKE_EXECUTABLE) {
    const permission=await app.evaluate(({app})=>{
      const require=process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
      return require("./native/notification-permission.node").getPermission(false);
    });
    assert.ok(["authorized","denied","not-determined","provisional"].includes(permission),`native notification query: ${permission}`);
  }
  // The first frame and subsequent menu-bar opens must share one native anchor.
  const initialPosition=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getPosition());
  const placement=await app.evaluate(({app,Tray,BrowserWindow,screen})=>{
    const require=process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    const {getMenuBarPopoverPosition}=require("./electron/platform/window-position.cjs");
    const original=Tray.prototype.getBounds;
    let tray;
    Tray.prototype.getBounds=function(){tray=this;return original.call(this);};
    try {app.emit("second-instance",{},[],process.cwd());} finally {Tray.prototype.getBounds=original;}
    globalThis.positionTestTray=tray;
    const popup=BrowserWindow.getAllWindows()[0];
    const expected=getMenuBarPopoverPosition(tray.getBounds(),popup.getBounds(),screen.getAllDisplays(),screen.getDisplayNearestPoint(screen.getCursorScreenPoint()));
    return {actual:popup.getPosition(),expected:[expected.x,expected.y]};
  });
  assert.deepEqual(placement.actual,placement.expected);
  assert.deepEqual(initialPosition,placement.expected);
  const missingTrayPosition=await app.evaluate(({app,BrowserWindow,screen})=>{
    globalThis.originalTrayBounds=globalThis.positionTestTray.getBounds;
    globalThis.positionTestTray.getBounds=()=>({x:0,y:0,width:0,height:0});
    app.emit("second-instance",{},[],process.cwd());
    const area=screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const popup=BrowserWindow.getAllWindows()[0],bounds=popup.getBounds();
    return {actual:popup.getPosition(),expected:[Math.max(area.x+8,area.x+area.width-bounds.width-8),area.y+8]};
  });
  assert.deepEqual(missingTrayPosition.actual,missingTrayPosition.expected);
  await app.evaluate(()=>{globalThis.positionTestTray.getBounds=globalThis.originalTrayBounds;});
  await waitFor(()=>app.evaluate(({BrowserWindow},expected)=>JSON.stringify(BrowserWindow.getAllWindows()[0].getPosition())===JSON.stringify(expected),placement.expected),"initial tray layout settles to the same anchor");
  // Use the real native reopen event and original service method, without a live account.
  const openRefreshes = await app.evaluate(async ({ app, BrowserWindow }) => {
    await new Promise(resolve => setTimeout(resolve, 50));
    const require = process
      .getBuiltinModule("node:module")
      .createRequire(`${app.getAppPath()}/package.json`);
    const {
      NotificationService,
    } = require("./electron/services/notification-service.cjs");
    const original = NotificationService.prototype.refresh;
    let calls = 0;
    NotificationService.prototype.refresh = function (...args) {
      calls++;
      return original.apply(this, args);
    };
    try {
      BrowserWindow.getAllWindows()[0].hide();
      app.emit("second-instance", {}, [], process.cwd());
      await new Promise(resolve => setTimeout(resolve, 50));
      return calls;
    } finally {
      NotificationService.prototype.refresh = original;
    }
  });
  assert.equal(openRefreshes, 1);
  if (process.env.NUUASIFY_MIGRATION_FIXTURE) {
    const fixture = JSON.parse(
      await fs.readFile(process.env.NUUASIFY_MIGRATION_FIXTURE, "utf8"),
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
  // Real account form -> validation/service/store using synthetic providers only.
  await app.evaluate(({ app }) => {
    const require = process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    const { NotificationService } = require("./electron/services/notification-service.cjs");
    const original = NotificationService.prototype.addAccount;
    NotificationService.prototype.addAccount = async function(input) {
      const providers = this.providers, encryption = this.store.encryption;
      this.providers = {
        profile: async () => ({ userId: "session-user", name: "Session Test" }),
        notifications: async () => ({ items: [], truncated: false }),
      };
      this.store.encryption = new Proxy({}, { get() { throw new Error("Session mode touched Keychain"); } });
      try { return await original.call(this, input); }
      finally { this.providers = providers; this.store.encryption = encryption; }
    };
  });
  await page.getByRole("button", { name: "계정 연결하기", exact: true }).click();
  await page.locator("#providerInput").selectOption("gitlab");
  await page.locator("#serverInput").fill("https://git.example.invalid");
  await page.locator("#tokenInput").fill("nuuasify-session-canary");
  await page.locator("#storageInput").selectOption("session");
  assert.match(await page.locator("#storageHint").innerText(), /저장하지 않습니다/);
  await page.getByRole("button", { name: "연결하기", exact: true }).click();
  await page.locator("#accountDialog").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "계정 관리", exact: true }).click();
  assert.match(await page.locator("#content").innerText(), /종료 시 연결 해제/);
  assert.equal(await page.locator("#tokenInput").inputValue(), "");
  assert.doesNotMatch(JSON.stringify(await page.evaluate(() => window.nuuasify.getState())), /nuuasify-session-canary|encryptedToken/);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.getByRole("checkbox", { name: "다른 창을 눌러도 유지", exact: true }).check();
  assert.doesNotMatch(await fs.readFile(path.join(profile, "accounts.json"), "utf8"), /nuuasify-session-canary|session-user/);
  await page.screenshot({ path: path.join(output, "distribution-session-settings.png") });
  if (process.env.NUUASIFY_SMOKE_EXECUTABLE) {
    await page.getByRole("button", { name: "CLI 설치", exact: true }).click();
    await waitFor(async () => (await page.locator("#cliInstallResult").innerText()).includes("설치됨:"), "CLI install button");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const cliPath = path.join(profile, "test-bin", "nuuasify");
    const result = await promisify(execFile)(cliPath, ["doctor"], { env: { ...process.env, PATH: "/usr/bin:/bin", NUUASIFY_SOCKET_PATH: path.join(profile,"agent/control.sock") } });
    const doctor = JSON.parse(result.stdout);
    assert.equal(doctor.result.standaloneRuntime, true);
    assert.equal(doctor.result.appRunning, true);
  }
  await app.close();
  page = await launch();
  assert.equal((await page.evaluate(() => window.nuuasify.getState())).accounts.length, 0);
  await page.getByRole("button", { name: /샘플 알림으로/ }).click();
  assert.equal(await page.locator(".product-header").count(), 3);
  assert.equal(await page.locator(".notification").count(), 5);
  assert.equal(await page.locator(".account-group").count(), 3);
  assert.equal(await page.locator(".account-header").count(), 0);
  assert.deepEqual(await page.locator(".product-header").evaluateAll(headers => headers.map(header => header.dataset.group)), ["product:jira", "product:gitlab", "product:confluence"]);
  assert.equal(await page.locator('.product-header[aria-expanded="true"]').count(), 3);
  assert.doesNotMatch(await page.locator("body").innerText(), /mattermost/i);
  assert.match(await page.locator("#syncStatus").innerText(), /데모/);
  await assertIconCentered(page.locator(".read-button:visible").first());
  await page.screenshot({ path: path.join(output, "03-grouped-inbox.png") });
  assert.equal(await page.locator('.inbox-toolbar #markAllButton').count(),1);
  assert.equal(await page.locator('.top-actions #markAllButton').count(),0);
  await page.locator('.inbox-toolbar').screenshot({path:path.join(output,'inbox-actions-toolbar.png')});
  await page.evaluate(()=>{
    const spacer=document.createElement('div');spacer.id='scroll-smoke-spacer';spacer.style.height='2000px';
    document.querySelector('#content').append(spacer);document.querySelector('#content').scrollTop=500;
  });
  await waitFor(()=>page.locator('#scrollTopButton').isVisible(),'scroll-to-top appears');
  const viewport=await page.locator('.content-viewport').boundingBox();
  const topButton=await page.locator('#scrollTopButton').boundingBox();
  assert.ok(Math.abs(topButton.x+topButton.width/2-(viewport.x+viewport.width/2))<2);
  assert.ok(topButton.y+topButton.height<viewport.y+viewport.height);
  await page.locator('.content-viewport').screenshot({path:path.join(output,'scroll-top-centered.png')});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.locator('#scrollTopButton').click();
  await waitFor(()=>page.locator('#scrollTopButton').isHidden(),'scroll-to-top hides at top');
  assert.equal(await page.locator('#content').evaluate(el=>el.scrollTop),0);
  await page.evaluate(()=>document.querySelector('#scroll-smoke-spacer')?.remove());
  await page.emulateMedia({reducedMotion:'no-preference'});

  const inboxMotion = await page.locator('#allNotificationsButton').evaluate(button => {
    button.click();
    const animation = document.querySelector('.inbox-modes .segmented-indicator').getAnimations()[0];
    return animation?.effect.getKeyframes().map(frame => frame.transform) || [];
  });
  assert.equal(inboxMotion.length, 2); assert.notEqual(inboxMotion[0], inboxMotion[1]);
  await assertSegmentIndicator(page, '.inbox-modes');
  assert.equal(await page.locator('.product-header[aria-expanded="false"]').count(), 3);
  await page.locator('#allNotificationsButton').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator('#unreadButton').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'unreadButton');
  await assertSegmentIndicator(page, '.inbox-modes');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.keyboard.press('Home');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'allNotificationsButton');
  assert.equal(await page.locator('.inbox-modes .segmented-indicator').evaluate(el => el.getAnimations().length), 0);
  await page.keyboard.press('End');
  assert.equal(await page.locator('#unreadButton').getAttribute('aria-pressed'), 'true');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.locator('.inbox-modes').screenshot({ path: path.join(output, '27-inbox-segmented-control.png') });

  await page.getByRole("button", { name: "필터", exact: true }).click();
  assert.equal(await page.locator("#inboxModes").isHidden(), true);
  assert.equal(await page.locator("#unreadButton").isDisabled(), true);
  assert.equal(await page.locator("#unreadButton").getAttribute("aria-pressed"), "false");
  await page.locator("#unreadButton").dispatchEvent("click");
  await page.locator('[data-product="jira"]').focus();
  await page.keyboard.press('Space');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.product), 'jira');
  assert.equal(await page.locator('[data-product="jira"]').isChecked(), true);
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
  await page.evaluate(() => window.nuuasify.updateSettings({unreadOnly:false}));
  await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].hide());
  await waitFor(()=>app.evaluate(({BrowserWindow})=>!BrowserWindow.getAllWindows()[0].isVisible()),"native hidden before unread reopen");
  await app.evaluate(({app})=>app.emit("second-instance",{},[],process.cwd()));
  await waitFor(()=>page.locator("#allNotificationsButton").getAttribute("aria-pressed").then(value=>value==="true"),"preserve inbox mode without new arrivals");
  assert.equal(await page.locator(".notification").count(),5);
  await page.locator("#allNotificationsButton").click();
  await page.screenshot({ path: path.join(output, "13-inbox-view-modes.png") });
  await page
    .getByRole("button", { name: /검색, 필터와 관계없이 불러온 미읽음 알림/ })
    .click();
  assert.equal(await page.locator(".notification.read").count(), 5);
  assert.equal(await page.locator("#markAllButton").isDisabled(), true);
  assert.equal(await page.locator("#markAllButton").innerText(), "전체 읽음");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  assert.equal(await page.locator("#inboxModes").isHidden(), true);
  assert.equal(await page.locator("#unreadButton").isDisabled(), true);
  assert.match(await page.locator(".settings-footnote").innerText(), /30초/);
  await app.evaluate(({Notification})=>{
    globalThis.originalNotificationShow=Notification.prototype.show;
    globalThis.testNotificationRequests=[];
    Notification.prototype.show=function(){globalThis.testNotificationObject=this;globalThis.testNotificationRequests.push({title:this.title,body:this.body,silent:this.silent});};
  });
  await page.getByRole("button",{name:"테스트 알림 보내기",exact:true}).click();
  assert.deepEqual(await app.evaluate(()=>globalThis.testNotificationRequests),[{title:"nuuasify",body:"테스트 알림이에요. 새 업무 알림도 여기에 표시됩니다.",silent:true}]);
  await app.evaluate(({Notification})=>{Notification.prototype.show=globalThis.originalNotificationShow;});
  await app.evaluate(({app,shell})=>{
    const require=process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    const permissions=require("./electron/platform/notification-permission.cjs");
    globalThis.permissionOriginal={native:permissions.nativePermission,open:shell.openExternal};
    globalThis.permissionStatus="authorized";globalThis.permissionOpened=[];
    permissions.nativePermission=async()=>globalThis.permissionStatus;
    shell.openExternal=async url=>{globalThis.permissionOpened.push(url);};
  });
  const notificationToggle=page.getByRole("checkbox",{name:"새 알림을 macOS에 표시",exact:true});
  await notificationToggle.check();
  assert.deepEqual(await app.evaluate(()=>globalThis.permissionOpened),[]);
  await notificationToggle.uncheck();
  await app.evaluate(()=>{globalThis.permissionStatus="denied";});
  await notificationToggle.check();
  await waitFor(()=>app.evaluate(()=>globalThis.permissionOpened.length===1),"denied notification permission opens system settings");
  assert.equal((await app.evaluate(()=>globalThis.permissionOpened))[0],`x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=${compatibility.bundleId}`);
  await page.getByRole("button",{name:"macOS 알림 설정",exact:true}).click();
  assert.equal(await app.evaluate(()=>globalThis.permissionOpened.length),2);
  await notificationToggle.uncheck();
  await app.evaluate(({app,shell})=>{
    const require=process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    require("./electron/platform/notification-permission.cjs").nativePermission=globalThis.permissionOriginal.native;
    shell.openExternal=globalThis.permissionOriginal.open;
  });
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
  await app.evaluate(({ app }) => {
    const require = process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    const service = require("./electron/services/notification-service.cjs").NotificationService;
    globalThis.originalUpdateSettings = service.prototype.updateSettings;
    service.prototype.updateSettings = () => { throw new Error("합성 설정 저장 오류"); };
  });
  await page.locator('[data-setting="keepWindowOnBlur"]').click();
  await page.getByRole('status').filter({ hasText: '합성 설정 저장 오류' }).waitFor();
  assert.equal(await page.locator('[data-setting="keepWindowOnBlur"]').isChecked(), true);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.setting), 'keepWindowOnBlur');
  await app.evaluate(({ app }) => {
    const require = process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    require("./electron/services/notification-service.cjs").NotificationService.prototype.updateSettings = globalThis.originalUpdateSettings;
  });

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
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:changed", {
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
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:changed", {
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
  assert.match(await page.locator("#content .error-message").innerText(), /^GitLab, /);
  await page.screenshot({ path: path.join(output, "05-offline-error.png") });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:changed", {
    accounts: [{ id: "unavailable", name: "Test", provider: "gitlab", error: "서비스에 연결할 수 없어요." }],
    notifications: [], online: true,
  }));
  await waitFor(() => page.locator("#content .error-message").innerText().then(text => text.includes("서비스에 연결할 수 없어요")), "connection errors remain visible without any service rows");
  assert.equal(await page.locator(".product-header").count(), 0);
  // Cached empty inboxes keep the same layout throughout background polling.
  for (const syncing of [false, true, false]) {
    await app.evaluate(({ BrowserWindow }, syncing) => {
      BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:changed", {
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
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:changed", {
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
  await app.evaluate(({app, BrowserWindow}) => {
    const require = process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    const Service = require("./electron/services/notification-service.cjs").NotificationService;
    globalThis.originalLoadOlder = Service.prototype.loadOlder;
    globalThis.olderFixture = {accounts:[{id:"older-test",provider:"gitlab",name:"Test",lastSyncAt:1234,truncated:true,hasOlder:true}],notifications:[],online:true};
    Service.prototype.loadOlder = async function(id) {
      if(id !== "older-test") throw Error("unexpected account");
      return {...globalThis.olderFixture,accounts:[{...globalThis.olderFixture.accounts[0],hasOlder:false}],notifications:[{id:"historical",accountId:id,product:"gitlab",title:"Historical notification",eventType:"review_requested",read:false,timestamp:"2020-01-01T00:00:00Z"}]};
    };
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:changed",globalThis.olderFixture);
  });
  await waitFor(()=>page.locator('[data-older-account]').count().then(n=>n===1),'older notifications footer');
  assert.equal(await page.locator('#content .demo-notice').count(),0);
  await page.locator('.inbox-older').screenshot({path:path.join(output,'older-notifications-footer.png')});
  await page.locator('[data-older-account]').click();
  await waitFor(()=>page.locator('[data-item-id="historical"]').count().then(n=>n===1),'older notification appended');
  assert.equal(await page.locator('[data-older-account]').count(),0);
  assert.equal(await page.locator('[data-item-id="historical"] .notification-event').innerText(), '리뷰 요청');
  await page.locator('#unreadButton').click();
  await page.locator('[data-item-id="historical"]').screenshot({path:path.join(output,'gitlab-event-label.png')});
  await app.evaluate(({app})=>{
    const require=process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    require("./electron/services/notification-service.cjs").NotificationService.prototype.loadOlder=globalThis.originalLoadOlder;
  });
  // These writes and external links stay inside the temporary synthetic profile.
  await page.locator("#allNotificationsButton").click();
  await page.evaluate(() => window.nuuasify.updateSettings({ markAsReadOnOpen: false }));
  await app.evaluate(({ app, BrowserWindow, shell }) => {
    const require = process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    const { NotificationService } = require("./electron/services/notification-service.cjs");
    globalThis.bundleReadOriginal = NotificationService.prototype.markRead;
    globalThis.bundleOpenOriginal = shell.openExternal;
    globalThis.bundleWrites = [];
    globalThis.bundleOpened = [];
    const now = Date.now();
    globalThis.bundleFixture = {
      accounts: [{ id: "bundle-test", name: "테스트 사용자, Atlassian", provider: "atlassian", baseUrl: "https://home.atlassian.com", lastSyncAt: now }],
      notifications: [0, 2, 4, 31].map((seconds, i) => ({
        id: `comment-${i}`, accountId: "bundle-test", product: "jira", actorName: "샘플 작성자",
        eventType: "comment", category: "work", subjectTitle: "예제 화면 필드 반영",
        title: "샘플 작성자 님이 업무 항목에 댓글을 추가했습니다", description: "샘플 작성자, 예제 화면 필드 반영",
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
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:changed", globalThis.bundleFixture);
  });
  await page.locator("[data-bundle]").waitFor({state:"attached"});
  const jiraService = page.locator('[data-group="product:jira"]');
  assert.equal(await jiraService.getAttribute("aria-expanded"), "false");
  await jiraService.click();
  await page.locator("[data-bundle]").waitFor();
  await page.locator("#allNotificationsButton").click();
  assert.equal(await jiraService.getAttribute("aria-expanded"), "true");
  await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:changed",globalThis.bundleFixture));
  assert.equal(await jiraService.getAttribute("aria-expanded"), "true");
  await jiraService.click();
  await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:changed",globalThis.bundleFixture));
  assert.equal(await jiraService.getAttribute("aria-expanded"), "false");
  await jiraService.click();
  assert.equal(await page.locator(".bundle-summary").count(), 1);
  assert.equal(await page.locator(".notification:visible").count(), 2);
  assert.match(await page.locator(".bundle-title").innerText(), /DEMO-2424, 댓글 3개/);
  assert.match(await page.locator(".bundle-note").innerText(), /읽지 않음 2개/);
  await page.screenshot({ path: path.join(output, "08-nuua-comment-bundle.png") });
  assert.equal(await page.locator('.bundle-children').first().evaluate(el=>getComputedStyle(el).borderLeftWidth), '0px');
  assert.equal(await page.locator('.bundle-children .notification').first().evaluate(el=>getComputedStyle(el).boxShadow), 'none');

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
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:changed", {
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
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:changed", globalThis.bundleFixture);
  });
  await waitFor(() => page.locator(".bundle-title").innerText().then(text => text.includes("페이지 업데이트 4개")), "Confluence multi-page bundle");
  assert.equal(await page.locator('[data-group="product:confluence"]').getAttribute("aria-expanded"),"false");
  await page.locator('[data-group="product:confluence"]').click();
  assert.equal(await page.locator(".bundle-note").innerText(), "읽지 않음 3개");
  await page.locator("[data-bundle]").click();
  assert.equal(await page.locator(".bundle-children .notification:visible").count(), 4);
  await page.locator(".bundle-children .open-notification").first().click();
  assert.equal((await app.evaluate(() => globalThis.bundleOpened)).at(-1), "https://team.example.invalid/wiki/spaces/DEMO/history/103");
  assert.equal(await page.locator(".bundle-children .notification-destination").count(), 4);
  await page.locator(".bundle-children .notification-original").first().click();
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
    require("./electron/services/notification-service.cjs").NotificationService.prototype.markRead = globalThis.bundleReadOriginal;
    shell.openExternal = globalThis.bundleOpenOriginal;
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:changed", { accounts: [], notifications: [], online: true });
  });
  // Work queries and opened links use synthetic state inside this temporary app.
  await app.evaluate(({ app, shell, BrowserWindow }) => {
    const require = process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    const { WorkService } = require("./electron/services/work-service.cjs");
    const { NotificationService } = require("./electron/services/notification-service.cjs");
    globalThis.workOriginal = { context:require("./electron/services/context-service.cjs").ContextService.prototype.get, refresh: WorkService.prototype.refresh, snapshot: WorkService.prototype.snapshot, open: shell.openExternal, feed: NotificationService.prototype.refreshOnOpen };
    NotificationService.prototype.refreshOnOpen = () => new Promise(resolve => { globalThis.finishWorkFeed = resolve; });
    const issue = (key, patch = {}) => ({ key, accountId:"bundle-test", title: "Synthetic task", url: `https://team.example.invalid/browse/${key}`, assignedToMe: true, assignee: "Test", status: "진행 중", statusCategory: "indeterminate", links: [], ...patch });
    globalThis.workFixture = { loaded: true, online: true, accounts: [
      { accountId: "bundle-test", provider: "atlassian", lastSyncAt: Date.now(), issues: [issue("DEMO-2424", { parent: {key:"DEMO-100",title:"Parent initiative with a longer summary that should truncate cleanly",url:"https://team.example.invalid/browse/DEMO-100"}, referencedByMe: true, mergeRequestLinks: [{url:"https://git.example.invalid/team/web/-/merge_requests/1",iid:1,project:"team/web",source:"comment",commentUrl:"https://team.example.invalid/browse/DEMO-2424?focusedCommentId=42"}] }), issue("DEMO-999", { assignedToMe: false, reportedByMe: true, statusCategory: "done", status: "완료" })] },
      { accountId: "work-gitlab", provider: "gitlab", lastSyncAt: Date.now(), mergeRequests: [
        { id: "linked", accountId: "work-gitlab", iid: 1, project: "example-web", title: "Linked MR", primaryKeys:["DEMO-2424"], state:"opened", metadataKnown:true, url: "https://git.example.invalid/team/web/-/merge_requests/1", linkedKeys: ["DEMO-2424"], reviewerAssigned: true, reviewState: "unreviewed", pipelineStatus: "success" },
        { id:"historical", accountId:"work-gitlab", iid:3, project:"example-web", title:"Historical MR", source:"comment", primaryKeys:["DEMO-2453"], state:"merged", linkedKeys:["DEMO-2424"], reviewerAssigned:true, reviewState:"unreviewed", url:"https://git.example.invalid/team/web/-/merge_requests/3" },
        { id: "unlinked", accountId: "work-gitlab", iid: 2, project: "example-ds", title: "Standalone MR", url: "https://git.example.invalid/team/web/-/merge_requests/2", linkedKeys: [], reviewerAssigned: true, reviewState: "unknown" },
      ] },
    ] };
    const now = Date.now();
    globalThis.workFixture.accounts[1].mergeRequests[0].createdAt = new Date(now-3600000).toISOString();
    Object.assign(globalThis.workFixture.accounts[1].mergeRequests[1],{createdAt:new Date(now-7200000).toISOString(),mergedAt:new Date(now-600000).toISOString(),mergedByName:"김개발"});
    globalThis.timelineCalls=[];
    globalThis.timelineMode="pending";
    require("./electron/services/context-service.cjs").ContextService.prototype.get = async (key,options) => {
      globalThis.timelineCalls.push({key,options});
      if (globalThis.timelineMode === "error") throw new Error("합성 상세 조회 오류");
      if (globalThis.timelineMode === "pending") await new Promise(resolve=>{globalThis.finishTimeline=resolve;});
      return {work:globalThis.workFixture,description:{text:"Ticket body",truncated:false},comments:{items:[{id:"timeline-comment",url:"https://team.example.invalid/browse/DEMO-2424?focusedCommentId=timeline-comment",text:"예약 취소 케이스 확인했어요.\nMR에 반영했습니다.",authorName:"김개발",createdAt:new Date(now-1800000).toISOString()}],total:1,truncated:false,unavailable:false},
        changes:{items:[{id:"status-1",from:"진행 중",to:"리뷰 중",timestamp:new Date(now-1200000).toISOString(),authorName:"임개발"}],total:1,truncated:false,unavailable:globalThis.timelineMode==="partial"},fetchedAt:Date.now(),stale:false};
    };
    WorkService.prototype.snapshot = () => globalThis.workFixture;
    WorkService.prototype.refresh = () => new Promise(resolve => { globalThis.finishWork = () => resolve(globalThis.workFixture); });
    globalThis.workOpened = [];
    shell.openExternal = async url => { globalThis.workOpened.push(url); };
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:changed", { ...globalThis.bundleFixture, notifications: globalThis.bundleFixture.notifications.map(item => ({ ...item, read: true })) });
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
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:work-changed",{...globalThis.workFixture,accounts:[globalThis.workFixture.accounts[0],{provider:"gitlab",lastSyncAt:null,loading:true,mergeRequests:[]}]}));
  await waitFor(()=>page.locator(".work-card").count().then(n=>n===1),"partial Jira work stays visible while GitLab loads");
  assert.equal(await page.locator(".work-tabs .skeleton-count").count(),3);
  assert.equal(await page.locator(".skeleton-card").count(),0);
  await app.evaluate(() => globalThis.finishWork());
  await waitFor(() => page.locator(".work-card").count().then(n => n === 1), "my work excludes review-only cards");
  assert.equal(await page.locator(".work-tabs .skeleton-count").count(),0);
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:work-changed",{...globalThis.workFixture,accounts:globalThis.workFixture.accounts.map(account=>({...account,loading:true}))}));
  assert.equal(await page.locator(".work-card").count(),1);
  assert.equal(await page.locator(".work-tabs .skeleton-count").count(),0);
  assert.equal(await page.locator("#inboxModes").isHidden(), true);
  assert.equal(await page.locator("#unreadButton").isDisabled(), true);
  assert.doesNotMatch(await page.locator(".workboard").innerText(), /리뷰 지정, 상태 미확인/);
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.orderOriginalIssues = globalThis.workFixture.accounts[0].issues;
    const base = globalThis.orderOriginalIssues[0];
    globalThis.workFixture.accounts[0].issues = [...globalThis.orderOriginalIssues,
      { ...base, key: "DEMO-801", url: "https://team.example.invalid/browse/DEMO-801", title: "Ongoing example", mergeRequestLinks: [], priority: "High" },
      { ...base, key: "DEMO-802", url: "https://team.example.invalid/browse/DEMO-802", title: "Backlog example", mergeRequestLinks: [], status: "Backlog", statusCategory: "new", priority: "Highest" }];
    globalThis.workFixture.accounts[1].mergeRequests[0].state = "merged";
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:work-changed", globalThis.workFixture);
  });
  await waitFor(() => page.locator('.work-status-group').count().then(n => n === 3), 'my work status groups');
  assert.deepEqual(await page.locator('.work-group-heading').allTextContents(), ['배포 및 검증 확인 1', '진행 중 1', '할 일 / 백로그 1']);
  assert.deepEqual(await page.locator('.work-status-group').evaluateAll(groups => groups.map(group => group.dataset.workGroup)), ['follow-up', 'in-progress', 'backlog']);
  const groupBackgrounds = await page.locator('.work-group-heading').evaluateAll(headings => headings.map(heading => getComputedStyle(heading).backgroundColor));
  assert.equal(new Set(groupBackgrounds).size, 3);
  await page.screenshot({ path: path.join(output, "my-work-status-groups.png") });
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.workFixture.accounts[0].issues[0].deploymentStatus = "Dev 배포";
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:work-changed", globalThis.workFixture);
  });
  await page.getByRole('region', { name: '진행 중 (Dev 배포)', exact: true }).waitFor();
  assert.equal(await page.locator('.work-followup').count(), 0);
  assert.equal(await page.getByRole('region', { name: '진행 중 (Dev 배포)', exact: true }).getByLabel('배포 상태: Dev 배포', { exact: true }).innerText(), 'Dev 배포');
  await page.getByRole('region', { name: '진행 중 (Dev 배포)', exact: true }).screenshot({ path: path.join(output, "dev-deployed-work.png") });
  await app.evaluate(({ BrowserWindow }) => {
    delete globalThis.workFixture.accounts[0].issues[0].deploymentStatus;
    globalThis.workFixture.accounts[0].issues[0].status = "Ready for Release";
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:work-changed", globalThis.workFixture);
  });
  await waitFor(() => page.locator('.work-awaiting-next-step').count().then(n => n === 1), 'release-ready work remains in my work');
  assert.deepEqual(await page.locator('.work-group-heading').allTextContents(), ['진행 중 1', '할 일 / 백로그 1', '후속 절차 대기 1']);
  assert.equal(await page.locator('.work-awaiting-next-step .work-card').isVisible(), true);
  assert.equal(await page.locator('.work-awaiting-next-step .work-status.awaiting-next-step').innerText(), 'Ready for Release');
  assert.equal(await page.locator('.work-followup').count(), 0);
  assert.equal(await page.locator('.work-status.awaiting-next-step').evaluate(el => getComputedStyle(el).color), 'rgb(112, 83, 165)');
  await page.locator(".work-awaiting-next-step").screenshot({ path: path.join(output, "awaiting-next-step-work.png") });
  await app.evaluate(() => { globalThis.orderOriginalIssues[0].status = "진행 중"; });

  await app.evaluate(({ BrowserWindow }) => {
    globalThis.workFixture.accounts[0].issues = globalThis.orderOriginalIssues;
    globalThis.workFixture.accounts[1].mergeRequests[0].state = "opened";
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:work-changed", globalThis.workFixture);
  });
  await waitFor(() => page.locator('.work-card').count().then(n => n === 1), 'restore work fixture');
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.workFixture.accounts[0].issues[0].children = { items: [
      { key: "DEMO-901", title: "API 연결", url: "https://team.example.invalid/browse/DEMO-901", status: "진행 중", statusCategory: "indeterminate", assignee: "Demo" },
      { key: "DEMO-902", title: "화면 검증", url: "https://team.example.invalid/browse/DEMO-902", status: "완료", statusCategory: "done", assignee: "Reviewer" },
    ], truncated: false, unavailable: false };
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:work-changed", globalThis.workFixture);
  });
  const childToggle = page.locator('[data-work-children]');
  await waitFor(() => childToggle.count().then(n => n === 1), 'children summary');
  assert.equal(await childToggle.innerText(), '하위 작업 2개, 1개 완료');
  assert.equal(await page.locator('.work-children-list').isVisible(), false);
  assert.equal(await page.locator('.work-children-progress').getAttribute('value'), '1');
  assert.equal(await page.locator('.work-children-progress').getAttribute('max'), '2');
  await page.locator('.work-children').screenshot({path:path.join(output, 'child-work-summary.png')});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.evaluate(()=>{
    const content=document.querySelector('#content');
    const viewport=document.querySelector('.content-viewport');viewport.style.flex='none';viewport.style.height='200px';
    const trigger=document.querySelector('[data-work-children]');
    content.scrollTop += trigger.getBoundingClientRect().top-content.getBoundingClientRect().bottom+48;
  });
  const beforeExpandScroll=await page.locator('#content').evaluate(el=>el.scrollTop);
  // DOM click avoids Playwright scrolling the trigger into a different position first.
  await childToggle.evaluate(el=>el.click());
  assert.ok(await page.locator('#content').evaluate(el=>el.scrollTop)>beforeExpandScroll);
  const revealed=await page.locator('.work-children-list').boundingBox();
  const revealViewport=await page.locator('#content').boundingBox();
  assert.ok(revealed.y+revealed.height <= revealViewport.y+revealViewport.height);
  await page.locator('.content-viewport').screenshot({path:path.join(output,'expanded-content-revealed.png')});
  await page.evaluate(()=>{const el=document.querySelector('.content-viewport');el.style.flex='';el.style.height='';});
  await page.emulateMedia({reducedMotion:'no-preference'});
  assert.equal(await page.locator('.work-children-list').isVisible(), true);
  assert.equal(await page.locator('.work-child-link').count(), 2);
  assert.equal(await page.locator('.work-child-link').first().getAttribute('data-work-url'), 'https://team.example.invalid/browse/DEMO-901');
  assert.match(await page.locator('.work-children-list').innerText(), /담당자 Reviewer/);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:work-changed", globalThis.workFixture));
  assert.equal(await childToggle.getAttribute('aria-expanded'), 'true');
  await page.locator('.work-children').screenshot({path:path.join(output, 'child-tickets-expanded.png')});
  await childToggle.click();
  assert.equal(await page.locator('.work-children-list').isVisible(), false);

  await app.evaluate(({BrowserWindow})=>{
    globalThis.hierarchyOriginal = globalThis.workFixture.accounts[0].issues;
    const parent=globalThis.hierarchyOriginal[0];
    globalThis.workFixture.accounts[0].issues=[{...parent,accountId:'hierarchy-test'},
      {...parent,key:'DEMO-990',url:'https://team.example.invalid/browse/DEMO-990',title:'Hierarchy child',accountId:'hierarchy-test',
       parent:{key:parent.key,title:parent.title,url:parent.url},mergeRequestLinks:[],children:null}];
    BrowserWindow.getAllWindows()[0].webContents.send('nuuasify:work-changed',globalThis.workFixture);
  });
  await waitFor(()=>page.locator('.work-nested > .work-card').count().then(n=>n===1),'assigned child nested by status');
  assert.equal(await page.locator('.work-status-group > .work-card').count(),1);
  assert.equal(await page.locator('.work-nested > .work-card').isVisible(),true);
  await page.locator('.work-nested').screenshot({path:path.join(output,'assigned-work-hierarchy.png')});
  await app.evaluate(({BrowserWindow})=>{
    globalThis.workFixture.accounts[0].issues[1].status='Ready for Merge';
    BrowserWindow.getAllWindows()[0].webContents.send('nuuasify:work-changed',globalThis.workFixture);
  });
  await waitFor(()=>page.locator('.work-awaiting-next-step > .work-card').count().then(n=>n===1),'different-status child standalone');
  assert.equal(await page.locator('.work-nested').count(),0);
  assert.equal(await page.locator('.work-awaiting-next-step .work-status').first().innerText(), 'Ready for Merge');
  assert.equal(await page.locator('.work-awaiting-next-step .work-followup').count(),0);
  await app.evaluate(({BrowserWindow})=>{
    globalThis.workFixture.accounts[0].issues=globalThis.hierarchyOriginal;
    BrowserWindow.getAllWindows()[0].webContents.send('nuuasify:work-changed',globalThis.workFixture);
  });
  const tabMotion=await page.locator('.work-tabs [data-segment-value="reviews"]').evaluate(button=>{
    button.click();
    const animation=document.querySelector('.work-tabs .segmented-indicator').getAnimations()[0];
    return animation ? animation.effect.getKeyframes().map(frame=>frame.transform) : [];
  });
  assert.equal(tabMotion.length,2);assert.notEqual(tabMotion[0],tabMotion[1]);
  await assertSegmentIndicator(page);
  assert.equal(await page.locator(".work-card").count(),2);
  assert.match(await page.locator(".workboard").innerText(), /리뷰 지정, 상태 미확인/);
  assert.doesNotMatch(await page.locator(".workboard").innerText(), /Historical MR/);
  await page.screenshot({path:path.join(output,"15-review-requests.png")});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.locator('.work-tabs [data-segment-value="mine"]').click();
  assert.equal(await page.locator('.work-tabs .segmented-indicator').evaluate(el=>el.getAnimations().length),0);
  await assertSegmentIndicator(page);
  await page.emulateMedia({reducedMotion:'no-preference'});
  assert.match(await page.locator(".workboard").innerText(), /빌드 성공/);
  assert.match(await page.locator(".work-tabs").innerText(), /내 업무/);
  assert.doesNotMatch(await page.locator(".work-tabs").innerText(), /내 차례/);
  await page.screenshot({ path: path.join(output, "10-work-my-turn.png") });
  await page.locator('.work-tabs [data-segment-value="mine"]').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator('.work-tabs [aria-pressed="true"]').getAttribute('data-segment-value'), 'reviews');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.segmentValue), 'reviews');
  await page.keyboard.press('Home');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.segmentValue), 'mine');

  await page.locator('.work-tabs [data-segment-value="tickets"]').click();
  await assertSegmentIndicator(page);
  await page.locator('.work-tabs').screenshot({path:path.join(output,'26-work-segmented-control.png')});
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
  await workCard.locator("a.work-key").click();
  await workCard.locator(".work-title-link").click();
  assert.deepEqual(await app.evaluate(() => globalThis.workOpened), ["https://team.example.invalid/browse/DEMO-100", ...Array(2).fill("https://team.example.invalid/browse/DEMO-2424")]);
  assert.equal(await workCard.locator(".work-mr").count(), 2);
  assert.equal(await workCard.locator('[data-mr-relationship="work"]').count(),1);
  assert.equal(await workCard.locator('[data-mr-relationship="comment-mention"]').count(),1);
  assert.equal(await workCard.locator('.work-main-mrs [data-mr-relationship="work"]').count(),1);
  assert.match(await workCard.locator('.work-main-mrs').innerText(),/메인 작업 MR/);
  const referenceToggle=workCard.locator('.work-reference-toggle');
  assert.equal(await referenceToggle.getAttribute('aria-expanded'),'false');
  assert.equal(await workCard.locator('.work-reference-list').isHidden(),true);
  await page.locator('#toast').waitFor({state:'hidden'});
  await page.screenshot({path:path.join(output,'22-main-mr-and-collapsed-references.png')});
  await referenceToggle.click();
  assert.equal(await workCard.locator('.work-reference-list').isVisible(),true);
  assert.match(await workCard.locator('[data-mr-relationship="comment-mention"]').innerText(),/참고 MR/);
  assert.doesNotMatch(await workCard.innerText(), /댓글에서 연결/);
  assert.match(await workCard.innerText(), /병합됨/);
  await workCard.getByRole("link", { name:"Linked MR", exact:true }).click();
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
    label: getComputedStyle(el.parentElement.querySelector(".work-disclosure-label")).textDecorationLine,
    action: getComputedStyle(el.querySelector(".work-disclosure-action")).textDecorationLine,
    separated: el.querySelector(".work-disclosure-action").getBoundingClientRect().left > el.parentElement.querySelector(".work-disclosure-label").getBoundingClientRect().right + 20,
  })), { label: "none", action: "underline", separated: true });
  await page.keyboard.press("Tab");
  await workDisclosure.focus();
  assert.equal(await workDisclosure.evaluate(el => el.matches(":focus-visible")), true);
  await workDisclosure.press("Enter");
  await workCard.getByRole("status",{name:"활동을 가져오고 있어요",exact:true}).waitFor();
  await waitFor(()=>app.evaluate(()=>typeof globalThis.finishTimeline === "function"),"lazy timeline fetch starts");
  assert.equal(await workCard.locator('.timeline-list, .timeline-date, .timeline-event, .work-timeline .work-disclosure').count(),0);
  await page.screenshot({path:path.join(output,"23-timeline-initial-skeleton-only.png")});
  await app.evaluate(()=>{globalThis.timelineMode="success";globalThis.finishTimeline();});
  await workCard.locator('[data-event-kind="status"]').waitFor();
  assert.equal(await referenceToggle.getAttribute("aria-expanded"),"true");
  await assertIconCentered(workCard.locator(".timeline-refresh"));
  assert.equal(await workCard.locator(".work-disclosure-row .timeline-refresh").count(),1);
  assert.equal(await workCard.locator(".work-timeline > .timeline-refresh").count(),0);
  assert.equal(await workCard.locator('[data-event-kind="comment"]').count(),0);
  assert.equal(await workCard.locator('[data-event-kind="notification"]').count(),0);
  assert.equal(await workCard.locator('[data-event-kind="mr-merged"]').count(),0);
  assert.equal(await workCard.locator('[data-event-kind="mr-created"]').count(),1);
  assert.match(await workCard.locator(".work-timeline").innerText(),/진행 중 → 리뷰 중/);
  const eventTimes = await workCard.locator(".timeline-event time").evaluateAll(elements=>elements.map(el=>Date.parse(el.dateTime)));
  assert.deepEqual(eventTimes,[...eventTimes].sort((a,b)=>b-a));
  assert.equal(await workCard.locator(".work-timeline").evaluate(el=>el.scrollWidth>el.clientWidth),false);
  assert.deepEqual(await app.evaluate(()=>globalThis.timelineCalls[0]),{key:"DEMO-2424",options:{site:"team.example.invalid",accountId:"bundle-test",refresh:false}});
  await workCard.locator('[data-event-kind="status"] .timeline-title').click();
  assert.equal((await app.evaluate(()=>globalThis.workOpened)).at(-1),"https://team.example.invalid/browse/DEMO-2424");
  assert.equal(await workDisclosure.getAttribute("aria-expanded"), "true");
  const bottomDisclosure = workCard.locator('.work-timeline [aria-label="활동 접기"]');
  assert.deepEqual(await bottomDisclosure.evaluate(el => ({
    background: getComputedStyle(el).backgroundColor,
    arrow: getComputedStyle(el.querySelector("svg")).transform,
  })), { background: "rgba(0, 0, 0, 0)", arrow: "matrix(0, -1, 1, 0, 0, 0)" });
  await page.screenshot({ path: path.join(output, "18-work-text-disclosure.png") });
  assert.equal(await workCard.locator(".work-disclosure-row > .work-disclosure-label").count(),1);
  assert.equal(await workCard.locator(".work-timeline .timeline-heading").count(),0);
  await workCard.locator(".work-disclosure-row").scrollIntoViewIfNeeded();
  await page.screenshot({path:path.join(output,"21-single-activity-header.png")});
  await bottomDisclosure.focus();
  await bottomDisclosure.press("Space");
  assert.equal(await workDisclosure.evaluate(el => el === document.activeElement), true);
  assert.equal(await workCard.locator(".work-timeline").count(), 0);
  assert.equal(await workDisclosure.getAttribute("aria-expanded"), "false");
  await workDisclosure.click();
  assert.equal(await app.evaluate(()=>globalThis.timelineCalls.length),1);
  await app.evaluate(()=>{globalThis.timelineMode="pending";globalThis.finishTimeline=undefined;});
  await workCard.getByRole("button",{name:"활동 새로고침",exact:true}).click();
  await waitFor(()=>app.evaluate(()=>typeof globalThis.finishTimeline === "function"),"timeline refresh starts");
  assert.equal(await workCard.locator('.timeline-loading').count(),0);
  assert.equal(await workCard.locator('[data-event-kind="status"]').count(),1);
  assert.equal(await workCard.locator('.timeline-refresh').getAttribute('aria-busy'),'true');
  assert.equal(await workCard.locator('.timeline-refresh').isDisabled(),true);
  await page.screenshot({path:path.join(output,"24-timeline-refresh-keeps-content.png")});
  await app.evaluate(()=>{globalThis.timelineMode="success";globalThis.finishTimeline();});
  await waitFor(()=>workCard.locator('.timeline-refresh').getAttribute('aria-busy').then(v=>v==='false'),"timeline refresh completes");
  await app.evaluate(()=>{globalThis.timelineMode="error";});
  await workCard.getByRole("button",{name:"활동 새로고침",exact:true}).click();
  await workCard.getByText(/합성 상세 조회 오류/).waitFor();
  assert.equal(await workCard.locator('[data-event-kind="status"]').count(),1);
  await app.evaluate(()=>{globalThis.timelineMode="partial";});
  await workCard.getByRole("button",{name:"다시 확인",exact:true}).click();
  await workCard.getByText(/상태 변경 이력을 가져오지 못했어요/).waitFor();
  assert.equal(await workCard.locator('[data-event-kind="mr-created"]').count(),1);
  await workCard.locator('.work-timeline [aria-label="활동 접기"]').click();
  assert.equal(await app.evaluate(() => globalThis.bundleWrites.length), writesBeforeWork);
  if (await page.locator("#searchRow").isHidden()) await page.locator("#searchButton").click();
  await page.locator("#searchInput").fill("example-ds");
  assert.equal(await page.locator(".work-card").count(), 1);
  await page.locator("#searchInput").fill("");
  await page.locator("#searchButton").click();
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.workFixture.accounts[1].mergeRequests[0].state="merged";
    globalThis.workFixture.accounts[1].mergeRequests.push({ ...globalThis.workFixture.accounts[1].mergeRequests[0], id: "closed-work", iid: 91, state: "closed", draft: true, url: "https://git.example.invalid/example-web/-/merge_requests/91" });
    globalThis.workFixture.accounts[1].error = "업무 조회 권한을 확인해 주세요.";
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:work-changed", globalThis.workFixture);
  });
  await page.getByText(/GitLab 업무, 업무 조회 권한/).waitFor();
  await workCard.getByRole("link",{name:"Jira 열기 ↗",exact:true}).click();
  assert.equal((await app.evaluate(()=>globalThis.workOpened)).at(-1),"https://team.example.invalid/browse/DEMO-2424");
  assert.equal(await app.evaluate(() => globalThis.bundleWrites.length), writesBeforeWork);
  assert.equal(await page.locator(".work-card").count(), 3);
  await page.screenshot({ path: path.join(output, "11-work-partial-error.png") });
  assert.equal(await workCard.locator('.work-main-mrs + .work-followup').count(), 1);
  assert.match(await workCard.locator('.work-followup').innerText(), /배포 및 검증 진행 상황/);
  await page.screenshot({ path: path.join(output, "post-merge-guidance.png") });
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.workFixture.accounts[0].issues[0].statusCategory = "done";
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:work-changed", globalThis.workFixture);
  });
  await waitFor(() => workCard.locator('.work-followup').count().then(count => count === 0), 'completed Jira hides guidance');
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.workFixture.accounts[0].issues[0].statusCategory = "indeterminate";
    globalThis.workFixture.accounts[1].mergeRequests = globalThis.workFixture.accounts[1].mergeRequests.filter(mr => mr.id !== "closed-work");
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:work-changed", globalThis.workFixture);
  });

  assert.equal(await workCard.locator('.work-main-mrs').isVisible(), true);
  assert.match(await workCard.locator('.work-main-mrs').innerText(), /병합됨/);
  assert.match(await workCard.locator('.work-main-mrs').innerText(), /메인 작업 MR/);
  await app.evaluate(({ BrowserWindow }) => {
    Object.assign(globalThis.workFixture.accounts[1].mergeRequests[0], { state: "closed", draft: true });
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:work-changed", globalThis.workFixture);
  });
  await waitFor(() => workCard.locator('.work-main-mrs').count().then(count => count === 0), 'closed MR leaves main area');
  const closedToggle = workCard.locator('.work-reference-toggle');
  assert.match(await closedToggle.innerText(), /참고 및 닫힌 MR/);
  if (await closedToggle.getAttribute('aria-expanded') === 'false') await closedToggle.click();
  const closedWork = workCard.locator('.work-reference-list [data-mr-relationship="work"]');
  assert.match(await closedWork.innerText(), /닫힘/);
  assert.doesNotMatch(await closedWork.innerText(), /초안|메인 작업 MR/);
  await page.screenshot({ path: path.join(output, "closed-work-mrs-in-references.png") });
  await closedToggle.click();
  assert.equal(await workCard.locator('.work-reference-list').isHidden(), true);
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.workFixture.accounts[1].linksUnavailable = true;
    globalThis.workFixture.accounts[1].mergeRequests[1].metadataKnown = false;
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:work-changed", globalThis.workFixture);
  });
  await closedToggle.click();
  const unavailableMR = workCard.locator('[data-mr-relationship="comment-mention"]');
  await waitFor(() => unavailableMR.locator('.work-mr-unavailable').count().then(count => count === 2), 'unavailable MR is plain text');
  assert.equal(await unavailableMR.locator('a, [data-work-url]').count(), 0);
  assert.equal(await page.getByText('일부 MR 상세에 접근하지 못했어요. 확인한 원본 링크는 표시합니다.').count(), 0);
  await page.screenshot({ path: path.join(output, "unavailable-mr-disabled.png") });



  await app.evaluate(({ app, shell, BrowserWindow }) => {
    const require = process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    const { WorkService } = require("./electron/services/work-service.cjs");
    require("./electron/services/notification-service.cjs").NotificationService.prototype.refreshOnOpen = globalThis.workOriginal.feed;
    require("./electron/services/context-service.cjs").ContextService.prototype.get=globalThis.workOriginal.context;
    WorkService.prototype.refresh = globalThis.workOriginal.refresh;
    WorkService.prototype.snapshot = globalThis.workOriginal.snapshot;
    shell.openExternal = globalThis.workOriginal.open;
    BrowserWindow.getAllWindows()[0].webContents.send("nuuasify:changed", { accounts: [], notifications: [], online: true });
  });
  if (!uiOnly) {
    const encryption = await app.evaluate(({ safeStorage }) => ({
      available: safeStorage.isEncryptionAvailable(),
      roundtrip: safeStorage.decryptString(safeStorage.encryptString("synthetic-canary")),
    }));
    assert.equal(encryption.available, true);
    assert.equal(encryption.roundtrip, "synthetic-canary");
  }
  await page.keyboard.press("Escape");
  await waitFor(
    () =>
      app.evaluate(
        ({ BrowserWindow }) => !BrowserWindow.getAllWindows()[0].isVisible(),
      ),
    "Escape hides window",
  );
  await app.evaluate(() => globalThis.testNotificationObject.emit("click"));
  await page.locator(".welcome").waitFor();
  assert.equal(await page.locator("#viewTitle").innerText(), "알림");
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), true);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await app.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const notifications = [1, 2].map(id => ({ id: String(id), accountId: "route", product: "jira", read: true,
      title: "님이 댓글을 추가했습니다", actorName: "Writer", timestamp: `2026-10-22T00:00:0${id}Z`,
      url: `https://team.atlassian.net/browse/DEMO-1?focusedCommentId=${id}` }));
    contents.send("nuuasify:changed", { accounts: [{ id: "route", provider: "atlassian", name: "Route", lastSyncAt: Date.now() }], notifications });
    contents.send("nuuasify:shown", { targets: [{ id: "1", accountId: "route" }] });
  });
  const targetRow = page.locator('.notification[data-item-id="1"][data-account-id="route"]');
  await targetRow.waitFor({ state: "visible" });
  assert.equal(await targetRow.locator(".open-notification").evaluate(element => element === document.activeElement), true);
  assert.equal(await page.locator("#allNotificationsButton").getAttribute("aria-pressed"), "true");
  await page.screenshot({ path: path.join(output, "28-system-notification-target.png") });
  await app.evaluate(({ app }) => {
    const require = process.getBuiltinModule("node:module").createRequire(`${app.getAppPath()}/package.json`);
    const Service = require("./electron/services/notification-service.cjs").NotificationService;
    const snapshot = Service.prototype.snapshot;
    Service.prototype.snapshot = function(...args) {
      globalThis.arrivalService = this;
      Service.prototype.snapshot = snapshot;
      return snapshot.apply(this, args);
    };
  });
  await page.evaluate(() => window.nuuasify.getState());
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await app.evaluate(() => globalThis.arrivalService.emit("new-notifications", [{ id: "fresh", accountId: "synthetic" }]));
  assert.equal(await page.locator("#viewTitle").innerText(), "설정");
  await app.evaluate(({ BrowserWindow, app }) => {
    BrowserWindow.getAllWindows()[0].hide();
    app.emit("second-instance", {}, [], process.cwd());
  });
  await waitFor(async () => (await page.locator("#viewTitle").innerText()) === "알림", "new arrival redirects on next open");
  await app.evaluate(({ app, BrowserWindow }) => { app.focus({ steal: true }); BrowserWindow.getAllWindows()[0].focus(); });
  nativeFocusVerified = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused());
  if (!uiOnly || nativeFocusVerified) {
    await waitFor(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused()), "inbox is actively observed before navigating away");
    await page.evaluate(() => window.nuuasify.getState());
    await page.getByRole("button", { name: "설정", exact: true }).click();
    await app.evaluate(({ BrowserWindow, app }) => {
      BrowserWindow.getAllWindows()[0].hide();
      app.emit("second-instance", {}, [], process.cwd());
    });
    assert.equal(await page.locator("#viewTitle").innerText(), "설정");
    nativeFocusVerified = true;
  }
  await app.close();
  page = await launch();
  await page.getByRole("button", { name: "설정", exact: true }).click();
  assert.equal(
    await page
      .getByRole("checkbox", { name: "다른 창을 눌러도 유지", exact: true })
      .isChecked(),
    true,
  );
  await app.evaluate(({ BrowserWindow }) => { globalThis.testPopup = BrowserWindow.getAllWindows()[0]; });
  if (!uiOnly || nativeFocusVerified) {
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
  }
  const crashLogOffset = (await fs.readFile(env.NUUASIFY_DIAGNOSTIC_LOG, "utf8")).length;
  const rendererCrashed = page.waitForEvent("crash");
  await app.evaluate(({ app }) => {
    app.emit("second-instance", {}, [], process.cwd());
    globalThis.testPopup.webContents.forcefullyCrashRenderer();
  });
  await rendererCrashed;
  await waitFor(async () => {
    const log = (await fs.readFile(env.NUUASIFY_DIAGNOSTIC_LOG, "utf8")).slice(crashLogOffset);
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
        nativeFocusVerified,
        skipped: nativeFocusVerified ? [] : ["native focus-dependent inbox acknowledgement", "blur hide", "keep-on-blur"],
        executablePath,
        appVersion: identity.appVersion,
        displayName,
        safeStorageVerified: !uiOnly,
        legacyEncryptionVerified: Boolean(process.env.NUUASIFY_MIGRATION_FIXTURE),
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
          ...(nativeFocusVerified ? ["native reopen preserves state unless a new arrival has not been observed in inbox"] : []),
          "role badges, Jira title/key links and conditional post-merge guidance",
          "cold count/list skeletons, partial work loading, cached refresh and reduced motion",
          "offline/error state",
          "XSS escaping",
          "settings persistence",
          ...(!uiOnly ? ["macOS safeStorage"] : []),
          "Escape hide",
          ...(nativeFocusVerified ? ["blur hide", "keep-on-blur"] : []),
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
