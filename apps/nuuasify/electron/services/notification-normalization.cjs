"use strict";

function plainText(value) {
  return String(value || "")
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function normalizeAtlassianNotification(accountId, item) {
  if (!item?.notificationId) return null;
  const content = item.content || {};
  const url = content.entity?.url || content.url || "";
  const product = /confluence|wiki/i.test(`${content.type} ${url}`)
    ? "confluence"
    : /bitbucket/i.test(`${content.type} ${url}`) ? "bitbucket" : "jira";
  const actorName = plainText(content.actor?.displayName);
  const message = plainText(content.message || content.entity?.title || "새 알림");
  const title = content.message && actorName && message.startsWith(actorName)
    ? actorName + message.slice(actorName.length).replace(/^[ \t]+(?=님)/, "") : message;
  return {
    id: String(item.notificationId), accountId, product,
    actorName,
    actorId: String(content.actor?.ari || "").match(/^ari:cloud:identity::user\/(.+)$/)?.[1] || "",
    eventType: String(content.type || ""), category: String(item.category || ""),
    subjectTitle: plainText(content.entity?.title),
    title,
    description: plainText([content.actor?.displayName, content.path?.title, content.entity?.title]
      .filter(Boolean).join(", ")),
    url, timestamp: item.timestamp,
    read: String(item.readState).toLowerCase() === "read",
  };
}

function normalizeGitlabNotification(accountId, row) {
  return {
    id: String(row.id), accountId, product: "gitlab",
    eventType: String(row.action_name || ""),
    actorName: String(row.author?.name || ""),
    actorId: row.author?.id == null ? "" : String(row.author.id),
    title: plainText(row.target?.title || row.body || "새 할 일"),
    description: plainText([row.project?.name_with_namespace, row.author?.name].filter(Boolean).join(", ")),
    url: row.target_url || "", timestamp: row.created_at,
    read: row.state === "done",
  };
}

module.exports = { plainText, normalizeAtlassianNotification, normalizeGitlabNotification };
