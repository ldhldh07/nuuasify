"use strict";

const { contextBridge, ipcRenderer } = require("electron");
async function invoke(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
contextBridge.exposeInMainWorld("nuuasify", {
  getState: () => invoke("nuuasify:state"),
  addAccount: (input) => invoke("nuuasify:account-add", input),
  removeAccount: (id) => invoke("nuuasify:account-remove", id),
  retryAccount: id => invoke("nuuasify:account-retry", id),
  refresh: () => invoke("nuuasify:refresh"),
  loadOlder: accountId => invoke("nuuasify:older-notifications", accountId),
  getWork: (manual = false) => invoke("nuuasify:work", manual),
  getTicketContext: input => invoke("nuuasify:ticket-context", input),
  testNotification: () => invoke("nuuasify:test-notification"),
  ensureNotificationPermission: () => invoke("nuuasify:notification-enable"),
  openNotificationSettings: () => invoke("nuuasify:notification-settings"),
  onWorkChange: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("nuuasify:work-changed", listener);
    return () => ipcRenderer.removeListener("nuuasify:work-changed", listener);
  },
  updateSettings: (patch) => invoke("nuuasify:settings", patch),
  previewCommentRules: input => invoke("nuuasify:comment-rules-preview", input),
  markRead: (accountId, ids, read) =>
    invoke("nuuasify:read", { accountId, ids, read }),
  openExternal: (url) => invoke("nuuasify:open", url),
  setLaunchAtLogin: (enabled) => invoke("nuuasify:login", enabled),
  installCli: () => invoke("nuuasify:install-cli"),
  getRuntime: () => invoke("nuuasify:get-runtime"),
  hide: () => ipcRenderer.send("nuuasify:hide"),
  ready: () => ipcRenderer.send("nuuasify:ready"),
  setOnline: (online) => ipcRenderer.send("nuuasify:online", online),
  setDialogOpen: (open) => ipcRenderer.send("nuuasify:dialog", open),
  setInboxSelected: (selected) => ipcRenderer.send("nuuasify:inbox-selected", selected),
  onShow: (callback) => {
    const listener = (_event, navigation) => callback(navigation);
    ipcRenderer.on("nuuasify:shown", listener);
    return () => ipcRenderer.removeListener("nuuasify:shown", listener);
  },
  onChange: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("nuuasify:changed", listener);
    return () => ipcRenderer.removeListener("nuuasify:changed", listener);
  },
});
