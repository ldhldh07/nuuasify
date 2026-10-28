"use strict";

const path = require("node:path");
const { pathToFileURL } = require("node:url");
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
const { registerDesktopBridge } = require("./ipc/desktop-bridge.cjs");
const { getMenuBarPopoverPosition } = require("./platform/window-position.cjs");
const { AccountStore } = require("./storage/account-store.cjs");
const { WorkService } = require("./services/work-service.cjs");
const { createTrayIconSelector } = require("./platform/tray-icon.cjs");
const { createProviders } = require("./services/providers.cjs");
const { NotificationService } = require("./services/notification-service.cjs");
const {
  createControlHandler,
  startControlServer,
} = require("./ipc/control-server.cjs");

let disposeBridge;
const identity = require("../identity.json");
const {resolveDataDirectory} = require("./platform/data-directory.cjs");
// Existing ciphertext keeps its original macOS encryption identity.
app.setName(identity.encryptionAppName);
app.setPath(
  "userData",
  resolveDataDirectory(app.getPath("appData"),{override:process.env.NUUASIFY_TEST_USER_DATA}),
);
const WINDOW_SIZE = { width: 500, height: 400 };
const diagnosticPath =
  process.env.NUUASIFY_DIAGNOSTIC_LOG ||
  path.join(os.tmpdir(), "nuuasify-runtime.log");
let window;
let tray;
let selectTrayIcon;
let currentTrayIcon;
let service;
let refreshWindow;
let workService;
let isQuitting = false;
let blurTimer;
let positionTimer;
let focusGraceUntil = 0;
let settingsDialogOpen = false;
let controlServer;
let rendererReady = false;
let firstPaintReady = false;
let showWhenReady = false;
let syncStarted = false;
const notificationNavigation = { pending: null };
const { createInboxArrivalTracker } = require("./platform/inbox-arrivals.cjs");
const inboxArrivals = createInboxArrivalTracker({ isWindowActive: () => Boolean(window && !window.isDestroyed() && window.isVisible() && window.isFocused()) });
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

function popoverPosition() {
  return getMenuBarPopoverPosition(tray.getBounds(),WINDOW_SIZE,screen.getAllDisplays(),screen.getDisplayNearestPoint(screen.getCursorScreenPoint()));
}
function positionWindow() {
  const position = popoverPosition();
  const [x,y]=window.getPosition();
  if (x!==position.x || y!==position.y) window.setPosition(position.x, position.y, false);
  return position;
}
function settleWindowPosition(attempt=0) {
  clearTimeout(positionTimer);
  if (!window || window.isDestroyed() || !window.isVisible()) return;
  const position=positionWindow();
  if (!position.anchoredToTray && attempt < 10) positionTimer=setTimeout(()=>settleWindowPosition(attempt+1),100);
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
  const navigation = notificationNavigation.pending || inboxArrivals.navigation();
  if (navigation) window.webContents.send("nuuasify:changed", service.snapshot());
  window.webContents.send("nuuasify:shown", navigation);
  notificationNavigation.pending = null;
  window.show();
  // Cocoa panels may receive their screen/workspace only when first shown.
  settleWindowPosition();
  window.focus();
  if (syncStarted) void refreshWindow();
}

function hideWindow() {
  clearTimeout(positionTimer);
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
      if (window?.isVisible()) void refreshWindow();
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
  tray.setToolTip(`nuuasify, ${status}`);
  tray.setTitle(errors ? "!" : "");
}

