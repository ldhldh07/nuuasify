"use strict";

/** Session state boundary. Unread count is deliberately not an input. */
function createInboxArrivalTracker({ isWindowActive }) {
  const state = { inboxSelected: false, unseenArrival: false };
  const observe = () => {
    if (state.inboxSelected && isWindowActive()) state.unseenArrival = false;
  };
  return {
    observe,
    selectInbox(selected) {
      state.inboxSelected = selected;
      observe();
    },
    receive() {
      state.unseenArrival = !(state.inboxSelected && isWindowActive());
    },
    navigation() {
      return state.unseenArrival ? { unreadInbox: true } : null;
    },
  };
}
module.exports = { createInboxArrivalTracker };
