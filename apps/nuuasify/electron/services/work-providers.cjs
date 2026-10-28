"use strict";

const { mergeRequestLinks, mergeRequestReference } = require("./work-links.cjs");
const { attachJiraChildren } = require("./jira-children.cjs");
const { documentText } = require("./document-content.cjs");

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

function normalizedIssue(row, account, reference, origins = []) {
  const fields = row.fields || {};
  const parentKey = fields.parent?.key;
  const parent = typeof parentKey === "string" && /^[A-Z][A-Z0-9_]*-\d+$/.test(parentKey) && parentKey !== row.key
    ? { key: parentKey, title: String(fields.parent.fields?.summary || parentKey).slice(0, 1000), url: safeUrl(`https://${account.siteHostname}/browse/${parentKey}`) } : null;
  return {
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
    deploymentStatus: reference.deploymentId && typeof fields[reference.deploymentId]?.value === "string" ? fields[reference.deploymentId].value.slice(0, 200) : null,
    parent,
    hasChildren: (Array.isArray(fields.subtasks) && fields.subtasks.length > 0) || fields.issuetype?.hierarchyLevel > 0,
    links: documentLinks(fields.description),
    mergeRequestLinks: mergeRequestLinks(fields.description, origins).map(link => ({ ...link, source: "description" })),

  };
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
      const deploymentFields = fields.filter(field => /^배포\s*상태$/.test(field.name || "") && /^customfield_\d+$/.test(field.id));
      const deploymentId = deploymentFields.length === 1 ? deploymentFields[0].id : null;
      const result = { ids, deploymentId, known: true, at: Date.now() };
      referenceFields.set(account.siteCloudId, result);
      return result;
    } catch (cause) {
      if (![401, 403, 404].includes(cause.status)) throw cause;
      return { ids: [], known: false };
    }
  }
  async function jira(account, keys, context) {
    const reference = await references(account);
    const validKeys = [...new Set(keys.filter(key => /^[A-Z][A-Z0-9_]*-\d+$/.test(key)))].slice(0, 40);
    const jql = `(assignee = currentUser() AND statusCategory != Done)${validKeys.length ? ` OR key IN (${validKeys.join(",")})` : ""} ORDER BY updated DESC`;
    const issues = new Map();
    let nextPageToken;
    let truncated = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = new URLSearchParams({ jql, maxResults: "100", fields: ["summary", "parent", "subtasks", "issuetype", "status", "assignee", "reporter", "watches", "priority", "updated", "description", ...reference.ids, ...[reference.deploymentId].filter(Boolean)].join(",") });
      if (nextPageToken) params.set("nextPageToken", nextPageToken);
      const result = await request(account, `/ex/jira/${encodeURIComponent(account.siteCloudId)}/rest/api/3/search/jql?${params}`, { baseUrl: "https://api.atlassian.com" });
      if (!Array.isArray(result?.issues)) throw new Error("Jira 업무 응답 형식이 예상과 달라요.");
      for (const row of result.issues) {
        if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(row.key)) continue;
        issues.set(row.key, normalizedIssue(row, account, reference, context.gitlabOrigins));
      }
      if (result.isLast !== false && !result.nextPageToken) break;
      if (!result.nextPageToken || result.nextPageToken === nextPageToken) throw new Error("Jira 업무 페이지를 이어서 읽지 못했어요.");
      nextPageToken = result.nextPageToken;
      if (page === MAX_PAGES - 1) truncated = true;
    }
    let commentsLimited = false;
    let commentsUnavailable = false;
    if (context.gitlabOrigins?.length) {
      const targets = [...issues.values()].sort((a, b) => Number(b.assignedToMe) - Number(a.assignedToMe));
      commentsLimited = targets.length > 20;
      for (const issue of targets.slice(0, 20)) {
        try {
          let startAt = 0;
          for (let page = 0; page < 2; page++) {
            const params = new URLSearchParams({ startAt: String(startAt), maxResults: "100", orderBy: "-created" });
            const result = await request(account, `/ex/jira/${encodeURIComponent(account.siteCloudId)}/rest/api/3/issue/${encodeURIComponent(issue.key)}/comment?${params}`, { baseUrl: "https://api.atlassian.com" });
            if (!Array.isArray(result?.comments)) throw new Error("Jira 댓글 응답 형식이 예상과 달라요.");
            for (const comment of result.comments) for (const link of mergeRequestLinks(comment.body, context.gitlabOrigins)) {
              const existing = issue.mergeRequestLinks.find(existing => existing.url === link.url);
              const commentUrl = `${issue.url}?focusedCommentId=${encodeURIComponent(comment.id)}`;
              if (!existing) issue.mergeRequestLinks.push({ ...link, source: "comment", commentUrl });
              else if (!existing.commentUrl) Object.assign(existing, { source: "comment", commentUrl });
            }
            startAt += result.comments.length;
            if (startAt >= result.total || !result.comments.length) break;
            if (page === 1) commentsLimited = true;
          }
        } catch (cause) {
          if (![401, 403, 404].includes(cause.status)) throw cause;
          commentsUnavailable = true;
        }
      }
    }
    return { issues: await attachJiraChildren(request, account, [...issues.values()]), mergeRequests: [], truncated, commentsLimited, commentsUnavailable };
  }

  async function gitlab(account, keys, context) {
    if (!account.userId) throw new Error("GitLab 계정 정보를 갱신한 뒤 다시 확인해 주세요.");
    const rows = new Map();
    let truncated = false;
    for (const filter of context.onlyLinked ? [{}] : [{}, { reviewer_id: account.userId }]) {
      for (let page = 1; page <= MAX_PAGES; page++) {
        const params = new URLSearchParams({ scope: "all", state: "opened", order_by: "updated_at", sort: "desc", per_page: "100", page: String(page), ...filter });
        const result = await request(account, `/api/v4/merge_requests?${params}`);
        if (!Array.isArray(result)) throw new Error("GitLab 업무 응답 형식이 예상과 달라요.");
        for (const row of result) rows.set(row.id, row);
        if (result.length < 100) break;
        if (page === MAX_PAGES) truncated = true;
      }
    }
    const validKeys = [...new Set(keys.filter(key => /^[A-Z][A-Z0-9_]*-\d+$/.test(key)))];
    let linksUnavailable = false;
    for (const key of validKeys.slice(0, 20)) {
      const params = new URLSearchParams({ scope: "all", state: "all", search: key, in: "title,description", per_page: "100", order_by: "updated_at", sort: "desc" });
      const result = await request(account, `/api/v4/merge_requests?${params}`);
      if (!Array.isArray(result)) throw new Error("GitLab 티켓 검색 응답 형식이 예상과 달라요.");
      for (const row of result) if (issueKeys(`${row.title}\n${row.description}`).includes(key)) rows.set(row.id, row);
      if (result.length === 100) truncated = true;
    }
    if (validKeys.length > 20) truncated = true;
    const origin = new URL(account.baseUrl).origin;
    const refs = (context.references || []).filter(ref => mergeRequestReference(ref.url, [origin]));
    const explicit = new Map();
    for (const ref of refs) {
      if (!explicit.has(ref.url)) explicit.set(ref.url, []);
      explicit.get(ref.url).push(ref);
    }
    let directCount = 0;
    const detailed = new Set();
    for (const [url] of explicit) {
      const existing = [...rows.values()].find(row => mergeRequestReference(row.web_url, [origin])?.url === url);
      if (existing) continue;
      if (directCount++ >= MAX_DETAILS) { truncated = true; continue; }
      const ref = mergeRequestReference(url, [origin]);
      try {
        const row = await request(account, `/api/v4/projects/${encodeURIComponent(ref.project)}/merge_requests/${ref.iid}`);
        rows.set(row.id, row); detailed.add(row.id);
      } catch (cause) {
        if (![403, 404].includes(cause.status)) throw cause;
        linksUnavailable = true;
      }
    }
    const mergeRequests = [];
    let details = detailed.size;
    let detailLimited = false;
    const relevantKeys = new Set(keys);
    for (let row of rows.values()) {
      const linkedKeys = issueKeys(`${row.title}\n${row.source_branch}\n${row.description}`);
      const reviewerAssigned = row.reviewers?.some(user => String(user.id) === account.userId) || false;
      const authoredByMe = String(row.author?.id) === account.userId;
      const canonical = mergeRequestReference(row.web_url, [origin]);
      const linkedIssues = (explicit.get(canonical?.url) || []).map(ref => ref.issueUrl);
      const relevant = linkedIssues.length || linkedKeys.some(key => relevantKeys.has(key)) || (!context.onlyLinked && (reviewerAssigned || authoredByMe));
      if (!relevant) continue;
      const endpoint = `/api/v4/projects/${encodeURIComponent(row.project_id)}/merge_requests/${encodeURIComponent(row.iid)}`;
      let reviewState = reviewerAssigned ? "unknown" : null;
      if (detailed.has(row.id) || details < MAX_DETAILS) {
        if (!detailed.has(row.id)) { details++; row = { ...row, ...await request(account, endpoint) }; }
        if (reviewerAssigned && !row.draft && !["merged", "closed"].includes(row.state)) {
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
        url: safeUrl(row.web_url), updatedAt: row.updated_at || "", linkedKeys, linkedIssues,
        primaryKeys: issueKeys(`${row.title}\n${row.source_branch}`),
        createdAt: row.created_at || "", mergedAt: row.merged_at || "", closedAt: row.closed_at || "",
        authorName: String(row.author?.name || ""), mergedByName: String((row.merge_user || row.merged_by)?.name || ""), closedByName: String(row.closed_by?.name || ""),
        state: row.state || "unknown", metadataKnown: true,
        draft: Boolean(row.draft || row.work_in_progress), authoredByMe, reviewerAssigned, reviewState,
        pipelineStatus: row.head_pipeline?.status || row.pipeline?.status || null,
        pipelineUrl: safeUrl(row.head_pipeline?.web_url || row.pipeline?.web_url),
      });
    }
    return { issues: [], mergeRequests, truncated, detailLimited, linksUnavailable };
  }
  const work = (account, keys = [], context = {}) => account.provider === "atlassian" ? jira(account, keys, context) : gitlab(account, keys, context);
  work.context = async (account, key, context = {}) => {
    if (account.provider !== "atlassian" || !/^[A-Z][A-Z0-9_]{0,49}-\d{1,15}$/.test(key)) throw new Error("올바른 Jira 계정과 티켓 키가 필요해요.");
    const reference = await references(account);
    const fields = ["summary","parent","subtasks","issuetype","status","assignee","reporter","watches","priority","updated","description",...reference.ids, ...[reference.deploymentId].filter(Boolean)].join(",");
    const root = `/ex/jira/${encodeURIComponent(account.siteCloudId)}/rest/api/3/issue/${encodeURIComponent(key)}`;
    const row = await request(account, `${root}?${new URLSearchParams({fields})}`, {baseUrl:"https://api.atlassian.com"});
    if (row?.key !== key || !row.fields) throw new Error("요청한 Jira 티켓의 응답을 확인하지 못했어요.");
    const issue = normalizedIssue(row, account, reference, context.gitlabOrigins);
    const description = documentText(row.fields.description);
    let comments = {items:[],total:null,truncated:false,unavailable:false};
    const links = new Map(issue.links.map(link=>[link.url,link]));
    try {
      const result = await request(account, `${root}/comment?${new URLSearchParams({maxResults:"50",orderBy:"-created"})}`, {baseUrl:"https://api.atlassian.com"});
      if (!Array.isArray(result?.comments)) throw new Error("Jira 댓글 응답 형식이 예상과 달라요.");
      comments = {items:result.comments.slice(0,50).map(comment=>{
        const id = String(comment.id);
        const url = `${issue.url}?focusedCommentId=${encodeURIComponent(id)}`;
        for (const link of documentLinks(comment.body)) if (links.size < 16) links.set(link.url,link);
        for (const link of mergeRequestLinks(comment.body,context.gitlabOrigins || [])) {
          const existing=issue.mergeRequestLinks.find(item=>item.url===link.url);
          if (existing && !existing.commentUrl) Object.assign(existing,{source:"comment",commentUrl:url});
          else if (!existing && issue.mergeRequestLinks.length<100) issue.mergeRequestLinks.push({...link,source:"comment",commentUrl:url});
        }
        return {id,url,authorName:String(comment.author?.displayName || ""),createdAt:comment.created || "",updatedAt:comment.updated || "",...documentText(comment.body,4000)};
      }),total:Number.isInteger(result.total)?result.total:result.comments.length,truncated:result.total>Math.min(result.comments.length,50) || result.comments.length>50,unavailable:false};
    } catch(cause) {
      if (![401,403,404].includes(cause.status)) throw cause;
      comments = {...comments,unavailable:true,error:cause.message};
    }
    let changes = { items: [], total: null, truncated: false, unavailable: false };
    try {
      // Jira returns oldest first. Probe the size, then request only the recent window.
      const readPage = startAt => request(account, `${root}/changelog?${new URLSearchParams({startAt:String(startAt),maxResults:"100"})}`, {baseUrl:"https://api.atlassian.com"});
      let result = await readPage(0);
      if (!Array.isArray(result?.values) || !Number.isInteger(result.total) || result.total < 0) throw new Error("Jira 상태 이력 응답 형식이 예상과 달라요.");
      const pageSize = Math.max(1, Math.min(100, Number.isInteger(result.maxResults) ? result.maxResults : 100));
      const startAt = Math.max(0, result.total - pageSize);
      if (startAt) result = await readPage(startAt);
      if (!Array.isArray(result?.values) || !Number.isInteger(result.total) || result.total < 0) throw new Error("Jira 상태 이력 응답 형식이 예상과 달라요.");
      changes = { items: result.values.slice(0,100).flatMap(history => (history.items || []).slice(0,100)
        .filter(item => item.fieldId === "status" || item.field === "status")
        .map((item,index) => ({ id: `${history.id}:${index}`, timestamp: history.created || "", authorName: String(history.author?.displayName || ""),
          from: String(item.fromString || "").slice(0,1000), to: String(item.toString || "").slice(0,1000) }))),
        total: result.total, truncated: startAt > 0 || result.isLast === false || result.total > result.values.length || result.values.length > 100,
        unavailable: false };
    } catch (cause) {
      // Optional history must not discard already fetched comments/MRs.
      changes = { ...changes, unavailable: true, error: cause.message };
      if (cause.status === 429 || cause.status >= 500) changes.retryAfterMs = Math.max(cause.retryAfterMs || 0,60000);
    }
    issue.links=[...links.values()];
    const [enrichedIssue] = await attachJiraChildren(request, account, [issue]);
    return {issue: enrichedIssue,description,comments,changes};
  };
  return work;
}

module.exports = { createWorkProvider, issueKeys, documentLinks };
