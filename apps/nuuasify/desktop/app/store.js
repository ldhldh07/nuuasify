export function createAppState({ hasBridge = false, online = true } = {}) {
  return {
    live: { accounts: [], notifications: [], settings: { unreadOnly: true, markAsReadOnOpen: true }, online },
    demo: null, hydrated: !hasBridge, accountGeneration: 0,
    markAllBusy: false, pendingReads: new Map(), view: "inbox", query: "", searchOpen: false, products: [],
    groupExpansion: new Map(), expandedBundles: new Set(), focusedKey: null,
    work: { accounts: [], loaded: false, online: true },
    workRequested: false, workBusy: false, workError: "", workLoadedAt: 0, workMode: "mine",
    unreadOnly: true, expandedWork: new Set(), expandedReferences: new Set(), expandedChildren: new Set(), timelines: new Map(),
    commentRuleEditor: { isOpen: false, rules: null, fieldEdits: {}, openSections: [], sampleText: null, revision: 0, preview: null, previewed: false, error: "", message: "", busy: false },
    cliInstallation: { busy: false, path: "", error: "" },
  };
}

export { currentSnapshot, inboxModePatch, toggleMembership } from "../shared/state.js";

const accountIdentity = accounts => accounts.map(account => account.id).toSorted().join(",");

/** The single stateful boundary: callers provide immutable state transitions. */
class AppStore {
  #state;
  #listeners = new Set();
  constructor(initialState) { this.#state = initialState; }
  getState = () => this.#state;
  update = patch => {
    const changes = typeof patch === "function" ? patch(this.#state) : patch;
    if (!changes) return;
    this.#state = { ...this.#state, ...changes };
    this.#listeners.forEach(listener => listener(this.#state));
  };
  subscribe = listener => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  applyServerSnapshot = snapshot => this.update(state => serverSnapshotPatch(state, snapshot));
}

function serverSnapshotPatch(state, snapshot) {
  const accountsChanged = snapshot.accounts && accountIdentity(snapshot.accounts) !== accountIdentity(state.live.accounts);
  return { live: { ...state.live, ...snapshot }, hydrated: true,
    ...(accountsChanged ? {
      accountGeneration: state.accountGeneration + 1, timelines: new Map(), pendingReads: new Map(),
      work: { accounts: [], loaded: false, online: snapshot.online ?? state.live.online },
      workRequested: false, workBusy: false, workError: "", workLoadedAt: 0,
    } : {}),
  };
}
export const createAppStore = initialState => new AppStore(initialState);
