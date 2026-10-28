import { workGroup } from './work-order.js';

/** Presentation hierarchy over already-filtered, ordered cards. Never changes ticket membership. */
export function groupAssignedWork(cards, { mode = 'mine', query = '' } = {}) {
  const flat = () => cards.map(card => ({ card, children: [] }));
  if (mode !== 'mine' || query.trim()) return flat();
  const byUrl = new Map(cards.filter(card => card.url).map(card => [card.url, card]));
  const parentOf = card => {
    const parent = byUrl.get(card.issue?.parent?.url);
    return parent && parent.id !== card.id && card.issue?.assignedToMe && parent.issue?.assignedToMe
      && card.issue.accountId && card.issue.accountId === parent.issue.accountId
      && workGroup(card) !== 'other' && workGroup(card) === workGroup(parent) ? parent : null;
  };
  const hasCycle = (card, seen = new Set()) => {
    if (seen.has(card.id)) return true;
    const parent = parentOf(card);
    return parent ? hasCycle(parent, new Set([...seen, card.id])) : false;
  };
  const relations = new Map(cards.map(card => [card.id, hasCycle(card) ? null : parentOf(card)?.id || null]));
  const childrenOf = card => cards.filter(child => relations.get(child.id) === card.id);
  const node = card => ({ card, children: childrenOf(card).map(node) });
  const rank = new Map(cards.map((card, index) => [card.id, index]));
  const firstRank = entry => Math.min(rank.get(entry.card.id), ...entry.children.map(firstRank));
  return cards.filter(card => !relations.get(card.id)).map(node).toSorted((a, b) => firstRank(a) - firstRank(b));
}
