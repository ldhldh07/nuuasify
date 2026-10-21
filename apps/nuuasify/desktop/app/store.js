export function createAppState({ hasBridge = false, online = true } = {}) {
  return {
    live: { accounts: [], notifications: [], settings: { unreadOnly: true, markAsReadOnOpen: true }, online },
    demo: null, hydrated: !hasBridge, accountGeneration: 0,
    view: "inbox", query: "", searchOpen: false, products: [],
    groupExpansion: new Map(), expandedBundles: new Set(), focusedKey: null,
    work: { accounts: [], loaded: false, online: true },
    workRequested: false, workBusy: false, workError: "", workLoadedAt: 0, workMode: "mine",
    unreadOnly: true, expandedWork: new Set(), expandedReferences: new Set(), timelines: new Map(),
    cliInstallation: { busy: false, path: "", error: "" },
  };
}

export { currentSnapshot, inboxModePatch, toggleMembership } from "../shared/state.js";

const accountIdentity = accounts => accounts.map(account => account.id).sort().join(",");

export function createAppStore(initialState) {
  let state = initialState;
  const listeners = new Set();
  function update(patch) {
    const changes = typeof patch === "function" ? patch(state) : patch;
    if (!changes) return;
    state = { ...state, ...changes };
    for (const listener of listeners) listener(state);
  }
  return {
    getState: () => state,
    update,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    applyServerSnapshot(snapshot) {
      const accountsChanged = snapshot.accounts && accountIdentity(snapshot.accounts) !== accountIdentity(state.live.accounts);
      update({ live: { ...state.live, ...snapshot }, hydrated: true,
        ...(accountsChanged ? {
          accountGeneration: state.accountGeneration + 1, timelines: new Map(),
          work: { accounts: [], loaded: false, online: snapshot.online ?? state.live.online },
          workRequested: false, workBusy: false, workError: "", workLoadedAt: 0,
        } : {}),
      });
    },
  };
}