function loginAtStartup(enabled) {
  if (!process.env.NUUASIFY_TEST_USER_DATA)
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

async function loadWork(manual = false) {
  workService.start();
  // Cold starts need the initial feed's ticket keys before enriching cards.
  await service.refreshOnOpen();
  return workService.refresh({ minAgeMs: manual === true ? 10000 : 120000 });
}
const { createDesktopNotifier } = require("./platform/desktop-notification.cjs");
const showDesktopNotification = createDesktopNotifier({
  Notification, log,
  reveal(targets) {
    notificationNavigation.pending = { targets };
    showWindow();
  },
});
async function installCli() {
  if (!app.isPackaged) throw new Error("설치한 nuuasify 앱에서 CLI를 설치할 수 있어요.");
  const installer = await import(pathToFileURL(path.join(process.resourcesPath, "scripts/install-cli.mjs")).href);
  return installer.installCli({ appPath: path.resolve(path.dirname(app.getPath("exe")), "../.."),
    ...(process.env.NUUASIFY_TEST_USER_DATA ? { binDirectory: path.join(app.getPath("userData"), "test-bin"), profilePath: false } : {}),
  });
}

function createWindow() {
  const root =
    app.isPackaged &&
    fs.existsSync(path.join(process.resourcesPath, "ui", "desktop.html"))
      ? path.join(process.resourcesPath, "ui")
      : path.join(__dirname, "..");
  const {x,y}=popoverPosition();
  window = new BrowserWindow({
    ...WINDOW_SIZE,
    x,y,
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
  showWhenReady = Boolean(process.env.NUUASIFY_TEST_USER_DATA) ||
    (!app.getLoginItemSettings().wasOpenedAtLogin && !process.argv.includes("--background"));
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
  window.on("focus", inboxArrivals.observe);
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
  app.on("second-instance", (_event, argv = []) => { if (!argv.includes("--background")) showWindow(); });
  app.on("activate", showWindow);
  app
    .whenReady()
    .then(() => {
      if (process.platform === "darwin") app.dock.hide();
      const store = new AccountStore(app.getPath("userData"), safeStorage);
      const providers = createProviders(undefined, { onDiagnostic: log });
      service = new NotificationService(store, providers);
      workService = new WorkService(store, providers, {
        notifications: () => service.snapshot().notifications,
        isOnline: () => service.online,
      });
      refreshWindow = require("./services/window-refresh.cjs").createWindowRefresh({
        notifications: service, work: workService,
        onError: cause => log("window-refresh-failed", { message: cause.message }),
      });
      const {ContextService} = require("./services/context-service.cjs");
      const contextService = new ContextService(store,providers,workService,{isOnline:()=>service.online});
      workService.on("change", state => {
        if (window && !window.isDestroyed()) window.webContents.send("nuuasify:work-changed", state);
      });
      selectTrayIcon = createTrayIconSelector(nativeImage, path.join(__dirname, "../assets"));
      currentTrayIcon = selectTrayIcon(0);
      tray = new Tray(currentTrayIcon);
      tray.on("click", () =>
        window.isVisible() || showWhenReady ? hideWindow() : showWindow(),
      );
      tray.on("right-click", () => tray.popUpContextMenu(contextMenu()));
      const controlHandler = createControlHandler({
        service, getWork:loadWork, getFullContext:(key,options)=>contextService.get(key,options),
        openExternal, show:showWindow, hide:hideWindow, version:app.getVersion(),
      });
      createWindow();
      const notificationPermissions = require("./platform/notification-permission.cjs");
      disposeBridge = registerDesktopBridge({ ipcMain, getWebContents: () => window.webContents, service, loadWork, controlHandler,
        desktop: {
          getLoginState: () => app.getLoginItemSettings().openAtLogin,
          setLaunchAtLogin: loginAtStartup, notify: showDesktopNotification,
          ensureNotificationPermission: () => notificationPermissions.ensureNotificationPermission({ getPermission: notificationPermissions.nativePermission, openSettings: url => shell.openExternal(url) }),
          openNotificationSettings: () => shell.openExternal(notificationPermissions.SETTINGS_URL),
          openExternal, getRuntime: () => ({ appVersion: app.getVersion() }), installCli, hide: hideWindow,
          setOnline(online) { onlineWhenReady = online; if (syncStarted) void service.setOnline(online); },
          ready() { rendererReady = true; rendererRecoveryAttempts = 0; log("renderer-ready"); finishWindowPreparation(); },
          setDialogOpen(open) { settingsDialogOpen = open; },
          setInboxSelected: inboxArrivals.selectInbox,
        },
      });
      void startControlServer(
        path.join(app.getPath("userData"), "agent/control.sock"),
        controlHandler,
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
          window.webContents.send("nuuasify:changed", {
            ...state,
            openAtLogin: app.getLoginItemSettings().openAtLogin,
          });
      });
      service.on("new-notifications", (items) => {
        if (items.length) inboxArrivals.receive();
        if (
          store.settings().desktopNotifications &&
          Notification.isSupported()
        ) {
          showDesktopNotification(`${items.length}개의 새 알림이 있어요.`, items);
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
  disposeBridge?.();
  clearTimeout(syncStartTimer);
  service?.stop();
  workService?.stop();
  void controlServer
    ?.close()
    .catch((cause) => log("cli-close-failed", { message: cause.message }));
  clearTimeout(blurTimer);
  clearTimeout(positionTimer);
});
app.on("window-all-closed", () => {});
