import { escapeHtml as html } from "../format.js";
import { skeletonCount } from "./loading.js";

export function renderSegmentedControl({ name, label, value, options, className = "", isBusy = false, isDisabled = false }) {
  const selectedIndex = Math.max(0, options.findIndex(option => option.value === value));
  return `<div class="segmented-control ${html(className)}" data-segmented-control="${html(name)}" role="group" aria-label="${html(label)}" aria-busy="${isBusy}" style="--segment-count:${options.length};--segment-index:${selectedIndex}"><span class="segmented-indicator" aria-hidden="true"></span>${options.map(option =>
    `<button${option.id ? ` id="${html(option.id)}"` : ""} data-segment-value="${html(option.value)}" aria-pressed="${option.value === value}" ${isDisabled ? "disabled" : ""}>${html(option.label)}${option.isCountLoading ? skeletonCount() : option.count !== undefined ? `<span>${html(option.count)}</span>` : ""}</button>`
  ).join("")}</div>`;
}

export function captureSelectionPositions(document) {
  const positions = new Map();
  for (const control of document.querySelectorAll("[data-segmented-control]")) {
    if (!control.getClientRects().length) continue;
    const indicator = control.querySelector(".segmented-indicator");
    positions.set(control.dataset.segmentedControl, control.ownerDocument.defaultView.getComputedStyle(indicator).transform);
  }
  return positions;
}

export function animateSelectionChanges(document, previousPositions) {
  if (document.defaultView.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  for (const control of document.querySelectorAll("[data-segmented-control]")) {
    if (!control.getClientRects().length) continue;
    const previousTransform = previousPositions.get(control.dataset.segmentedControl);
    if (!previousTransform) continue;
    const indicator = control.querySelector(".segmented-indicator");
    const transform = document.defaultView.getComputedStyle(indicator).transform;
    if (previousTransform !== transform) indicator.animate(
      [{ transform: previousTransform }, { transform }],
      { duration: 180, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
    );
  }
}

/** Arrow keys move and select within the group; Tab keeps normal button semantics. */
export function handleSegmentedKeydown(event) {
  const current = event.target.closest("[data-segment-value]");
  if (!current || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return false;
  const buttons = [...current.closest("[data-segmented-control]").querySelectorAll("button:not(:disabled)")];
  const index = buttons.indexOf(current);
  const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
  event.preventDefault();
  buttons[nextIndex].focus();
  buttons[nextIndex].click();
  return true;
}
