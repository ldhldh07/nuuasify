import { buildWorkboard } from "../../../domain/workboard.js";
import { currentSnapshot, toggleMembership } from "../../shared/state.js";

const TIMELINE_FRESH_MS = 120000;
const MAX_TIMELINES = 25;
const FAILED_PREFETCH_RETRY_MS = 10000;

function withTimeline(timelines, key, entry) {
  const next = new Map(timelines);
  next.delete(key);
  next.set(key, entry);
  for (const [cachedKey, cached] of next) {
    if (next.size <= MAX_TIMELINES) break;
    if (cachedKey !== key && !cached.loading) next.delete(cachedKey);
  }
  return next;
}

export function createWorkController({ api, store, notify, now = Date.now }) {
  let activeWorkRequest;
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
  async function load(manual = false) {
    const state = store.getState();
    if (state.demo || !api || !state.live.accounts.length) return;
    if (activeWorkRequest?.generation === state.accountGeneration) return activeWorkRequest.promise;
    if (!manual && state.workLoadedAt && now() - state.workLoadedAt < TIMELINE_FRESH_MS) return;
    const request = { generation: state.accountGeneration };
    activeWorkRequest = request;
    store.update({ workRequested: true, workBusy: true, workError: "" });
    const isCurrent = () => activeWorkRequest === request && store.getState().accountGeneration === request.generation;
    request.promise = (async () => {
      try {
        const work = await api.getWork(manual);
        if (isCurrent()) store.update({ work, workLoadedAt: now() });
      } catch (cause) {
        if (isCurrent()) store.update({ workError: cause.message });
      } finally {
        if (isCurrent()) {
          activeWorkRequest = null;
          store.update({ workBusy: false });
          if (manual) for (const key of store.getState().expandedWork) void loadTimeline(key, true);
        }
      }
    })();
    return request.promise;
  }
  return {
    load, loadTimeline,
    async open(url) {
      if (store.getState().demo) return notify("샘플 업무예요. 연결한 계정에서는 원본을 열 수 있어요.");
      try { await api.openExternal(url); } catch (cause) { notify(cause.message); }
    },
    receiveSnapshot(work) {
      if (store.getState().workRequested) store.update({ work, ...(!work.accounts.some(account => account.loading) ? { workLoadedAt: now() } : {}) });
    },
    selectMode(workMode) { store.update({ workMode }); },
    toggleReferences(key) { store.update(state => ({ expandedReferences: toggleMembership(state.expandedReferences, key) })); },
    toggleTimeline(key) {
      store.update(state => ({ expandedWork: toggleMembership(state.expandedWork, key) }));
      if (store.getState().expandedWork.has(key)) void loadTimeline(key);
    },
  };
}
