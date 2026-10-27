import { notificationEventLabel } from "./event-label.js";
import { PRODUCTS, orderProducts } from "../../shared/products.js";
import { timeAgo } from "../../shared/format.js";
export { PRODUCTS, orderProducts } from "../../shared/products.js";
export { escapeHtml, timeAgo } from "../../shared/format.js";
export function visibleNotifications(
  items,
  { query = "", unreadOnly = true, products = [], accountId = "" },
) {
  const needle = query.trim().toLocaleLowerCase();
  return items.filter(
    (item) =>
      (!unreadOnly || !item.read) &&
      (!products.length || products.includes(item.product)) &&
      (!accountId || item.accountId === accountId) &&
      (!needle ||
        `${notificationEventLabel(item)} ${item.title} ${item.description} ${PRODUCTS[item.product]?.name || ""}`
          .concat(` ${item.url || ""}`)
          .toLocaleLowerCase()
          .includes(needle)),
  );
}

export { COMMENT_BUNDLE_WINDOW_MS, CONFLUENCE_BUNDLE_WINDOW_MS, isNotificationBundle, bundleNotifications } from "../../../domain/notification-bundles.js";

export function groupNotifications(accounts, items) {
  const connected = new Set(accounts.map(account => account.id));
  const entries = items.filter(item => connected.has(item.accountId));
  return orderProducts(entries.map(item => item.product)).map(product => {
    const productItems = entries.filter(item => item.product === product);
    return {
      product,
      key: `product:${product}`,
      items: productItems,
      accounts: accounts.map(account => ({
        ...account,
        items: productItems.filter(item => item.accountId === account.id),
      })).filter(account => account.items.length),
    };
  });
}
export function syncLabel(snapshot, demo = false, now = 0) {
  if (demo) return "데모 · 샘플 알림";
  if (!snapshot.online) return "오프라인 · 이전 알림 표시";
  if (!snapshot.accounts.length) return "연결된 계정 없음";
  if (snapshot.accounts.some((account) => account.syncing)) return "동기화 중…";
  if (snapshot.accounts.some((account) => account.error))
    return "연결 확인 필요";
  const times = snapshot.accounts
    .map((account) => account.lastSyncAt)
    .filter(Boolean);
  if (times.length !== snapshot.accounts.length) return "첫 동기화 대기 중";
  return `${timeAgo(Math.min(...times), now)} 동기화`;
}

export function isInitialInboxLoading(snapshot, { hydrated = true, demo = false } = {}) {
  if (demo) return false;
  if (!hydrated) return true;
  return snapshot.online !== false && snapshot.accounts.some(account => !account.lastSyncAt && !account.error);
}
