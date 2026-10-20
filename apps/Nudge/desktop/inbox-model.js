export const PRODUCTS = {
  jira: { name: "Jira", color: "#0c66e4", glyph: "J" },
  gitlab: { name: "GitLab", color: "#d94f00", glyph: "G" },
  confluence: { name: "Confluence", color: "#2684ff", glyph: "C" },
  bitbucket: { name: "Bitbucket", color: "#0052cc", glyph: "B" },
};
const productPriority = new Map(Object.keys(PRODUCTS).map((product, index) => [product, index]));
export function orderProducts(products) {
  return [...new Set(products)].sort((a, b) => (productPriority.get(a) ?? 99) - (productPriority.get(b) ?? 99) || a.localeCompare(b));
}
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
        `${item.title} ${item.description} ${PRODUCTS[item.product]?.name || ""}`
          .concat(` ${item.url || ""}`)
          .toLocaleLowerCase()
          .includes(needle)),
  );
}

export const COMMENT_BUNDLE_WINDOW_MS = 30000;
export const CONFLUENCE_BUNDLE_WINDOW_MS = 120000;
export const isNotificationBundle = item => ["comment-bundle", "confluence-bundle"].includes(item.kind);

function commentIdentity(item) {
  if (item.product !== "jira" || !item.actorName?.trim() ||
    !/댓글을 추가했습니다|commented on|added a comment/i.test(item.title || "")) return null;
  let url;
  try { url = new URL(item.url); } catch { return null; }
  const issue = url.pathname.match(/^\/browse\/([A-Z][A-Z0-9_]*-\d+)\/?$/i)?.[1];
  if (url.protocol !== "https:" || !issue || !url.searchParams.get("focusedCommentId")) return null;
  return {
    issue,
    kind: "comment-bundle", windowMs: COMMENT_BUNDLE_WINDOW_MS,
    key: JSON.stringify([item.accountId, url.origin, issue.toUpperCase(),
      item.actorName.trim(), item.eventType || "", item.category || "", item.title]),
  };
}
function confluenceIdentity(item) {
  if (item.product !== "confluence" || !item.actorName?.trim() ||
    !/페이지를 업데이트했습니다|updated (?:a |the )?page|page updated/i.test(item.title || "")) return null;
  let url;
  try { url = new URL(item.url); } catch { return null; }
  const space = url.pathname.match(/^\/wiki\/spaces\/([^/]+)\/pages\/\d+(?:\/|$)/)?.[1];
  if (url.protocol !== "https:" || url.username || url.password || !space) return null;
  return { space, kind: "confluence-bundle", windowMs: CONFLUENCE_BUNDLE_WINDOW_MS,
    key: JSON.stringify(["confluence", item.accountId, url.origin, space, item.actorName.trim(), item.eventType || "", item.category || "", "page-update"]) };
}

// Keep every original notification. Only the presentation is bundled, using a
// fixed window from the first event rather than a sliding, endlessly joined gap.
export function bundleNotifications(items) {
  const buckets = [];
  const latestByIdentity = new Map();
  const chronological = [...items].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  for (const item of chronological) {
    const identity = commentIdentity(item) || confluenceIdentity(item);
    const time = Date.parse(item.timestamp);
    const existing = identity && Number.isFinite(time) ? latestByIdentity.get(identity.key) : null;
    if (existing && time - existing.startedAt <= identity.windowMs) {
      existing.items.push(item);
    } else {
      const bucket = { items: [item], startedAt: time, identity };
      buckets.push(bucket);
      if (identity && Number.isFinite(time)) latestByIdentity.set(identity.key, bucket);
    }
  }
  return buckets.map(({ items: members, identity }) => {
    if (members.length === 1) return members[0];
    const newestFirst = [...members].reverse();
    return {
      ...newestFirst[0],
      id: `bundle:${members[0].id}`,
      kind: identity.kind,
      issueKey: identity.issue,
      spaceKey: identity.space,
      windowMs: identity.windowMs,
      items: newestFirst,
      read: members.every(item => item.read),
      unreadCount: members.filter(item => !item.read).length,
    };
  }).sort((a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0));
}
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
export function escapeHtml(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        character
      ],
  );
}
export function timeAgo(timestamp, now = Date.now()) {
  const delta = Math.max(0, now - new Date(timestamp).getTime());
  if (!Number.isFinite(delta)) return "";
  if (delta < 60000) return "방금";
  if (delta < 3600000) return `${Math.floor(delta / 60000)}분`;
  if (delta < 86400000) return `${Math.floor(delta / 3600000)}시간`;
  return `${Math.floor(delta / 86400000)}일`;
}
export function syncLabel(snapshot, demo = false) {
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
  return `${timeAgo(Math.min(...times))} 동기화`;
}

export function isInitialInboxLoading(snapshot, { hydrated = true, demo = false } = {}) {
  if (demo) return false;
  if (!hydrated) return true;
  return snapshot.online !== false && snapshot.accounts.some(account => !account.lastSyncAt && !account.error);
}
