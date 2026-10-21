export const currentSnapshot = state => state.demo || state.live;

export function inboxModePatch(state, unreadOnly, { reset = false } = {}) {
  return reset || state.unreadOnly !== unreadOnly
    ? { unreadOnly, groupExpansion: new Map(), focusedKey: null }
    : { unreadOnly };
}

export function toggleMembership(members, value) {
  const next = new Set(members);
  next.has(value) ? next.delete(value) : next.add(value);
  return next;
}
