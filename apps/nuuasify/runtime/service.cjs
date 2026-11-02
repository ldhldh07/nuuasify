"use strict";

const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const { AccountStore } = require("../electron/storage/account-store.cjs");
const { NotificationService } = require("../electron/services/notification-service.cjs");
const { WorkService } = require("../electron/services/work-service.cjs");
const { ContextService } = require("../electron/services/context-service.cjs");
const { createProviders } = require("../electron/services/providers.cjs");
const { createWindowRefresh } = require("../electron/services/window-refresh.cjs");
const { createControlHandler, startControlServer } = require("../electron/ipc/control-server.cjs");
const { ticketActivityResponse } = require("../electron/ipc/desktop-bridge.cjs");
const { createInboxArrivalTracker } = require("../electron/platform/inbox-arrivals.cjs");
const { resolveDataDirectory } = require("../electron/platform/data-directory.cjs");
const { defaultNotificationRules, validateNotificationRules, previewNotificationRules } = require("../electron/services/notification-rules.cjs");
const { createNativeEncryption } = require("./encryption.cjs");
const { attachProtocol } = require("./protocol.cjs");
const { version } = require("../package.json");

function httpsUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("열 수 없는 링크예요."); }
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("HTTPS 링크만 열 수 있어요.");
  return url.href;
}

function createRuntime({ directory, providers = createProviders(), encryption, emit = () => {}, nativeCall, store = new AccountStore(directory, encryption), now = Date.now,
  hostBinary = process.env.NUUASIFY_HOST_BINARY, testUserData = process.env.NUUASIFY_TEST_USER_DATA, installCli,
} = {}) {
  const service = new NotificationService(store, providers, { now });
  const workService = new WorkService(store, providers, { notifications: () => service.snapshot().notifications, isOnline: () => service.online, now });
  const context = new ContextService(store, providers, workService, { isOnline: () => service.online, now });
  let started = false, closed = false, readyTimer, controlServer, starting, closing;
  let onlineWhenReady = true, windowActive = false;
  const pendingNative = new Map();
  let nativeId = 0;
  const inboxArrivals = createInboxArrivalTracker({ isWindowActive: () => windowActive });
  const refreshWindow = createWindowRefresh({ notifications: service, work: workService, onError: () => emit("service-warning", { message: "창을 새로고침하지 못했어요." }) });
  function callNative(method, args) {
    if (nativeCall) return nativeCall(method, args);
    if (closed) return Promise.reject(new Error("앱이 종료 중이에요."));
    const id = ++nativeId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingNative.delete(id);
        reject(new Error("앱 응답을 기다리는 시간이 지났어요."));
      }, 15000);
      timer.unref?.();
      pendingNative.set(id, { resolve, reject, timer });
      emit("native-request", { id, method, args });
    });
  }
  const controlHandler = createControlHandler({
    service, getWork: loadWork, getFullContext: (key, options) => context.get(key, options), version,
    openExternal: value => callNative("open-external", [httpsUrl(value)]),
    show: () => emit("show", null), hide: () => emit("hide", null),
  });
  const onChange = state => { emit("changed", state); workService.publish(); };
  const onWorkChange = state => emit("work-changed", state);
  const onNewNotifications = items => {
    if (items.length) inboxArrivals.receive();
    if (store.settings().desktopNotifications) emit("new-notifications", items.map(({ id, accountId }) => ({ id, accountId })));
  };
  service.on("change", onChange);
  service.on("new-notifications", onNewNotifications);
  workService.on("change", onWorkChange);

  async function loadWork(manual = false) {
    workService.start();
    await service.refreshOnOpen();
    return workService.refresh({ minAgeMs: manual === true ? 10000 : 120000 });
  }
  const methods = {
    state: () => service.snapshot(),
    "account-add": input => service.addAccount(input),
    "account-remove": id => service.removeAccount(String(id)),
    "account-retry": id => service.retryAccount(id),
    refresh: () => service.refresh(),
    "older-notifications": id => service.loadOlder(id),
    work: loadWork,
    "ticket-context": async ticket => {
      if (!ticket || typeof ticket !== "object" || Array.isArray(ticket)) throw new Error("잘못된 티켓 요청이에요.");
      return ticketActivityResponse(await controlHandler({ command: "context", params: { key: ticket.key, site: ticket.site, accountId: ticket.accountId, refresh: ticket.refresh, full: true } }));
    },
    settings: patch => service.updateSettings(patch || {}),
    "comment-rules-preview": input => {
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("미리보기 입력을 확인해 주세요.");
      const rules = validateNotificationRules(input.rules ?? defaultNotificationRules());
      return { rules, result: previewNotificationRules(rules, input.text ?? "") };
    },
    "install-cli": async appPath => {
      const expectedApp = typeof hostBinary === "string" ? path.resolve(path.dirname(hostBinary), "../..") : null;
      if (typeof appPath !== "string" || !path.isAbsolute(appPath) || !expectedApp || path.extname(expectedApp) !== ".app"
        || path.resolve(appPath) !== expectedApp || path.resolve(hostBinary) !== path.join(expectedApp, "Contents/MacOS/nuuasify"))
        throw new Error("설치한 nuuasify 앱에서 CLI를 설치할 수 있어요.");
      const installer = installCli || (await import(pathToFileURL(path.join(__dirname, "../scripts/install-cli.mjs")).href)).installCli;
      return installer({ appPath: expectedApp,
        ...(testUserData ? { binDirectory: path.join(directory, "test-bin"), profilePath: false } : {}),
      });
    },
    read: input => {
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("읽음 요청을 확인해 주세요.");
      return service.markRead(input.accountId, input.ids, input.read);
    },
    online: online => {
      onlineWhenReady = online === true;
      if (started) return service.setOnline(onlineWhenReady);
      service.online = onlineWhenReady;
      service.publish();
      return null;
    },
    ready: () => {
      if (!started && !readyTimer) {
        readyTimer = setTimeout(() => {
          readyTimer = null;
          if (closed) return;
          started = true;
          service.online = onlineWhenReady;
          service.start();
        }, 100);
        readyTimer.unref?.();
      }
      return null;
    },
    show: () => {
      const navigation = inboxArrivals.navigation();
      if (started) void refreshWindow();
      return { navigation };
    },
    "inbox-selected": selected => { inboxArrivals.selectInbox(selected === true); return null; },
    "window-active": active => { windowActive = active === true; inboxArrivals.observe(); return null; },
    "native-result": result => {
      if (!result || typeof result !== "object" || Array.isArray(result) || !Number.isSafeInteger(result.id) || typeof result.ok !== "boolean") throw new Error("잘못된 앱 응답이에요.");
      const pending = pendingNative.get(result.id);
      if (!pending) throw new Error("대기 중인 앱 요청을 찾지 못했어요.");
      pendingNative.delete(result.id);
      clearTimeout(pending.timer);
      if (result.ok) pending.resolve(result.value ?? null);
      else pending.reject(new Error("링크를 열지 못했어요."));
      return null;
    },
  };
  return {
    service, workService, store,
    dispatch(method, args = []) {
      if (closed) throw new Error("앱이 종료 중이에요.");
      if (!Object.hasOwn(methods, method) || !Array.isArray(args) || args.length > 1) throw new Error("지원하지 않는 서비스 요청이에요.");
      return methods[method](...args);
    },
    async start() {
      if (closed) throw new Error("앱이 종료 중이에요.");
      if (controlServer) return;
      starting ||= startControlServer(path.join(directory, "agent/control.sock"), controlHandler);
      controlServer = await starting;
      if (closed) return;
      emit("service-ready", {});
    },
    close() {
      if (closing) return closing;
      closed = true;
      clearTimeout(readyTimer);
      service.stop();
      workService.stop();
      service.off("change", onChange);
      service.off("new-notifications", onNewNotifications);
      workService.off("change", onWorkChange);
      for (const pending of pendingNative.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("앱이 종료 중이에요."));
      }
      pendingNative.clear();
      closing = (async () => {
        if (starting) await starting.catch(() => {});
        if (controlServer) { await controlServer.close(); controlServer = null; }
      })();
      return closing;
    },
  };
}

