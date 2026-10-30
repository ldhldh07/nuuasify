"use strict";

const { createJiraNotificationDetails } = require("./jira-notification-details.cjs");
const { createJiraCommentDetails } = require("./jira-comment-details.cjs");
const { plainText, normalizeAtlassianNotification, normalizeGitlabNotification } = require("./notification-normalization.cjs");

const FEED_QUERY = `query NuuasifyNotifications($first: Int, $after: String, $site: String) {
  notifications {
    notificationFeed(flat: true, first: $first, after: $after, collabContextRoutingAri: $site) {
      pageInfo { hasNextPage endCursor }
      nodes { headNotification {
        notificationId timestamp readState category
        content { type message url entity { title url } path { title url } actor { displayName ari } }
      } }
    }
  }
}`;

function createNotificationFeed({ request, graphql, routingAri }) {
  const enrichJiraNotifications = createJiraNotificationDetails(request, plainText);
  const enrichJiraComments = createJiraCommentDetails(request);

  async function readAtlassian(account, continuation) {
    const site = await routingAri(account);
    const items = [];
    let after = continuation?.after || null;
    const pages = continuation ? 1 : 10;
    let next = null;
    for (let page = 0; page < pages; page++) {
      const data = await graphql(account, FEED_QUERY, { first: 100, after, site });
      const feed = data.notifications?.notificationFeed;
      if (!Array.isArray(feed?.nodes)) throw new Error("Atlassian 알림 응답 형식이 예상과 달라요.");
      items.push(...feed.nodes.map(entry => normalizeAtlassianNotification(account.id, entry.headNotification)).filter(Boolean));
      if (!feed.pageInfo?.hasNextPage) break;
      const cursor = feed.pageInfo.endCursor;
      if (!cursor || cursor === after) throw new Error("Atlassian 알림 페이지를 이어서 읽지 못했어요.");
      after = cursor;
      if (page === pages - 1) next = { after };
    }
    return { items, truncated: Boolean(next), continuation: next };
  }

  async function readGitlab(account, continuation) {
    const items = [];
    const next = {};
    for (const state of ["pending", "done"]) {
      const firstPage = continuation ? continuation[state] : 1;
      if (!firstPage) continue;
      const lastPage = continuation ? firstPage : 5;
      for (let page = firstPage; page <= lastPage; page++) {
        const rows = await request(account, `/api/v4/todos?state=${state}&per_page=100&page=${page}`);
        if (!Array.isArray(rows)) throw new Error("GitLab 알림 응답 형식이 예상과 달라요.");
        items.push(...rows.map(row => normalizeGitlabNotification(account.id, row)));
        if (rows.length < 100) break;
        if (page === lastPage) next[state] = page + 1;
      }
    }
    const truncated = Boolean(Object.keys(next).length);
    return { items, truncated, continuation: truncated ? next : null };
  }

  return async (account, { continuation = null, includeCommentDetails = true } = {}) => {
    const result = account.provider === "atlassian"
      ? await readAtlassian(account, continuation) : await readGitlab(account, continuation);
    const items = [...new Map(result.items.map(item => [item.id, item])).values()];
    if (account.provider !== "atlassian") return { ...result, items };
    const updates = await enrichJiraNotifications(account, items);
    return { ...result, items: includeCommentDetails ? await enrichJiraComments(account, updates) : updates };
  };
}

module.exports = { createNotificationFeed };
