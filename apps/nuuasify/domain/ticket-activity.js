// Only source timestamps represent history; current state/updatedAt never invents an event.
export function buildTicketTimeline(card, { changes } = {}) {
  const events = new Map();
  let undated = 0;
  const add = event => {
    if (!event.timestamp || !Number.isFinite(Date.parse(event.timestamp))) { undated++; return; }
    if (!events.has(event.id)) events.set(event.id, event);
  };
  for (const change of changes?.items || []) add({ id: `status:${card.id}:${change.id}`, kind: "status", product: "jira", label: "상태 변경",
    title: `${change.from || "상태 미지정"} → ${change.to || "상태 미지정"}`, actorName: change.authorName || "",
    timestamp: change.timestamp, url: card.url });
  for (const mr of card.mergeRequests || []) {
    if (mr.metadataKnown === false || (card.key && mr.relationship !== "work")) continue;
    for (const [kind, label, timestamp, actorName] of [
      ["mr-created", "MR 생성", mr.createdAt, mr.authorName],
      ["mr-merged", "MR 병합", mr.mergedAt, mr.mergedByName],
      ["mr-closed", "MR 닫힘", mr.closedAt, mr.closedByName],
    ]) {
      if (!timestamp) continue;
      add({ id: `${kind}:${mr.url || `${mr.accountId}:${mr.id}`}`, kind, product: "gitlab", label, relationship:mr.relationship,
        title: `${mr.project || "GitLab"} !${mr.iid} · ${mr.title}`, actorName: actorName || "", timestamp, url: mr.url });
    }
  }
  const items = [...events.values()].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp) || a.id.localeCompare(b.id));
  return { items: items.slice(0, 200), total: items.length, truncated: items.length > 200, undated };
}
