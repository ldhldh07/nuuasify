"use strict";

const labels = { status: "상태", assignee: "담당자", reporter: "보고자", summary: "제목", description: "설명", attachment: "첨부파일", priority: "우선순위", resolution: "해결 상태", labels: "레이블" };

function updateIssue(item, hostname) {
  if (item.product !== "jira" || !item.actorName ||
    !/업무 항목을 업데이트했습니다$|updated (?:a |the )?(?:issue|work item)$/i.test(item.title || "") ||
    !Number.isFinite(Date.parse(item.timestamp))) return null;
  try {
    const url = new URL(item.url);
    return url.protocol === "https:" && !url.username && !url.password && url.hostname === hostname
      ? url.pathname.match(/^\/browse\/([A-Z][A-Z0-9_]*-\d+)\/?$/)?.[1] || null : null;
  } catch { return null; }
}

function describeUpdate(item, histories, plainText) {
  const matches = histories.filter(history => {
    if (!history || typeof history !== "object") return false;
    const delay = Date.parse(item.timestamp) - Date.parse(history.created);
    return delay >= 0 && delay <= 1000 && plainText(history.author?.displayName) === item.actorName;
  });
  // Proximity is not an event ID. Multiple possible changes must stay generic.
  if (matches.length !== 1 || !Array.isArray(matches[0].items)) return item;
  const changes = matches[0].items.filter(change => typeof change?.field === "string" && change.field).slice(0, 20);
  if (!changes.length) return item;
  const field = change => labels[change.fieldId || change.field.toLowerCase()] || plainText(change.field).slice(0, 80);
  const fields = [...new Set(changes.map(field))];
  const summary = changes.slice(0, 3).map(change => {
    const label = field(change);
    if (["description", "summary"].includes(change.fieldId || change.field.toLowerCase())) return `${label} 수정`;
    const before = plainText(change.fromString).slice(0, 120) || "없음";
    const after = plainText(change.toString).slice(0, 120) || "없음";
    return `${label}: ${before} → ${after}`;
  }).join(" / ");
  return { ...item,
    title: `${item.actorName} 님이 ${fields.slice(0, 3).join(", ")}${fields.length > 3 ? ` 외 ${fields.length - 3}개` : ""} 항목을 변경했습니다`,
    description: `${summary}${changes.length > 3 ? ` 외 ${changes.length - 3}개` : ""}${item.subjectTitle ? ` / ${item.subjectTitle}` : ""}`,
  };
}

function createJiraNotificationDetails(request, plainText, now = Date.now) {
  const cache = new Map();
  const backoffs = new Map();
  return async (account, items) => {
    if (!account.siteCloudId || !account.siteHostname || (backoffs.get(account.id) || 0) > now()) return items;
    const keys = [...new Set(items.map(item => updateIssue(item, account.siteHostname)).filter(Boolean))];
    const fetched = new Set();
    const histories = new Map();
    for (const key of keys) {
      const identity = `${account.id}:${account.siteCloudId}:${key}`;
      const latestEvent = Math.max(...items.filter(item => updateIssue(item, account.siteHostname) === key).map(item => Date.parse(item.timestamp)));
      const cached = cache.get(identity);
      if (cached && latestEvent <= cached.at && now() - cached.at < 120000) {
        histories.set(key, cached.values);
        continue;
      }
      if (fetched.size >= 8) continue;
      fetched.add(key);
      try {
        const root = `/ex/jira/${encodeURIComponent(account.siteCloudId)}/rest/api/3/issue/${key}/changelog`;
        const read = startAt => request(account, `${root}?startAt=${startAt}&maxResults=100`, { baseUrl: "https://api.atlassian.com", timeoutMs: 3000 });
        let result = await read(0);
        if (!Array.isArray(result?.values) || !Number.isInteger(result.total) || result.total < 0) continue;
        const pageSize = Math.max(1, Math.min(100, Number.isInteger(result.maxResults) ? result.maxResults : 100));
        if (result.total > pageSize) result = await read(result.total - pageSize);
        if (!Array.isArray(result?.values)) continue;
        const values = result.values.slice(0, 100).filter(history => history && typeof history === "object").map(history => ({
          created: history.created, author: { displayName: plainText(history.author?.displayName) },
          items: (Array.isArray(history.items) ? history.items : []).slice(0, 20).filter(change => change && typeof change.field === "string").map(change => ({
            field: plainText(change.field).slice(0, 80), fieldId: change.fieldId,
            ...(["description", "summary"].includes(change.fieldId || change.field.toLowerCase()) ? {} : {
              fromString: plainText(change.fromString).slice(0, 120), toString: plainText(change.toString).slice(0, 120),
            }),
          })),
        }));
        if (cache.size >= 100) cache.delete(cache.keys().next().value);
        cache.set(identity, { at: now(), values });
        histories.set(key, values);
      } catch (cause) {
        if (!cause.status || cause.status === 429 || cause.status >= 500) {
          backoffs.set(account.id, now() + Math.max(cause.retryAfterMs || 0, 60000));
          break;
        }
        if ([401, 403, 404].includes(cause.status)) {
          if (cache.size >= 100) cache.delete(cache.keys().next().value);
          cache.set(identity, { at: now(), values: [] });
        }
        // Optional history must never discard successfully fetched notifications.
      }
    }
    return items.map(item => {
      const key = updateIssue(item, account.siteHostname);
      return histories.has(key) ? describeUpdate(item, histories.get(key), plainText) : item;
    });
  };
}

module.exports = { createJiraNotificationDetails, describeUpdate, updateIssue };
