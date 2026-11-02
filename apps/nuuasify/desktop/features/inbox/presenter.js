import { visibleNotifications, groupNotifications, bundleNotifications, isNotificationBundle, isInitialInboxLoading } from "./model.js";
import { currentSnapshot } from "../../shared/state.js";
import { notificationCard, notificationBundleCard } from "./adapter.js";
import { notificationKey } from "../../../domain/notification-bundles.js";

export const isGroupExpanded = (state, key) => state.groupExpansion.get(key) ?? state.unreadOnly;

export function selectNotifications(state) {
  return visibleNotifications(currentSnapshot(state).notifications, {
    query: state.query, unreadOnly: state.unreadOnly, products: state.products,
  });
}

export function selectInboxView(state, now = 0) {
  const snapshot = currentSnapshot(state);
  const notifications = selectNotifications(state);
  const cardOptions = { now, isDemo: Boolean(state.demo), focusedKey: state.focusedKey, expandedBundles: state.expandedBundles };
  const isLoading = isInitialInboxLoading(snapshot, { hydrated: state.hydrated, demo: Boolean(state.demo) });
  const hasErrors = snapshot.accounts.some(account => account.error);
  const status = !snapshot.accounts.length ? isLoading ? "loading" : "welcome"
    : notifications.length ? "ready" : hasErrors ? "error" : isLoading ? "loading" : "empty";
  const groups = groupNotifications(snapshot.accounts, notifications).map(group => ({
    product: group.product, key: group.key, notificationCount: group.items.length,
    collapsed: !isGroupExpanded(state, group.key),
    multipleAccounts: snapshot.accounts.filter(account => account.provider === (group.product === "gitlab" ? "gitlab" : "atlassian")).length > 1,
    accounts: group.accounts.map(account => ({ name: account.name,
      host: account.baseUrl ? new URL(account.baseUrl).host : "", rows: bundleNotifications(account.items).map(notification => isNotificationBundle(notification)
        ? notificationBundleCard(notification, cardOptions) : notificationCard(notification, cardOptions)),
    })),
  }));
  return {
    groups, status,
    readKeys: new Set(snapshot.notifications.filter(item => item.read).map(notificationKey)),
    olderAccounts: snapshot.accounts.filter(account => account.hasOlder && (!state.products.length
      || state.products.some(product => account.provider === "gitlab" ? product === "gitlab" : product !== "gitlab")))
      .map(account => ({ id: account.id, label: `${account.provider === "gitlab" ? "GitLab" : "Atlassian"}, ${account.name}`,
        loading: Boolean(account.loadingOlder), error: account.olderError || "" })),
    accountAlerts: snapshot.accounts.map(account => ({ id: account.id, syncing: account.syncing, label: `${account.provider === "gitlab" ? "GitLab" : "Atlassian"}, ${account.name}`, name: account.name, error: account.error, isTruncated: account.truncated })),
    isLoading,
    isDemo: Boolean(state.demo), hasFilter: Boolean(state.query || state.products.length),
  };
}

export function selectVisibleInboxRows(state) {
  const snapshot = currentSnapshot(state);
  return groupNotifications(snapshot.accounts, selectNotifications(state)).filter(group => isGroupExpanded(state, group.key)).flatMap(group =>
    group.accounts.flatMap(account => bundleNotifications(account.items).flatMap(item => isNotificationBundle(item)
      ? [item, ...(state.expandedBundles.has(notificationKey(item)) ? item.items : [])] : [item])));
}

export function findSelectedBundle(state, accountId, id) {
  return bundleNotifications(selectNotifications(state)).find(item => isNotificationBundle(item) && item.accountId === accountId && item.id === id);
}
