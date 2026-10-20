"use strict";

const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  shell,
  Tray,
  safeStorage,
  powerMonitor,
  Notification,
} = require("electron");
const { getPopoverPosition } = require("./window-position.cjs");
const { AccountStore } = require("./account-store.cjs");
const { WorkService } = require("./work-service.cjs");
const { createTrayIconSelector } = require("./tray-icon.cjs");
const { createProviders } = require("./providers.cjs");
const { NotificationService } = require("./notification-service.cjs");
const {
  createControlHandler,
  startControlServer,
} = require("./control-server.cjs");

// Keep the original Chromium keychain identity and data directory across rebrands.
// Display names come from the bundle and UI; changing this can orphan saved tokens.
app.setName("Nudge");
app.setPath(
  "userData",
  process.env.NUDGE_TEST_USER_DATA ||
    path.join(app.getPath("appData"), "Nudge"),
);
const WINDOW_SIZE = { width: 500, height: 400 };
const diagnosticPath =
  process.env.NUDGE_DIAGNOSTIC_LOG ||
  path.join(os.tmpdir(), "nudge-runtime.log");
let window;
let tray;
let selectTrayIcon;
let currentTrayIcon;
let service;
let workService;
let isQuitting = false;
let blurTimer;
let focusGraceUntil = 0;
let settingsDialogOpen = false;
let controlServer;
let rendererReady = false;
let firstPaintReady = false;
let showWhenReady = false;
let syncStarted = false;
let syncStartTimer;
let onlineWhenReady = true;
let rendererRecoveryAttempts = 0;

function openExternal(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("열 수 없는 링크예요.");
  }
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("HTTPS 링크만 열 수 있어요.");
  return shell.openExternal(url.href);
}

function log(message, details) {
  fs.appendFileSync(
    diagnosticPath,
    `${new Date().toISOString()} ${message}${details ? ` ${JSON.stringify(details)}` : ""}\n`,
  );
}

function positionWindow() {
  const bounds = tray.getBounds();
  const display = screen.getDisplayNearestPoint({
    x: Math.round(bounds.x + bounds.width / 2),
    y: Math.round(bounds.y + bounds.height / 2),
  });
  const position = getPopoverPosition(bounds, WINDOW_SIZE, display.workArea);
  window.setPosition(position.x, position.y, false);
}

function showWindow() {
  if (!window || window.isDestroyed() || !tray) return;
  showWhenReady = true;
  if (!rendererReady || !firstPaintReady) {
    log("window-show-deferred");
    return;
  }
  showWhenReady = false;
  clearTimeout(blurTimer);
  focusGraceUntil = Date.now() + 250;
  positionWindow();
  window.webContents.send("nudge:shown");
  window.show();
  window.focus();
  if (syncStarted) void service.refreshOnOpen();
}

function hideWindow() {
  showWhenReady = false;
  window?.hide();
}

function finishWindowPreparation() {
  if (!rendererReady || !firstPaintReady) return;
  if (showWhenReady) showWindow();
  // Let the prepared UI paint before synchronous macOS Keychain access can wait.
  if (!syncStarted && !syncStartTimer) {
    syncStartTimer = setTimeout(() => {
      syncStartTimer = null;
      if (isQuitting) return;
      syncStarted = true;
      log("background-sync-started");
      void service.setOnline(onlineWhenReady);
      service.start();
    }, 100);
  }
}

function updateTray(state) {
  const count = state.notifications.filter((item) => !item.read).length;
  const nextIcon = selectTrayIcon(count, state.settings.showUnreadCount);
  if (nextIcon !== currentTrayIcon) {
    tray.setImage(nextIcon);
    currentTrayIcon = nextIcon;
  }
  const errors = state.accounts.some((account) => account.error);
  const status = !state.online
    ? "오프라인"
    : errors
      ? "연결 확인 필요"
      : state.accounts.length
        ? `${count}개 읽지 않음`
        : "계정을 연결해 주세요";
  tray.setToolTip(`nuuasify · ${status}`);
  tray.setTitle(errors ? "!" : "");
}

function loginAtStartup(enabled) {
  if (!process.env.NUDGE_TEST_USER_DATA)
    app.setLoginItemSettings({ openAtLogin: enabled, openAsHidden: true });
  service?.publish();
}

