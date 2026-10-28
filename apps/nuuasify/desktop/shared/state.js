import { notificationKey } from "../../domain/notification-bundles.js";

/** 서버 응답을 기다리는 읽음 요청은 화면에 먼저 반영한다. 실패하면 항목이 빠지면서 서버 값으로 돌아간다. */
export function currentSnapshot(state) {
  if (state.demo) return state.demo;
  if (!state.pendingReads?.size) return state.live;
  return { ...state.live, notifications: state.live.notifications.map(item => {
    const read = state.pendingReads.get(notificationKey(item))?.read;
    return read === undefined || read === item.read ? item : { ...item, read };
  }) };
}

export function inboxModePatch(state, unreadOnly, { reset = false } = {}) {
  return reset || state.unreadOnly !== unreadOnly
    ? { unreadOnly, groupExpansion: new Map(), focusedKey: null }
    : { unreadOnly };
}

export function toggleMembership(members, value) {
  return new Set(members.has(value) ? [...members].filter(member => member !== value) : [...members, value]);
}
