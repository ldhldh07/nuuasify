"use strict";
const { defaultNotificationRules, validateNotificationRules, previewNotificationRules } = require("../services/notification-rules.cjs");

function ticketActivityResponse(context) {
  return {
    timeline: context.timeline, fetchedAt: context.fetchedAt, stale: context.stale,
    error: context.error, nextRetryAt: context.nextRetryAt,
    partial: Boolean(context.stale || context.timeline.truncated || context.timeline.undated || context.changes?.unavailable || context.changes?.truncated || context.online === false
      || context.sources.some(source => !source.lastSyncAt || source.error || source.truncated || source.detailLimited || source.linksUnavailable)),
    changes: context.changes && { unavailable: context.changes.unavailable, truncated: context.changes.truncated },
  };
}

function registerDesktopBridge({ ipcMain, getWebContents, service, loadWork, controlHandler, desktop }) {
  const channels = [], listeners = [];
  function authorize(event) {
    const webContents = getWebContents();
    if (event.sender !== webContents || event.senderFrame !== webContents.mainFrame) throw new Error("허용하지 않은 요청이에요.");
  }
  function handle(channel, action) {
    channels.push(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      authorize(event);
      try { return { ok: true, value: await action(...args) }; }
      catch (cause) { return { ok: false, error: cause.message }; }
    });
  }
  function listen(channel, action) {
    const listener = (event, ...args) => { authorize(event); action(...args); };
    ipcMain.on(channel, listener);
    listeners.push([channel, listener]);
  }
  handle("nuuasify:state", () => ({ ...service.snapshot(), openAtLogin: desktop.getLoginState() }));
  handle("nuuasify:account-add", input => service.addAccount(input));
  handle("nuuasify:account-remove", id => service.removeAccount(String(id)));
  handle("nuuasify:account-retry", id => service.retryAccount(id));
  handle("nuuasify:refresh", () => service.refresh());
  handle("nuuasify:older-notifications", id => service.loadOlder(id));
  handle("nuuasify:work", loadWork);
  handle("nuuasify:test-notification", () => {
    desktop.notify("테스트 알림이에요. 새 업무 알림도 여기에 표시됩니다.");
    return { requested: true };
  });
  handle("nuuasify:notification-enable", desktop.ensureNotificationPermission);
  handle("nuuasify:notification-settings", desktop.openNotificationSettings);
  handle("nuuasify:ticket-context", async ticket => {
    if (!ticket || typeof ticket !== "object" || Array.isArray(ticket)) throw new Error("잘못된 티켓 요청이에요.");
    const context = await controlHandler({ command: "context", params: { key: ticket.key, site: ticket.site, accountId: ticket.accountId, refresh: ticket.refresh, full: true } });
    return ticketActivityResponse(context);
  });
  handle("nuuasify:settings", patch => service.updateSettings(patch || {}));
  handle("nuuasify:comment-rules-preview", input => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("미리보기 입력을 확인해 주세요.");
    const rules = validateNotificationRules(input.rules ?? defaultNotificationRules());
    return { rules, result: previewNotificationRules(rules, input.text ?? "") };
  });
  handle("nuuasify:read", ({ accountId, ids, read }) => service.markRead(accountId, ids, read));
  handle("nuuasify:login", enabled => { desktop.setLaunchAtLogin(enabled === true); return desktop.getLoginState(); });
  handle("nuuasify:open", desktop.openExternal);
  handle("nuuasify:get-runtime", desktop.getRuntime);
  handle("nuuasify:install-cli", desktop.installCli);
  listen("nuuasify:hide", desktop.hide);
  listen("nuuasify:online", online => desktop.setOnline(online === true));
  listen("nuuasify:ready", desktop.ready);
  listen("nuuasify:dialog", open => desktop.setDialogOpen(open === true));
  listen("nuuasify:inbox-selected", selected => desktop.setInboxSelected(selected === true));
  return () => {
    for (const channel of channels) ipcMain.removeHandler(channel);
    for (const [channel, listener] of listeners) ipcMain.removeListener(channel, listener);
  };
}
module.exports = { registerDesktopBridge, ticketActivityResponse };
