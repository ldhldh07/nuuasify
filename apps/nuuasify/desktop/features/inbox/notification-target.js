import { bundleNotifications, isNotificationBundle, notificationKey } from "../../../domain/notification-bundles.js";

/** A system alert opens the original row without marking it read. */
export function notificationTargetPatch(state, targets = []) {
  const item = targets.map(target => state.live.notifications.find(notification =>
    notification.id === target.id && notification.accountId === target.accountId)).find(Boolean);
  const bundle = item && bundleNotifications(state.live.notifications).find(row =>
    isNotificationBundle(row) && row.items.some(member => notificationKey(member) === notificationKey(item)));
  return {
    view: "inbox", demo: null, query: "", products: [], searchOpen: false,
    unreadOnly: item ? false : true,
    groupExpansion: new Map(item ? [[`product:${item.product}`, true]] : []),
    expandedBundles: new Set(bundle ? [notificationKey(bundle)] : []),
    focusedKey: item ? notificationKey(item) : null,
  };
}