async function main() {
  const directory = resolveDataDirectory(path.join(os.homedir(), "Library/Application Support"), { override: process.env.NUUASIFY_TEST_USER_DATA });
  let fixture = {};
  if (process.env.NUUASIFY_TEST_FIXTURE) {
    if (!process.env.NUUASIFY_TEST_USER_DATA || !path.isAbsolute(process.env.NUUASIFY_TEST_FIXTURE)) throw new Error("테스트 환경을 확인해 주세요.");
    fixture = await require(process.env.NUUASIFY_TEST_FIXTURE)({ directory });
  }
  const encryption = fixture.encryption || createNativeEncryption(process.env.NUUASIFY_HOST_BINARY);
  let transport;
  const runtime = createRuntime({ ...fixture, directory, encryption, emit: (event, value) => transport?.send({ event, value }) });
  const stop = async () => {
    await runtime.close();
    process.exit(0);
  };
  transport = attachProtocol({ input: process.stdin, output: process.stdout, dispatch: (method, args) => runtime.dispatch(method, args), onClose: stop });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  await runtime.start();
}

if (require.main === module) main().catch(() => {
  // Startup errors must never include account documents, credentials or subprocess output.
  process.stderr.write("nuuasify 서비스 시작에 실패했어요.\n");
  process.exit(1);
});

module.exports = { createRuntime, httpsUrl };
