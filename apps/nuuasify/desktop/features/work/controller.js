import { createRequestGate } from "../../shared/request-gate.js";
import { buildWorkboard } from "../../../domain/workboard.js";
import { currentSnapshot, toggleMembership } from "../../shared/state.js";

const TIMELINE_FRESH_MS = 120000;
const MAX_TIMELINES = 25;
const FAILED_PREFETCH_RETRY_MS = 10000;

function withTimeline(timelines, key, entry) {
  const entries = [...timelines].filter(([cachedKey]) => cachedKey !== key);
  const expiredKeys = new Set(entries.filter(([, cached]) => !cached.loading)
    .slice(0, Math.max(0, entries.length + 1 - MAX_TIMELINES)).map(([cachedKey]) => cachedKey));
  return new Map([...entries.filter(([cachedKey]) => !expiredKeys.has(cachedKey)), [key, entry]]);
}

export function createWorkController({ api, store, notify, now = Date.now }) {
  const requests = createRequestGate();
  async function loadTimeline(key, refresh = false) {
    const state = store.getState();
    if (state.demo || !api?.getTicketContext) return;
    const card = buildWorkboard(state.work, currentSnapshot(state).notifications, { mode: "tickets" }).cards.find(card => card.id === key);
    if (!card?.key || !card.url) return;
    const previous = state.timelines.get(key);
    if (previous?.loading || (!refresh && previous?.value && now() - previous.loadedAt < TIMELINE_FRESH_MS)) return;
    if (!refresh && previous?.error && now() - previous.requestedAt < FAILED_PREFETCH_RETRY_MS) return;
    const generation = state.accountGeneration;
    const entry = { ...previous, loading: true, error: "", requestedAt: now() };
    store.update({ timelines: withTimeline(state.timelines, key, entry) });
    const isCurrent = () => store.getState().accountGeneration === generation && store.getState().timelines.get(key) === entry;
    try {
      const value = await api.getTicketContext({ key: card.key, site: new URL(card.url).hostname,
        accountId: card.issue?.accountId || card.notifications[0]?.accountId, refresh });
      if (isCurrent()) store.update(state => ({ timelines: withTimeline(state.timelines, key, { ...entry, value, loadedAt: now(), loading: false }) }));
    } catch (cause) {
      if (isCurrent()) store.update(state => ({ timelines: withTimeline(state.timelines, key, { ...entry, error: cause.message, loading: false }) }));
    }
  }
  function load(manual = false) {
    const state = store.getState();
    if (state.demo || !api || !state.live.accounts.length) return;
    if (!manual && !requests.isPending(state.accountGeneration) && state.workLoadedAt && now() - state.workLoadedAt < TIMELINE_FRESH_MS) return;
    const isCurrent = () => store.getState().accountGeneration === state.accountGeneration;
    return requests.run(state.accountGeneration, async () => {
      if (!isCurrent()) return;
      store.update({ workRequested: true, workBusy: true, workError: "" });
      try {
        const work = await api.getWork(manual);
        if (isCurrent()) store.update({ work, workLoadedAt: now() });
      } catch (cause) {
        if (isCurrent()) store.update({ workError: cause.message });
      } finally {
        if (isCurrent()) {
          store.update({ workBusy: false });
          if (manual) store.getState().expandedWork.forEach(key => { void loadTimeline(key, true); });
        }
      }
    });
  }
  return {
    load, loadTimeline,
    async open(url, { background = false } = {}) {
      if (store.getState().demo) return notify("샘플 업무예요. 연결한 계정에서는 원본을 열 수 있어요.");
      try { await api.openExternal(url, { background }); } catch (cause) { notify(cause.message); }
    },
    receiveSnapshot(work) {
      if (store.getState().workRequested) store.update({ work, ...(!work.accounts.some(account => account.loading) ? { workLoadedAt: now() } : {}) });
    },
    selectMode(workMode) { store.update({ workMode }); },
    toggleChildren(key) { store.update(state => ({ expandedChildren: toggleMembership(state.expandedChildren, key) })); },
    toggleReferences(key) { store.update(state => ({ expandedReferences: toggleMembership(state.expandedReferences, key) })); },
    toggleTimeline(key) {
      store.update(state => ({ expandedWork: toggleMembership(state.expandedWork, key) }));
      if (store.getState().expandedWork.has(key)) void loadTimeline(key);
    },
  };
}
