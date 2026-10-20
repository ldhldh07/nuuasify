"use strict";

const ISSUE_KEY = /\b[A-Z][A-Z0-9_]*-\d+\b/g;
const MAX_PAGES = 2;
const MAX_DETAILS = 20;

function issueKeys(text) {
  return [...new Set(String(text || "").slice(0, 50000).toUpperCase().match(ISSUE_KEY) || [])];
}
function safeUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : "";
  } catch { return ""; }
}
function documentLinks(description) {
  const links = new Map();
  const queue = [description];
  for (let visited = 0; queue.length && visited < 10000; visited++) {
    const node = queue.pop();
    if (!node || typeof node !== "object") continue;
    const url = safeUrl(node.attrs?.href || node.attrs?.url);
    if (url) {
      const parsed = new URL(url);
      const kind = /(^|\.)figma\.com$/i.test(parsed.hostname) ? "design"
        : /(^|\.)atlassian\.net$/i.test(parsed.hostname) && parsed.pathname.startsWith("/wiki") ? "document" : null;
      if (kind && links.size < 8) links.set(url, { kind, url });
    }
    if (Array.isArray(node.content)) queue.push(...node.content);
    if (Array.isArray(node.marks)) queue.push(...node.marks);
  }
  return [...links.values()];
}

function createWorkProvider(request) {
  const referenceFields = new Map();
  async function references(account) {
    const cache = referenceFields.get(account.siteCloudId);
    if (cache && Date.now() - cache.at < 3600000) return cache;
    try {
      const fields = await request(account, `/ex/jira/${encodeURIComponent(account.siteCloudId)}/rest/api/3/field`, { baseUrl: "https://api.atlassian.com" });
      if (!Array.isArray(fields)) throw new Error("Jira 관계 필드를 확인하지 못했어요.");
      const ids = fields.filter(field => /참조/.test(field.name || "") && /^customfield_\d+$/.test(field.id)
        && (field.schema?.type === "user" || (field.schema?.type === "array" && field.schema?.items === "user"))).map(field => field.id);
      const result = { ids, known: true, at: Date.now() };
      referenceFields.set(account.siteCloudId, result);
      return result;
    } catch (cause) {
      if (![401, 403, 404].includes(cause.status)) throw cause;
      return { ids: [], known: false };
    }
  }
  async function jira(account, keys) {
    const reference = await references(account);
    const validKeys = [...new Set(keys.filter(key => /^[A-Z][A-Z0-9_]*-\d+$/.test(key)))].slice(0, 40);
    const jql = `(assignee = currentUser() AND statusCategory != Done)${validKeys.length ? ` OR key IN (${validKeys.join(",")})` : ""} ORDER BY updated DESC`;
    const issues = new Map();
    let nextPageToken;
    let truncated = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = new URLSearchParams({ jql, maxResults: "100", fields: ["summary", "status", "assignee", "reporter", "watches", "priority", "updated", "description", ...reference.ids].join(",") });
      if (nextPageToken) params.set("nextPageToken", nextPageToken);
      const result = await request(account, `/ex/jira/${encodeURIComponent(account.siteCloudId)}/rest/api/3/search/jql?${params}`, { baseUrl: "https://api.atlassian.com" });
      if (!Array.isArray(result?.issues)) throw new Error("Jira 업무 응답 형식이 예상과 달라요.");
      for (const row of result.issues) {
        if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(row.key)) continue;
        const fields = row.fields || {};
        issues.set(row.key, {
          id: String(row.id), key: row.key, accountId: account.id,
          title: String(fields.summary || row.key), status: String(fields.status?.name || "상태 미확인"),
          statusCategory: fields.status?.statusCategory?.key || "unknown",
          assignee: fields.assignee?.displayName || "담당자 없음",
          assignedToMe: Boolean(account.userId && fields.assignee?.accountId === account.userId),
          reportedByMe: Boolean(account.userId && fields.reporter?.accountId === account.userId),
          referencedByMe: Boolean(account.userId && reference.ids.some(id => {
            const users = Array.isArray(fields[id]) ? fields[id] : [fields[id]];
            return users.some(user => user?.accountId === account.userId);
          })),
          watching: fields.watches?.isWatching === true, referenceKnown: reference.known,
          priority: fields.priority?.name || "", updatedAt: fields.updated || "",
          url: safeUrl(`https://${account.siteHostname}/browse/${row.key}`),
          links: documentLinks(fields.description),
        });
      }
      if (result.isLast !== false && !result.nextPageToken) break;
      if (!result.nextPageToken || result.nextPageToken === nextPageToken) throw new Error("Jira 업무 페이지를 이어서 읽지 못했어요.");
      nextPageToken = result.nextPageToken;
      if (page === MAX_PAGES - 1) truncated = true;
    }
    return { issues: [...issues.values()], mergeRequests: [], truncated };
  }

  async function gitlab(account, keys) {
    if (!account.userId) throw new Error("GitLab 계정 정보를 갱신한 뒤 다시 확인해 주세요.");
    const rows = new Map();
    let truncated = false;
    for (const filter of [{}, { reviewer_id: account.userId }]) {
      for (let page = 1; page <= MAX_PAGES; page++) {
        const params = new URLSearchParams({ scope: "all", state: "opened", order_by: "updated_at", sort: "desc", per_page: "100", page: String(page), ...filter });
        const result = await request(account, `/api/v4/merge_requests?${params}`);
        if (!Array.isArray(result)) throw new Error("GitLab 업무 응답 형식이 예상과 달라요.");
        for (const row of result) rows.set(row.id, row);
        if (result.length < 100) break;
        if (page === MAX_PAGES) truncated = true;
      }
    }
    const mergeRequests = [];
    let details = 0;
    let detailLimited = false;
    const relevantKeys = new Set(keys);
    for (let row of rows.values()) {
      const linkedKeys = issueKeys(`${row.title}\n${row.source_branch}\n${row.description}`);
      const reviewerAssigned = row.reviewers?.some(user => String(user.id) === account.userId) || false;
      const authoredByMe = String(row.author?.id) === account.userId;
      const relevant = reviewerAssigned || authoredByMe || linkedKeys.some(key => relevantKeys.has(key));
      if (!relevant) continue;
      const endpoint = `/api/v4/projects/${encodeURIComponent(row.project_id)}/merge_requests/${encodeURIComponent(row.iid)}`;
      let reviewState = reviewerAssigned ? "unknown" : null;
      if (details < MAX_DETAILS) {
        details++;
        row = { ...row, ...await request(account, endpoint) };
        if (reviewerAssigned && !row.draft) {
          try {
            const reviewers = await request(account, `${endpoint}/reviewers`);
            if (Array.isArray(reviewers)) reviewState = reviewers.find(entry => String(entry.user?.id) === account.userId)?.state || "unknown";
          } catch (cause) {
            if (![403, 404].includes(cause.status)) throw cause;
          }
        }
      } else detailLimited = true;
      mergeRequests.push({
        id: String(row.id), iid: row.iid, projectId: row.project_id, accountId: account.id,
        title: String(row.title || `MR !${row.iid}`), project: row.references?.full?.split("!")[0] || "GitLab",
        url: safeUrl(row.web_url), updatedAt: row.updated_at || "", linkedKeys,
        draft: Boolean(row.draft || row.work_in_progress), authoredByMe, reviewerAssigned, reviewState,
        pipelineStatus: row.head_pipeline?.status || row.pipeline?.status || null,
        pipelineUrl: safeUrl(row.head_pipeline?.web_url || row.pipeline?.web_url),
      });
    }
    return { issues: [], mergeRequests, truncated, detailLimited };
  }
  return (account, keys = []) => account.provider === "atlassian" ? jira(account, keys) : gitlab(account, keys);
}

module.exports = { createWorkProvider, issueKeys, documentLinks };
