import { escapeHtml as html } from "./inbox-model.js";

export function skeletonCount() {
  return '<span class="skeleton skeleton-count" aria-hidden="true"></span>';
}
export function skeletonList(kind, label) {
  const card = kind === "work"
    ? '<div class="skeleton-card"><div class="skeleton-heading"><span class="skeleton skeleton-key"></span><span class="skeleton skeleton-badge"></span></div><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-subtitle"></span><span class="skeleton skeleton-meta"></span><div class="skeleton-actions"><span class="skeleton skeleton-button"></span><span class="skeleton skeleton-button"></span></div></div>'
    : '<div class="skeleton-notification"><span class="skeleton skeleton-avatar"></span><div class="skeleton-notification-lines"><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-subtitle"></span></div><span class="skeleton skeleton-time"></span></div>';
  return `<div class="loading-skeleton loading-skeleton--${kind}" role="status" aria-label="${html(label)}"><span class="sr-only">${html(label)}</span><div aria-hidden="true">${card.repeat(kind === "work" ? 2 : 3)}</div></div>`;
}
