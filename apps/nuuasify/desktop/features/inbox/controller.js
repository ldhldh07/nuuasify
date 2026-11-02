import { currentSnapshot, inboxModePatch, toggleMembership } from "../../shared/state.js";
import { findSelectedBundle, isGroupExpanded, selectVisibleInboxRows } from "./presenter.js";
import { notificationKey } from "../../../domain/notification-bundles.js";
import { isNotificationBundle } from "./model.js";
import { notificationLinks } from "./notification-links.js";

export function createNotificationController({ api, store, notify }) {
  // 메인 프로세스는 계정마다 읽음 요청을 하나씩만 받으므로, 처리 중에 누른 요청은 버리지 않고 뒤에 잇는다.
  let readQueue = Promise.resolve();
  function setPendingReads(keys, intent) {
    store.update(state => ({ pendingReads: new Map([...state.pendingReads, ...keys.map(key => [key, intent])]) }));
  }
  function clearPendingReads(keys, intent) {
    // 같은 read 값이어도 다른 요청이면 최신 임시 상태를 유지한다.
    store.update(state => ({ pendingReads: new Map([...state.pendingReads].filter(([key, value]) => !keys.includes(key) || value !== intent)) }));
  }
  async function markRead(accountId, ids, read) {
    const state = store.getState();
    if (state.demo) {
      store.update({ demo: { ...state.demo, notifications: state.demo.notifications.map(item =>
        item.accountId === accountId && ids.includes(item.id) ? { ...item, read } : item) } });
      return;
    }
    const generation = state.accountGeneration;
    const keys = ids.map(id => notificationKey({ accountId, id }));
    const intent = { read };
    setPendingReads(keys, intent);
    const request = readQueue.then(async () => {
      try {
        for (const offset of Array.from({ length: Math.ceil(ids.length / 1000) }, (_, index) => index * 1000)) {
          if (store.getState().accountGeneration !== generation) break;
          const snapshot = await api.markRead(accountId, ids.slice(offset, offset + 1000), read);
          if (store.getState().accountGeneration === generation) store.applyServerSnapshot(snapshot);
        }
      } catch (cause) { notify(cause.message); }
      finally { if (store.getState().accountGeneration === generation) clearPendingReads(keys, intent); }
    });
    readQueue = request;
    return request;
  }
  const findNotification = (accountId, id) => currentSnapshot(store.getState()).notifications.find(item => item.accountId === accountId && item.id === id);
  function toggleBundle(accountId, id) {
    const bundle = findSelectedBundle(store.getState(), accountId, id);
    if (bundle) store.update(state => ({ expandedBundles: toggleMembership(state.expandedBundles, notificationKey(bundle)) }));
  }
  return {
    markRead, toggleBundle,
    async loadOlder(accountId) {
      const generation = store.getState().accountGeneration;
      try {
        const snapshot = await api.loadOlder(accountId);
        if (snapshot && store.getState().accountGeneration === generation) store.applyServerSnapshot(snapshot);
      } catch (cause) {
        if (store.getState().accountGeneration === generation) store.update(state => ({ live: { ...state.live,
          accounts: state.live.accounts.map(account => account.id === accountId ? { ...account, olderError: cause.message } : account),
        } }));
      }
    },
    selectMode(unreadOnly) { store.update(state => inboxModePatch(state, unreadOnly)); },
    toggleGroup(key) { store.update(state => ({ groupExpansion: new Map([...state.groupExpansion, [key, !isGroupExpanded(state, key)]]) })); },
    async toggleRead(accountId, id) { const item = findNotification(accountId, id); if (item) await markRead(accountId, [id], !item.read); },
    async markBundleRead(accountId, id) {
      const bundle = findSelectedBundle(store.getState(), accountId, id);
      if (bundle) await markRead(accountId, bundle.items.map(item => item.id), !bundle.read);
    },
    async markAllRead() {
      const initial = store.getState();
      if (initial.markAllBusy) return;
      const items = currentSnapshot(initial).notifications.filter(item => !item.read);
      if (!items.length) return;
      store.update({ markAllBusy: true });
      try {
        await Promise.all([...new Set(items.map(item => item.accountId))].map(accountId =>
          markRead(accountId, items.filter(item => item.accountId === accountId).map(item => item.id), true)));
      } finally { store.update({ markAllBusy: false }); }
    },
    async open(accountId, id, { original = false, background = false } = {}) {
      const state = store.getState(), item = findNotification(accountId, id);
      if (!item) return;
      if (state.demo) notify("샘플 알림이에요. 계정을 연결하면 원래 문서나 이슈를 열 수 있어요.");
      else if (item.url) {
        try { await api.openExternal(original ? item.url : notificationLinks(item).url, { background }); }
        catch (cause) { notify(cause.message); return; }
      } else notify("이 알림에는 열 수 있는 링크가 없어요.");
      if (store.getState().accountGeneration === state.accountGeneration && store.getState().demo === state.demo && currentSnapshot(store.getState()).settings.markAsReadOnOpen && !item.read) await markRead(accountId, [id], true);
    },
    moveFocus(direction) {
      const state = store.getState(), items = selectVisibleInboxRows(state);
      const index = items.findIndex(item => state.focusedKey === `${item.accountId}:${item.id}`);
      const next = direction === "next" ? Math.min(index + 1, items.length - 1) : Math.max(0, index - 1);
      const item = items[next];
      store.update({ focusedKey: item ? `${item.accountId}:${item.id}` : null });
      return item;
    },
    activateFocused() {
      const state = store.getState(), item = selectVisibleInboxRows(state).find(item => state.focusedKey === `${item.accountId}:${item.id}`);
      if (item && isNotificationBundle(item)) toggleBundle(item.accountId, item.id);
    },
    async markFocusedRead() {
      const state = store.getState(), item = selectVisibleInboxRows(state).find(item => state.focusedKey === `${item.accountId}:${item.id}`);
      if (item) await markRead(item.accountId, isNotificationBundle(item) ? item.items.map(member => member.id) : [item.id], true);
    },
  };
}
