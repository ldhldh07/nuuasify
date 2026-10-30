"use strict";
const { documentText } = require("./document-content.cjs");

function commentReference(item, hostname) {
  if (item.product !== "jira") return null;
  try {
    const url = new URL(item.url);
    if (url.protocol !== "https:" || url.username || url.password || url.hostname !== hostname) return null;
    const issue = url.pathname.match(/^\/browse\/([A-Z][A-Z0-9_]*-\d+)\/?$/)?.[1];
    const commentId = url.searchParams.get("focusedCommentId") || url.hash.match(/^#comment-(\d+)$/)?.[1];
    return issue && /^\d{1,20}$/.test(commentId || "") ? { issue, commentId } : null;
  } catch { return null; }
}

function createJiraCommentDetails(request, now = Date.now) {
  const cache = new Map(), backoffs = new Map();
  return async (account, items) => {
    if (!account.siteCloudId || !account.siteHostname) return items;
    let blocked = (backoffs.get(account.id) || 0) > now();
    const groups = new Map(), enriched = new Map();
    for (const item of items) {
      const reference = commentReference(item, account.siteHostname);
      if (!reference) continue;
      const key = `${account.id}:${account.siteCloudId}:${reference.issue}:${reference.commentId}`;
      const group = groups.get(key) || { ...reference, items: [] };
      group.items.push(item); groups.set(key, group);
    }
    let fetched = 0;
    const remember = (key, value) => {
      cache.delete(key);
      if (cache.size >= 256) cache.delete(cache.keys().next().value);
      cache.set(key, value);
    };
    for (const [key, group] of groups) {
      let value = cache.get(key);
      if (value && now() < value.expiresAt && group.items.every(item => value.notificationIds.has(item.id))) {
        remember(key, value);
      } else {
        if (blocked || fetched >= 8) continue;
        fetched++;
        try {
          const result = await request(account, `/ex/jira/${encodeURIComponent(account.siteCloudId)}/rest/api/3/issue/${group.issue}/comment/${group.commentId}`, {
            baseUrl: "https://api.atlassian.com", timeoutMs: 3000,
          });
          if (String(result?.id) !== group.commentId || !result.body) continue;
          value = { ...documentText(result.body, 4000), expiresAt: now() + 15 * 60000,
            notificationIds: new Set(group.items.map(item => item.id)) };
          remember(key, value);
        } catch (cause) {
          if (!cause.status || cause.status === 429 || cause.status >= 500) {
            backoffs.set(account.id, now() + Math.max(cause.retryAfterMs || 0, 60000));
            blocked = true;
            continue;
          }
          if ([401, 403, 404].includes(cause.status)) remember(key, { text: "", expiresAt: now() + 2 * 60000,
            notificationIds: new Set(group.items.map(item => item.id)) });
          continue;
        }
      }
      if (value.text) for (const item of group.items) enriched.set(item, {
        ...item, commentText: value.text, commentTextTruncated: Boolean(value.truncated),
      });
    }
    return items.map(item => enriched.get(item) || item);
  };
}

module.exports = { createJiraCommentDetails };