function contextMenu() {
  return Menu.buildFromTemplate([
    { label: "nuuasify 열기", click: showWindow },
    { label: "nuuasify 숨기기", click: hideWindow },
    { label: "새로고침", click: () => void service.refresh() },
    { type: "separator" },
    {
      label: "다른 창을 눌러도 유지",
      type: "checkbox",
      checked: service.store.settings().keepWindowOnBlur,
      click: (item) =>
        service.updateSettings({ keepWindowOnBlur: item.checked }),
    },
    {
      label: "로그인 시 자동 실행",
      type: "checkbox",
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => loginAtStartup(item.checked),
    },
    { type: "separator" },
    { label: "nuuasify 종료", click: () => app.quit() },
  ]);
}

function allowRenderer(event) {
  if (
    event.sender !== window.webContents ||
    event.senderFrame !== window.webContents.mainFrame
  )
    throw new Error("허용하지 않은 요청이에요.");
}

function handle(channel, callback) {
  ipcMain.handle(channel, async (event, ...args) => {
    allowRenderer(event);
    try {
      return { ok: true, value: await callback(...args) };
    } catch (cause) {
      return { ok: false, error: cause.message };
    }
  });
}

async function loadWork(manual = false) {
  workService.start();
  // Cold starts need the initial feed's ticket keys before enriching cards.
  await service.refreshOnOpen();
  return workService.refresh({ minAgeMs: manual === true ? 10000 : 120000 });
}
function registerBridge() {
  handle("nudge:state", () => ({
    ...service.snapshot(),
    openAtLogin: app.getLoginItemSettings().openAtLogin,
  }));
  handle("nudge:account-add", (input) => service.addAccount(input));
  handle("nudge:account-remove", (id) => service.removeAccount(String(id)));
  handle("nudge:refresh", () => service.refresh());
  handle("nudge:work", loadWork);
  handle("nudge:settings", (patch) => service.updateSettings(patch || {}));
  handle("nudge:read", ({ accountId, ids, read }) =>
    service.markRead(accountId, ids, read),
  );
  handle("nudge:login", (enabled) => {
    loginAtStartup(enabled === true);
    return app.getLoginItemSettings().openAtLogin;
  });
  handle("nudge:open", openExternal);
  handle("nudge:get-runtime", () => ({ appVersion: app.getVersion() }));
  ipcMain.on("nudge:hide", (event) => {
    allowRenderer(event);
    hideWindow();
  });
  ipcMain.on("nudge:online", (event, online) => {
    allowRenderer(event);
    onlineWhenReady = online === true;
    if (syncStarted) void service.setOnline(onlineWhenReady);
  });
  ipcMain.on("nudge:ready", (event) => {
    allowRenderer(event);
    rendererReady = true;
    rendererRecoveryAttempts = 0;
    log("renderer-ready");
    finishWindowPreparation();
  });
  ipcMain.on("nudge:dialog", (event, open) => {
    allowRenderer(event);
    settingsDialogOpen = open === true;
  });
}

