"use strict";

const { contextBridge, ipcRenderer } = require("electron");
async function invoke(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
contextBridge.exposeInMainWorld("nudge", {
  getState: () => invoke("nudge:state"),
  addAccount: (input) => invoke("nudge:account-add", input),
  removeAccount: (id) => invoke("nudge:account-remove", id),
  refresh: () => invoke("nudge:refresh"),
  getWork: (manual = false) => invoke("nudge:work", manual),
  onWorkChange: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("nudge:work-changed", listener);
    return () => ipcRenderer.removeListener("nudge:work-changed", listener);
  },
  updateSettings: (patch) => invoke("nudge:settings", patch),
  markRead: (accountId, ids, read) =>
    invoke("nudge:read", { accountId, ids, read }),
  openExternal: (url) => invoke("nudge:open", url),
  setLaunchAtLogin: (enabled) => invoke("nudge:login", enabled),
  getRuntime: () => invoke("nudge:get-runtime"),
  hide: () => ipcRenderer.send("nudge:hide"),
  ready: () => ipcRenderer.send("nudge:ready"),
  setOnline: (online) => ipcRenderer.send("nudge:online", online),
  setDialogOpen: (open) => ipcRenderer.send("nudge:dialog", open),
  onShow: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("nudge:shown", listener);
    return () => ipcRenderer.removeListener("nudge:shown", listener);
  },
  onChange: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("nudge:changed", listener);
    return () => ipcRenderer.removeListener("nudge:changed", listener);
  },
});
