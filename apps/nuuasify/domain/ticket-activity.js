const hasTimestamp = event => Boolean(event.timestamp) && Number.isFinite(Date.parse(event.timestamp));
const sourceIdentity = event => event.id;
function statusEvents(card, changes) {
  return (changes?.items || []).map(change => ({
    id: `status:${card.id}:${change.id}`, kind: "status", product: "jira", label: "상태 변경",
    title: `${change.from || "상태 미지정"} → ${change.to || "상태 미지정"}`, actorName: change.authorName || "",
    timestamp: change.timestamp, url: card.url,
  }));
}
function mergeRequestEvents(card) {
  return (card.mergeRequests || [])
    .filter(mr => mr.metadataKnown !== false && (!card.key || mr.relationship === "work"))
    .flatMap(mr => [
      ["mr-created", "MR 생성", mr.createdAt, mr.authorName],
      ["mr-merged", "MR 병합", mr.mergedAt, mr.mergedByName],
      ["mr-closed", "MR 닫힘", mr.closedAt, mr.closedByName],
    ].filter(([, , timestamp]) => timestamp).map(([kind, label, timestamp, actorName]) => ({
      id: `${kind}:${mr.url || `${mr.accountId}:${mr.id}`}`, kind, product: "gitlab", label, relationship: mr.relationship,
      title: `${mr.project || "GitLab"} !${mr.iid} · ${mr.title}`, actorName: actorName || "", timestamp, url: mr.url,
    })));
}
// Only source timestamps represent history; current state/updatedAt never invents an event.
export function buildTicketTimeline(card, { changes } = {}) {
  const candidates = [...statusEvents(card, changes), ...mergeRequestEvents(card)];
  const dated = candidates.filter(hasTimestamp);
  const firstByIdentity = Object.groupBy(dated, sourceIdentity);
  const items = Object.values(firstByIdentity).map(events => events[0])
    .toSorted((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp) || a.id.localeCompare(b.id));
  return { items: items.slice(0, 200), total: items.length, truncated: items.length > 200,
    undated: candidates.filter(event => !hasTimestamp(event)).length };
}
