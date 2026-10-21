export const currentSnapshot = state => state.demo || state.live;

export function inboxModePatch(state, unreadOnly, { reset = false } = {}) {
  return reset || state.unreadOnly !== unreadOnly
    ? { unreadOnly, groupExpansion: new Map(), focusedKey: null }
    : { unreadOnly };
}

export function toggleMembership(members, value) {
  return new Set(members.has(value) ? [...members].filter(member => member !== value) : [...members, value]);
}
