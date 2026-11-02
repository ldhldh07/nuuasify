import { notificationTargetPatch } from "../features/inbox/notification-target.js";
import { demoSnapshot } from "./demo.js";
import { inboxModePatch } from "./store.js";

export function createSessionController({ api, store, work, accounts, notify, focusNotification = () => {} }) {
  return {
    navigate(view) {
      store.update({ view, focusedKey: null });
      if (view === "work") void work.load();
    },
    enterDemo() {
      store.update(state => ({ ...inboxModePatch(state, true, { reset: true }), demo: demoSnapshot(state.live.settings), view: "inbox" }));
    },
    exitDemo() {
      store.update(state => ({ ...inboxModePatch(state, true, { reset: true }), demo: null, query: "", products: [] }));
    },
    setQuery(query) { store.update({ query, focusedKey: null }); },
    toggleSearch() { store.update(state => ({ searchOpen: !state.searchOpen })); },
    selectProduct(product, isSelected) {
      store.update(state => ({ products: isSelected ? [...state.products, product] : state.products.filter(value => value !== product) }));
    },
    clearProducts() { store.update({ products: [] }); },
    async retryAccount(id) {
      const state = store.getState();
      if (state.demo || state.live.accounts.find(account => account.id === id)?.syncing) return;
      const generation = state.accountGeneration;
      try {
        const snapshot = await api.retryAccount(id);
        if (store.getState().accountGeneration === generation) store.applyServerSnapshot(snapshot);
      } catch (cause) { notify(cause.message); }
    },
    async refresh() {
      const state = store.getState();
      if (state.demo) return notify("데모에서는 자동으로 샘플을 갱신하지 않아요.");
      if (state.view === "work") return work.load(true);
      if (!state.live.accounts.length) return accounts.open();
      const generation = state.accountGeneration;
      try {
        const notificationFeed = await api.refresh();
        if (store.getState().accountGeneration === generation) store.applyServerSnapshot(notificationFeed);
      } catch (cause) { notify(cause.message); }
    },
    start() {
      if (!api) return () => {};
      const unsubscribe = [
        api.onShow(navigation => {
          if (!navigation) {
            const state = store.getState();
            api.setInboxSelected(state.view === "inbox" && !state.demo);
            return;
          }
          if (navigation.unreadInbox) {
            store.update(state => ({ ...inboxModePatch(state, true, { reset: true }),
              view: "inbox", demo: null, query: "", products: [], searchOpen: false }));
            return;
          }
          store.update(state => notificationTargetPatch(state, navigation.targets));
          const state = store.getState();
          const item = state.live.notifications.find(item => `${item.accountId}:${item.id}` === state.focusedKey);
          if (item) focusNotification(item);
        }),
        api.onChange(store.applyServerSnapshot),
        api.onWorkChange(work.receiveSnapshot),
        store.subscribe(state => api.setInboxSelected(state.view === "inbox" && !state.demo)),
      ];
      return () => { for (const dispose of unsubscribe) dispose(); };
    },
    async hydrate() {
      if (!api) return;
      try { store.applyServerSnapshot(await api.getState()); }
      catch (cause) { store.update({ hydrated: true }); notify(cause.message); }
    },
  };
}
