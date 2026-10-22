import { orderMyWork } from "./work-order.js";
import { reviewAction, mergeRequestRelationship } from "./merge-request-policy.js";
import { ticketRoles } from "./ticket-roles.js";
import { workFollowUp } from "./work-follow-up.js";

export const RELATIONSHIP_LABELS = { assignee: "담당자", reporter: "보고자", reference: "참조자", watcher: "지켜보는 중" };

function jiraReference(value) {
  try {
    const url = new URL(value);
    const key = url.pathname.match(/^\/browse\/([A-Z][A-Z0-9_]*-\d+)\/?$/i)?.[1]?.toUpperCase();
    return url.protocol === "https:" && !url.username && !url.password && key
      ? { id: `${url.origin}:${key}`, key, url: `${url.origin}/browse/${key}`, origin: url.origin } : null;
  } catch { return null; }
}
const timestamp = value => Date.parse(value) || 0;
const latestDate = (current, incoming) => timestamp(incoming) > timestamp(current) ? incoming : current;
const addAction = (actions, action) => action && !actions.some(existing => existing.kind === action.kind) ? [...actions, action] : actions;
const emptyTicket = reference => ({ ...reference, title: reference.key, issue: null,
  notifications: [], mergeRequests: [], actions: [], relationships: [], updatedAt: "" });

function mergeRequestInto(mergeRequests, incoming) {
  const matches = existing => incoming.url ? existing.url === incoming.url : existing.accountId === incoming.accountId && existing.id === incoming.id;
  return mergeRequests.some(matches)
    ? mergeRequests.map(existing => matches(existing) ? { ...existing, ...incoming, source: existing.source || incoming.source || "ticket-key" } : existing)
    : [...mergeRequests, { ...incoming, source: incoming.source || "ticket-key" }];
}
function withIssue(cards, issue) {
  const reference = jiraReference(issue.url);
  if (!reference) return cards;
  const card = cards[reference.id] || emptyTicket(reference);
  const links = (issue.mergeRequestLinks || []).map(link => ({ ...link, id: link.url, title: `MR !${link.iid}`, state: "unknown", metadataKnown: false }));
  const action = issue.assignedToMe && issue.statusCategory !== "done" ? { kind: "assigned", label: "내 담당 업무" } : null;
  return { ...cards, [reference.id]: { ...card, issue, title: issue.title, updatedAt: issue.updatedAt,
    relationships: [...new Set([...card.relationships, ...ticketRoles(issue)])],
    mergeRequests: links.reduce(mergeRequestInto, card.mergeRequests), actions: addAction(card.actions, action),
  } };
}
function withNotification(cards, notification) {
  const reference = notification.product === "jira" ? jiraReference(notification.url) : null;
  if (!reference) return cards;
  const card = cards[reference.id] || emptyTicket(reference);
  const action = !notification.read && /mention/i.test(`${notification.eventType || ""} ${notification.category || ""}`)
    ? { kind: "mention", label: "미읽은 멘션" } : null;
  return { ...cards, [reference.id]: { ...card,
    notifications: [...card.notifications, notification], actions: addAction(card.actions, action),
    title: card.issue ? card.title : notification.subjectTitle || notification.title || reference.key,
    updatedAt: latestDate(card.updatedAt, notification.timestamp),
  } };
}
function withMergeRequest(cards, mr, hasSingleOrigin) {
  const matches = Object.values(cards).filter(card => mr.linkedIssues?.includes(card.url)
    || card.mergeRequests.some(link => link.url && link.url === mr.url)
    || (hasSingleOrigin && mr.linkedKeys?.includes(card.key)));
  const action = reviewAction(mr);
  if (!matches.length) {
    const id = `mr:${mr.accountId}:${mr.id}`;
    return { ...cards, [id]: { id, key: "", title: mr.title, issue: null, notifications: [],
      mergeRequests: [mr], actions: action ? [action] : [], relationships: [], updatedAt: mr.updatedAt } };
  }
  return { ...cards, ...Object.fromEntries(matches.map(card => [card.id, { ...card,
    mergeRequests: mergeRequestInto(card.mergeRequests, mr), actions: addAction(card.actions, action),
    updatedAt: latestDate(card.updatedAt, mr.updatedAt),
  }])) };
}
function ticketSummary(card) {
  const mergeRequests = card.mergeRequests.map(mr => ({ ...mr, relationship: mergeRequestRelationship(mr, card.key) }))
    .toSorted((a, b) => Number(b.relationship === "work") - Number(a.relationship === "work"));
  return { ...card, mergeRequests, followUp: workFollowUp(card.issue, mergeRequests, card.url),
    unread: card.notifications.filter(item => !item.read).length,
    notifications: card.notifications.toSorted((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)),
  };
}
const hasWork = card => card.actions.some(action => action.kind !== "review");
const hasReview = card => card.actions.some(action => action.kind === "review");
const reviewCard = card => ({ ...card, mergeRequests: card.mergeRequests.filter(reviewAction), actions: card.actions.filter(action => action.kind === "review") });
const matchesSearch = query => card => !query || [card.key, card.title, card.issue?.parent?.key, card.issue?.parent?.title,
  card.issue?.assignee, ...card.relationships.map(kind => RELATIONSHIP_LABELS[kind]), ...card.mergeRequests.flatMap(mr => [mr.title, mr.project])]
  .join(" ").toLowerCase().includes(query);

export function buildWorkboard(work, notifications = [], { mode = "mine", query = "" } = {}) {
  const accounts = work.accounts || [];
  const assignedTickets = accounts.flatMap(account => account.issues || []).reduce(withIssue, {});
  const notifiedTickets = notifications.reduce(withNotification, assignedTickets);
  const hasSingleOrigin = new Set(Object.values(notifiedTickets).map(card => card.origin)).size === 1;
  const connectedTickets = accounts.flatMap(account => account.mergeRequests || [])
    .reduce((cards, mr) => withMergeRequest(cards, mr, hasSingleOrigin), notifiedTickets);
  const all = Object.values(connectedTickets).map(ticketSummary)
    .toSorted((a, b) => Number(Boolean(b.actions.length)) - Number(Boolean(a.actions.length)) || timestamp(b.updatedAt) - timestamp(a.updatedAt));
  const visible = all.filter(card => mode === "mine" ? hasWork(card) : mode === "reviews" ? hasReview(card) : true)
    .map(card => mode === "reviews" ? reviewCard(card) : card);
  return { total: all.length, mine: all.filter(hasWork).length, reviews: all.filter(hasReview).length,
    cards: (mode === "mine" ? orderMyWork(visible) : visible).filter(matchesSearch(query.trim().toLowerCase())),
  };
}
