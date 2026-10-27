"use strict";

const validKey = key => typeof key === "string" && /^[A-Z][A-Z0-9_]{0,49}-\d{1,15}$/.test(key);
const childSummary = (row, hostname) => ({
  key: row.key, title: String(row.fields?.summary || row.key).slice(0, 1000),
  url: `https://${hostname}/browse/${row.key}`,
  status: String(row.fields?.status?.name || "상태 미확인"),
  statusCategory: row.fields?.status?.statusCategory?.key || "unknown",
  assignee: row.fields?.assignee?.displayName || "담당자 없음",
});

/** Bounded direct-child lookup; never promotes children into the assigned-work list. */
async function attachJiraChildren(request, account, issues) {
  const parents = issues.filter(issue => issue.hasChildren);
  if (!parents.length) return issues;
  const parentKeys = new Set(parents.map(issue => issue.key).filter(validKey));
  const entries = new Map();
  async function readPage(cursor, pagesLeft) {
    const params = new URLSearchParams({ jql: `parent IN (${[...parentKeys].join(",")}) ORDER BY key ASC`,
      maxResults: "100", fields: "summary,parent,status,assignee" });
    if (cursor) params.set("nextPageToken", cursor);
    const result = await request(account, `/ex/jira/${encodeURIComponent(account.siteCloudId)}/rest/api/3/search/jql?${params}`, { baseUrl: "https://api.atlassian.com" });
    if (!Array.isArray(result?.issues)) throw new Error("하위 티켓 응답을 확인하지 못했어요.");
    result.issues.slice(0, 100).filter(row => validKey(row.key) && parentKeys.has(row.fields?.parent?.key) && row.key !== row.fields.parent.key)
      .forEach(row => entries.set(row.key, { parent: row.fields.parent.key, ...childSummary(row, account.siteHostname) }));
    const hasNext = result.isLast === false || Boolean(result.nextPageToken);
    if (!hasNext) return result.issues.length > 100;
    if (!result.nextPageToken || result.nextPageToken === cursor) throw new Error("하위 티켓 다음 페이지를 확인하지 못했어요.");
    return pagesLeft > 1 ? readPage(result.nextPageToken, pagesLeft - 1) : true;
  }
  try {
    const truncated = await readPage(null, 2);
    return issues.map(issue => parentKeys.has(issue.key) ? { ...issue, children: {
      items: [...entries.values()].filter(child => child.parent === issue.key).map(({ parent, ...child }) => child),
      truncated, unavailable: false,
    } } : issue);
  } catch (cause) {
    // Respect the shared service backoff; do not turn throttling into silent repeated calls.
    if (cause.status === 429 || cause.status >= 500) throw cause;
    return issues.map(issue => parentKeys.has(issue.key) ? { ...issue, children: { items: [], truncated: false, unavailable: true } } : issue);
  }
}
module.exports = { attachJiraChildren };
