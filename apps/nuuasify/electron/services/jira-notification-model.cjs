"use strict";

const FIELD_LABELS = { status: "상태", assignee: "담당자", reporter: "보고자", summary: "제목", description: "설명", attachment: "첨부파일", priority: "우선순위", resolution: "해결 상태", labels: "레이블" };

function jiraUpdateIssueKey(item, hostname) {
  if (item.product !== "jira" || !item.actorName ||
    !/(?:을|를) 업데이트했습니다$|updated (?:a |the )?(?:issue|work item|story|task|bug|epic)$/i.test(item.title || "") ||
    /(?:댓글|코멘트)(?:을|를) 업데이트했습니다$|updated (?:a |the )?comment$/i.test(item.title || "") ||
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
  const field = change => FIELD_LABELS[change.fieldId || change.field.toLowerCase()] || plainText(change.field).slice(0, 80);
  const fields = [...new Set(changes.map(field))];
  const summary = changes.slice(0, 3).map(change => {
    const label = field(change);
    if (isBodyChange(change)) return `${label} 수정`;
    const before = plainText(change.fromString).slice(0, 120) || "없음";
    const after = plainText(change.toString).slice(0, 120) || "없음";
    return `${label}: ${before} → ${after}`;
  }).join(" / ");
  return { ...item,
    title: `${item.actorName}님이 ${fields.slice(0, 3).join(", ")}${fields.length > 3 ? ` 외 ${fields.length - 3}개` : ""} 항목을 변경했습니다`,
    description: `${summary}${changes.length > 3 ? ` 외 ${changes.length - 3}개` : ""}${item.subjectTitle ? ` / ${item.subjectTitle}` : ""}`,
  };
}

function isBodyChange(change) {
  return ["description", "summary"].includes(change.fieldId || change.field.toLowerCase());
}

function updatesByIssue(items, hostname) {
  const groups = new Map();
  for (const item of items) {
    const key = jiraUpdateIssueKey(item, hostname);
    if (!key) continue;
    const group = groups.get(key) || { items: [], latestEventAt: -Infinity };
    group.items.push(item);
    group.latestEventAt = Math.max(group.latestEventAt, Date.parse(item.timestamp));
    groups.set(key, group);
  }
  return groups;
}

function normalizeHistories(histories, plainText) {
  return histories.slice(0, 100).filter(history => history && typeof history === "object").map(history => ({
    created: history.created,
    author: { displayName: plainText(history.author?.displayName) },
    items: (Array.isArray(history.items) ? history.items : []).slice(0, 20)
      .filter(change => change && typeof change.field === "string")
      .map(change => ({
        field: plainText(change.field).slice(0, 80),
        fieldId: change.fieldId,
        ...(isBodyChange(change) ? {} : {
          fromString: plainText(change.fromString).slice(0, 120),
          toString: plainText(change.toString).slice(0, 120),
        }),
      })),
  }));
}

module.exports = { jiraUpdateIssueKey, updatesByIssue, normalizeHistories, describeUpdate };