function createWindow() {
  const root =
    app.isPackaged &&
    fs.existsSync(path.join(process.resourcesPath, "ui", "desktop.html"))
      ? path.join(process.resourcesPath, "ui")
      : path.join(__dirname, "..");
  window = new BrowserWindow({
    ...WINDOW_SIZE,
    title: "nuuasify",
    show: false,
    ...(process.platform === "darwin" ? { type: "panel" } : {}),
    paintWhenInitiallyHidden: true,
    frame: false,
    resizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: "#ffffff",
    hasShadow: true,
    webPreferences: {
      preload:
        root === path.join(__dirname, "..")
          ? path.join(__dirname, "preload.cjs")
          : path.join(root, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  if (process.platform === "darwin") {
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
  }
  showWhenReady = Boolean(process.env.NUDGE_TEST_USER_DATA) ||
    !app.getLoginItemSettings().wasOpenedAtLogin;
  window.on("ready-to-show", () => {
    firstPaintReady = true;
    log("renderer-first-paint");
    finishWindowPreparation();
  });
  window.webContents.on("did-start-loading", () => {
    clearTimeout(blurTimer);
    rendererReady = false;
    showWhenReady ||= window.isVisible();
    window.hide();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler(
    (_contents, _permission, callback) => callback(false),
  );
  window.on("blur", () => {
    clearTimeout(blurTimer);
    if (!rendererReady) return;
    blurTimer = setTimeout(
      () => {
        if (
          !window.isDestroyed() &&
          rendererReady &&
          !window.isFocused() &&
          !service.store.settings().keepWindowOnBlur &&
          !settingsDialogOpen
        )
          hideWindow();
      },
      Math.max(80, focusGraceUntil - Date.now()),
    );
  });
  window.on("close", (event) => {
    if (!isQuitting) {
      event.preventDefault();
      hideWindow();
    }
  });
  window.on("show", () => log("window-shown"));
  window.on("hide", () => {
    settingsDialogOpen = false;
    log("window-hidden");
  });
  window.webContents.on("did-finish-load", () => {
    log("renderer-loaded");
  });
  window.webContents.on("did-fail-load", (_event, code, description) =>
    log("renderer-load-failed", { code, description }),
  );
  window.webContents.on("render-process-gone", (_event, details) => {
    log("renderer-gone", { reason: details.reason });
    rendererReady = false;
    clearTimeout(blurTimer);
    showWhenReady ||= window.isVisible();
    window.hide();
    if (!isQuitting && rendererRecoveryAttempts++ < 1) {
      setTimeout(() => {
        if (!isQuitting && !window.isDestroyed()) window.webContents.reload();
      }, 100);
    }
  });
  void window.loadFile(path.join(root, "desktop.html")).catch((cause) =>
    log("renderer-load-error", { message: cause.message }),
  );
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) app.quit();
else {
  app.on("second-instance", showWindow);
  app.on("activate", showWindow);
  app
    .whenReady()
    .then(() => {
      if (process.platform === "darwin") app.dock.hide();
      const store = new AccountStore(app.getPath("userData"), safeStorage);
      const providers = createProviders();
      service = new NotificationService(store, providers);
      workService = new WorkService(store, providers, {
        notifications: () => service.snapshot().notifications,
        isOnline: () => service.online,
      });
      const {ContextService} = require("./context-service.cjs");
      const contextService = new ContextService(store,providers,workService,{isOnline:()=>service.online});
      workService.on("change", state => {
        if (window && !window.isDestroyed()) window.webContents.send("nudge:work-changed", state);
      });
      selectTrayIcon = createTrayIconSelector(nativeImage, path.join(__dirname, "../assets"));
      currentTrayIcon = selectTrayIcon(0);
      tray = new Tray(currentTrayIcon);
      tray.on("click", () =>
        window.isVisible() || showWhenReady ? hideWindow() : showWindow(),
      );
      tray.on("right-click", () => tray.popUpContextMenu(contextMenu()));
      createWindow();
      registerBridge();
      void startControlServer(
        path.join(app.getPath("userData"), "agent/control.sock"),
        createControlHandler({
          service,
          getWork: loadWork,
          getFullContext: (key,options) => contextService.get(key,options),
          openExternal,
          show: showWindow,
          hide: hideWindow,
          version: app.getVersion(),
        }),
      )
        .then(async (server) => {
          if (isQuitting) await server.close();
          else controlServer = server;
        })
        .catch((cause) =>
          log("cli-startup-failed", { message: cause.message }),
        );
      service.on("change", (state) => {
        updateTray(state);
        workService.publish();
        if (!window.isDestroyed())
          window.webContents.send("nudge:changed", {
            ...state,
            openAtLogin: app.getLoginItemSettings().openAtLogin,
          });
      });
      service.on("new-notifications", (items) => {
        if (
          store.settings().desktopNotifications &&
          Notification.isSupported()
        ) {
          const notification = new Notification({
            title: "nuuasify",
            body: `${items.length}개의 새 알림이 있어요.`,
            silent: true,
          });
          notification.on("click", showWindow);
          notification.show();
        }
      });
      for (const event of ["resume", "unlock-screen"])
        powerMonitor.on(event, () => void service.refresh());
      updateTray(service.snapshot());
      log("startup-complete", { version: app.getVersion() });
    })
    .catch((cause) => {
      log("startup-failed", { message: cause.message });
      const { dialog } = require("electron");
      dialog.showErrorBox("nuuasify를 시작하지 못했어요", cause.message);
      app.quit();
    });
}
app.on("before-quit", () => {
  isQuitting = true;
  clearTimeout(syncStartTimer);
  service?.stop();
  workService?.stop();
  void controlServer
    ?.close()
    .catch((cause) => log("cli-close-failed", { message: cause.message }));
  clearTimeout(blurTimer);
});
app.on("window-all-closed", () => {});
