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
if (api) {
  api.setOnline(navigator.onLine);
  requestAnimationFrame(() => requestAnimationFrame(() => api.ready()));
}
window.addEventListener("unload", () => {
  stopSession(); unbindEvents(); unsubscribe(); accounts.dispose(); view.dispose();
}, { once: true });
