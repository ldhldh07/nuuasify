"use strict";

const { updatesByIssue, normalizeHistories, describeUpdate } = require("./jira-notification-model.cjs");

const SUCCESS_CACHE_TTL_MS = 15 * 60000;
const EMPTY_CACHE_TTL_MS = 2 * 60000;
const CACHE_LIMIT = 100;
const TICKETS_PER_SYNC = 8;

function createJiraNotificationDetails(request, plainText, now = Date.now) {
  const cache = new Map();
  const backoffs = new Map();

  function remember(identity, values, group) {
    cache.delete(identity);
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
    const at = now();
    const hasUsableHistory = values.some(history => Number.isFinite(Date.parse(history.created))
      && history.author.displayName && history.items.some(change => change.field));
    cache.set(identity, {
      at, values,
      expiresAt: at + (hasUsableHistory ? SUCCESS_CACHE_TTL_MS : EMPTY_CACHE_TTL_MS),
      notificationIds: new Set(group.items.map(item => item.id)),
    });
  }

  async function readLatestHistories(account, key) {
    const root = `/ex/jira/${encodeURIComponent(account.siteCloudId)}/rest/api/3/issue/${key}/changelog`;
    const read = startAt => request(account, `${root}?startAt=${startAt}&maxResults=100`, {
      baseUrl: "https://api.atlassian.com", timeoutMs: 3000,
    });
    let result = await read(0);
    if (!Array.isArray(result?.values) || !Number.isInteger(result.total) || result.total < 0) return null;
    const pageSize = Math.max(1, Math.min(100, Number.isInteger(result.maxResults) ? result.maxResults : 100));
    if (result.total > pageSize) result = await read(result.total - pageSize);
    return Array.isArray(result?.values) ? normalizeHistories(result.values, plainText) : null;
  }

  return async (account, items) => {
    if (!account.siteCloudId || !account.siteHostname || (backoffs.get(account.id) || 0) > now()) return items;
    const groups = updatesByIssue(items, account.siteHostname);
    const enrichedByItem = new Map();
    let fetchedCount = 0;

    function describeGroup(group, histories) {
      for (const item of group.items) enrichedByItem.set(item, describeUpdate(item, histories, plainText));
    }

    for (const [key, group] of groups) {
      const identity = `${account.id}:${account.siteCloudId}:${key}`;
      const cached = cache.get(identity);
      const canReuse = cached && group.latestEventAt <= cached.at && now() < cached.expiresAt
        && group.items.every(item => cached.notificationIds.has(item.id));
      if (canReuse) {
        cache.delete(identity);
        cache.set(identity, cached);
        describeGroup(group, cached.values);
        continue;
      }
      if (fetchedCount >= TICKETS_PER_SYNC) continue;
      fetchedCount++;
      try {
        const histories = await readLatestHistories(account, key);
        if (histories === null) continue;
        remember(identity, histories, group);
        describeGroup(group, histories);
      } catch (cause) {
        if (!cause.status || cause.status === 429 || cause.status >= 500) {
          backoffs.set(account.id, now() + Math.max(cause.retryAfterMs || 0, 60000));
          break;
        }
        if ([401, 403, 404].includes(cause.status)) remember(identity, [], group);
        // Optional history must never discard successfully fetched notifications.
      }
    }
    return items.map(item => enrichedByItem.get(item) || item);
  };
}

module.exports = { createJiraNotificationDetails };
