// Keep the renderer's desktop contract independent of its host runtime.
export async function createTauriBridge(tauri) {
  const listeners = new Map();
  const stops = [];
  try {
    for (const event of ["changed", "work-changed", "shown", "runtime-error"]) {
      stops.push(await tauri.event.listen(`nuuasify:${event}`, ({ payload }) => {
        for (const callback of listeners.get(event) ?? []) callback(payload);
      }));
    }
  } catch (error) {
    stops.forEach(stop => stop());
    throw error;
  }
  const invoke = async (method, ...args) => {
    try { return await tauri.core.invoke("desktop_request", { method, args }); }
    catch (cause) {
      throw cause instanceof Error ? cause : new Error(
        typeof cause === "string" && cause ? cause : "요청을 처리하지 못했어요.",
      );
    }
  };
  const send = (method, ...args) => { void invoke(method, ...args).catch(() => {}); };
  const on = (event, callback) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(callback);
    return () => listeners.get(event)?.delete(callback);
  };
  return {
    getState: () => invoke("state"),
    addAccount: input => invoke("account-add", input),
    removeAccount: id => invoke("account-remove", id),
    retryAccount: id => invoke("account-retry", id),
    refresh: () => invoke("refresh"),
    loadOlder: id => invoke("older-notifications", id),
    getWork: (manual = false) => invoke("work", manual),
    getTicketContext: input => invoke("ticket-context", input),
    testNotification: () => invoke("test-notification"),
    ensureNotificationPermission: () => invoke("notification-enable"),
    openNotificationSettings: () => invoke("notification-settings"),
    updateSettings: patch => invoke("settings", patch),
    previewCommentRules: input => invoke("comment-rules-preview", input),
    markRead: (accountId, ids, read) => invoke("read", { accountId, ids, read }),
    openExternal: (url, { background = false } = {}) => invoke("open", url, { background }),
    setLaunchAtLogin: enabled => invoke("login", enabled),
    installCli: () => invoke("install-cli"),
    getRuntime: () => invoke("get-runtime"),
    hide: () => send("hide"), ready: () => send("ready"),
    setOnline: online => send("online", online),
    setDialogOpen: open => send("dialog", open),
    setInboxSelected: selected => send("inbox-selected", selected),
    onShow: callback => on("shown", callback),
    onChange: callback => on("changed", callback),
    onWorkChange: callback => on("work-changed", callback),
    onRuntimeError: callback => on("runtime-error", callback),
    dispose: () => { stops.forEach(stop => stop()); listeners.clear(); },
  };
}

if (globalThis.window?.__TAURI__) {
  window.nuuasify = await createTauriBridge(window.__TAURI__);
  window.addEventListener("unload", () => window.nuuasify.dispose(), { once: true });
}
