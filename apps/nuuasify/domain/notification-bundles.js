export const COMMENT_BUNDLE_WINDOW_MS = 30000;
export const notificationKey = notification => `${notification.accountId}:${notification.id}`;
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
