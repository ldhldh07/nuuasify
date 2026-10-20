export const RELATIONSHIP_LABELS = { assignee: "담당자", reporter: "보고자", reference: "참조자", watcher: "지켜보는 중" };
function jiraReference(value) {
  try {
    const url = new URL(value);
    const key = url.pathname.match(/^\/browse\/([A-Z][A-Z0-9_]*-\d+)\/?$/i)?.[1]?.toUpperCase();
    return url.protocol === "https:" && !url.username && !url.password && key
      ? { id: `${url.origin}:${key}`, key, url: `${url.origin}/browse/${key}`, origin: url.origin } : null;
  } catch { return null; }
}
export function reviewAction(mr) {
  if (["merged", "closed"].includes(mr.state) || !mr.reviewerAssigned || mr.draft || ["reviewed", "approved", "requested_changes"].includes(mr.reviewState)) return null;
  return { kind: "review", label: mr.reviewState === "unreviewed" ? "리뷰 대기" : "리뷰 지정 · 상태 미확인" };
}
function attachMergeRequest(card, mr) {
  const index = card.mergeRequests.findIndex(item => mr.url ? item.url === mr.url : item.accountId === mr.accountId && item.id === mr.id);
  if (index < 0) card.mergeRequests.push({ ...mr, source: mr.source || "ticket-key" });
  else card.mergeRequests[index] = { ...card.mergeRequests[index], ...mr, source: card.mergeRequests[index].source || mr.source || "ticket-key" };
}
export function buildWorkboard(work, notifications = [], { mode = "mine", query = "" } = {}) {
  const cards = new Map();
  const ensure = reference => {
    if (!cards.has(reference.id)) cards.set(reference.id, { ...reference, title: reference.key,
      issue: null, notifications: [], mergeRequests: [], actions: [], relationships: [], updatedAt: "" });
    return cards.get(reference.id);
  };
  for (const account of work.accounts || []) for (const issue of account.issues || []) {
    const reference = jiraReference(issue.url);
    if (!reference) continue;
    const card = ensure(reference);
    card.issue = issue; card.title = issue.title; card.updatedAt = issue.updatedAt;
    for (const [kind, present] of [["assignee", issue.assignedToMe], ["reporter", issue.reportedByMe], ["reference", issue.referencedByMe], ["watcher", issue.watching]]) {
      if (present && !card.relationships.includes(kind)) card.relationships.push(kind);
    }
    for (const link of issue.mergeRequestLinks || []) attachMergeRequest(card, { ...link, id: link.url, title: `MR !${link.iid}`, state: "unknown", metadataKnown: false });
    if (issue.assignedToMe && issue.statusCategory !== "done" && !card.actions.some(a => a.kind === "assigned")) {
      card.actions.push({ kind: "assigned", label: "내 담당 업무" });
    }
  }
  for (const item of notifications) {
    if (item.product !== "jira") continue;
    const reference = jiraReference(item.url);
    if (!reference) continue;
    const card = ensure(reference);
    card.notifications.push(item);
    if (!card.issue) card.title = item.subjectTitle || item.title || reference.key;
    if (!item.read && /mention/i.test(`${item.eventType || ""} ${item.category || ""}`)
      && !card.actions.some(a => a.kind === "mention")) card.actions.push({ kind: "mention", label: "미읽은 멘션" });
    if ((Date.parse(item.timestamp) || 0) > (Date.parse(card.updatedAt) || 0)) card.updatedAt = item.timestamp;
  }
  const origins = new Set([...cards.values()].map(card => card.origin));
  for (const account of work.accounts || []) for (const mr of account.mergeRequests || []) {
    const matches = [...cards.values()].filter(card => mr.linkedIssues?.includes(card.url)
      || card.mergeRequests.some(link => link.url && link.url === mr.url)
      || (origins.size === 1 && mr.linkedKeys?.includes(card.key)));
    const action = reviewAction(mr);
    if (!matches.length) {
      const id = `mr:${mr.accountId}:${mr.id}`;
      cards.set(id, { id, key: "", title: mr.title, issue: null, notifications: [], mergeRequests: [mr], actions: action ? [action] : [], relationships: [], updatedAt: mr.updatedAt });
    } else for (const card of matches) {
      attachMergeRequest(card, mr);
      if (action && !card.actions.some(a => a.kind === "review")) card.actions.push(action);
      if ((Date.parse(mr.updatedAt) || 0) > (Date.parse(card.updatedAt) || 0)) card.updatedAt = mr.updatedAt;
    }
  }
  const all = [...cards.values()].map(card => ({ ...card,
    followUp: card.issue?.assignedToMe && ["new", "indeterminate"].includes(card.issue.statusCategory) && card.mergeRequests.length
      && card.mergeRequests.every(mr => mr.state === "merged")
      ? { kind: "jira-status-check", label: "병합 후 Jira 상태 확인", url: card.url } : null,
    unread: card.notifications.filter(item => !item.read).length,
    notifications: [...card.notifications].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)),
  })).sort((a, b) => Number(Boolean(b.actions.length)) - Number(Boolean(a.actions.length)) || (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
  const normalized = query.trim().toLowerCase();
  const hasWork = card => card.actions.some(action => action.kind !== "review");
  const hasReview = card => card.actions.some(action => action.kind === "review");
  const visible = all.filter(card => mode === "mine" ? hasWork(card) : mode === "reviews" ? hasReview(card) : true)
    .map(card => mode === "reviews" ? { ...card, mergeRequests: card.mergeRequests.filter(reviewAction), actions: card.actions.filter(action => action.kind === "review") } : card);
  return { total: all.length, mine: all.filter(hasWork).length, reviews: all.filter(hasReview).length,
    cards: visible.filter(card => !normalized ||
      [card.key, card.title, card.issue?.parent?.key, card.issue?.parent?.title, card.issue?.assignee, ...card.relationships.map(kind => RELATIONSHIP_LABELS[kind]), ...card.mergeRequests.flatMap(mr => [mr.title, mr.project])].join(" ").toLowerCase().includes(normalized)),
  };
}
