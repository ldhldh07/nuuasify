export const COMMENT_BUNDLE_WINDOW_MS = 30000;
export const notificationKey = notification => `${notification.accountId}:${notification.id}`;
export const CONFLUENCE_BUNDLE_WINDOW_MS = 120000;
export const isNotificationBundle = item => ["comment-bundle", "confluence-bundle"].includes(item.kind);

function parseUrl(value) {
  try { return new URL(value); } catch { return null; }
}

function commentIdentity(item) {
  if (item.product !== "jira" || !item.actorName?.trim() ||
    !/댓글을 추가했습니다|commented on|added a comment/i.test(item.title || "")) return null;
  const url = parseUrl(item.url);
  if (!url) return null;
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
  const url = parseUrl(item.url);
  if (!url) return null;
  const space = url.pathname.match(/^\/wiki\/spaces\/([^/]+)\/pages\/\d+(?:\/|$)/)?.[1];
  if (url.protocol !== "https:" || url.username || url.password || !space) return null;
  return { space, kind: "confluence-bundle", windowMs: CONFLUENCE_BUNDLE_WINDOW_MS,
    key: JSON.stringify(["confluence", item.accountId, url.origin, space, item.actorName.trim(), item.eventType || "", item.category || "", "page-update"]) };
}

function addToWindow({ buckets, latestByIdentity }, item) {
  const identity = commentIdentity(item) || confluenceIdentity(item);
  const time = Date.parse(item.timestamp);
  const canGroup = identity && Number.isFinite(time);
  const previousIndex = canGroup ? latestByIdentity[identity.key] : undefined;
  const previous = previousIndex === undefined ? null : buckets[previousIndex];
  if (previous && time - previous.startedAt <= identity.windowMs) return {
    latestByIdentity,
    buckets: buckets.map((bucket, index) => index === previousIndex ? { ...bucket, items: [...bucket.items, item] } : bucket),
  };
  return {
    buckets: [...buckets, { items: [item], startedAt: time, identity }],
    latestByIdentity: canGroup ? { ...latestByIdentity, [identity.key]: buckets.length } : latestByIdentity,
  };
}

function summarizeWindow({ items: members, identity }) {
  if (members.length === 1) return members[0];
  const newestFirst = members.toReversed();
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
}

// Keep every original notification. A window starts at its first event;
// later events cannot extend it indefinitely.
export function bundleNotifications(items) {
  const chronological = items.toSorted((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const { buckets } = chronological.reduce(addToWindow, { buckets: [], latestByIdentity: {} });
  return buckets.map(summarizeWindow)
    .toSorted((a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0));
}
