import { demoSnapshot } from "./demo.js";
import { inboxModePatch } from "./store.js";

export function createSessionController({ api, store, work, accounts, notify }) {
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
        api.onShow(() => store.update(state => inboxModePatch(state, true, { reset: true }))),
        api.onChange(store.applyServerSnapshot),
        api.onWorkChange(work.receiveSnapshot),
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
