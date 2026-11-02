import "./tauri-bridge.js";
import { createAppState, createAppStore } from "./store.js";
import { selectAppView } from "./presenter.js";
import { createAppView } from "./view.js";
import { createWorkController } from "../features/work/controller.js";
import { createNotificationController } from "../features/inbox/controller.js";
import { createPreferencesController } from "../features/settings/controller.js";
import { createAccountDialog } from "../features/accounts/dialog.js";
import { createSessionController } from "./session-controller.js";
import { bindAppEvents } from "./events.js";

const api = window.nuuasify;
const store = createAppStore(createAppState({ hasBridge: Boolean(api), online: navigator.onLine }));
const view = createAppView(document);
const stopRuntimeErrors = api?.onRuntimeError?.(view.notify);
const dependencies = { api, store, notify: view.notify };
const work = createWorkController(dependencies);
const notifications = createNotificationController(dependencies);
const preferences = createPreferencesController(dependencies);
const accounts = createAccountDialog({ ...dependencies, document });
const session = createSessionController({ ...dependencies, work, accounts, focusNotification: view.focusNotification });
const unsubscribe = store.subscribe(state => view.render(selectAppView(state, Date.now())));
const unbindEvents = bindAppEvents({ document, api, store, session, notifications, work, preferences, accounts, view });
const stopSession = session.start();
view.render(selectAppView(store.getState(), Date.now()));
void session.hydrate();
let readyTimer;
if (api) {
  api.setOnline(navigator.onLine);
  // A hidden WKWebView may suspend animation frames until its window is shown.
  // Announce the prepared DOM once even when no first frame is scheduled yet.
  const announceReady = () => {
    if (readyTimer === null) return;
    clearTimeout(readyTimer);
    readyTimer = null;
    api.ready();
  };
  readyTimer = setTimeout(announceReady, 100);
  requestAnimationFrame(() => requestAnimationFrame(announceReady));
}
window.addEventListener("unload", () => {
  clearTimeout(readyTimer);
  stopRuntimeErrors?.(); stopSession(); unbindEvents(); unsubscribe(); accounts.dispose(); view.dispose();
}, { once: true });
