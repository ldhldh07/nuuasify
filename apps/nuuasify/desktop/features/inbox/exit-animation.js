const BLOCKS = ".product-group, .account-group, .comment-bundle, .notification:not(.bundle-summary), .inbox-older";
const EXIT_DURATION = 160;
const SLIDE_DURATION = 200;
const EASING = "cubic-bezier(0.2, 0.8, 0.2, 1)";

const rowKey = row => `${row.dataset.accountId}:${row.dataset.itemId}`;

/** 묶음 id는 첫 번째 멤버 id로 만들므로 그 멤버의 읽음 여부로 묶음 전체를 판단한다. */
export const bundleMemberKey = key => key.replace(/:bundle:/, ":");

function blockKey(element) {
  if (element.matches(".product-group")) return `group:${element.querySelector(":scope > .product-header").dataset.group}`;
  if (element.matches(".account-group")) return `${blockKey(element.closest(".product-group"))}:account:${[...element.parentElement.children].indexOf(element)}`;
  if (element.matches(".comment-bundle")) return `bundle:${rowKey(element.querySelector(":scope > .notification"))}`;
  if (element.matches(".inbox-older")) return `older:${element.querySelector("[data-older-account]").dataset.olderAccount}`;
  return `row:${rowKey(element)}`;
}

/** 직전 렌더에서 미읽음이었다가 지금 읽음이 된 행만 퇴장시킨다. 검색이나 필터로 빠진 행은 애니메이션 없이 사라진다. */
export function isMarkedRead({ kind, key, wasUnread }, readKeys) {
  if (!wasUnread) return false;
  return readKeys.has(kind === "bundle" ? bundleMemberKey(key) : key);
}

function describe(element) {
  if (element.matches(".comment-bundle")) {
    const summary = element.querySelector(":scope > .notification");
    return { kind: "bundle", key: rowKey(summary), wasUnread: !summary.classList.contains("read") };
  }
  if (element.matches(".notification")) return { kind: "row", key: rowKey(element), wasUnread: !element.classList.contains("read") };
  return null;
}

export function captureInboxLayout(content) {
  const window = content.ownerDocument.defaultView;
  const blocks = new Map();
  for (const element of content.querySelectorAll(BLOCKS)) {
    const rect = element.getBoundingClientRect();
    if (!rect.height) continue;
    const row = describe(element);
    // 복제본은 레이어로 옮겨져 .bundle-children 같은 상위 선택자 스타일을 받지 못한다.
    // 배경은 반투명 틴트라서 불투명한 캔버스 위에 겹쳐야 아래에서 올라오는 행이 비치지 않는다.
    const style = row?.wasUnread ? window.getComputedStyle(element) : null;
    blocks.set(blockKey(element), { element, rect, row,
      paint: style && { backgroundImage: `linear-gradient(${style.backgroundColor}, ${style.backgroundColor})`, boxShadow: style.boxShadow, paddingLeft: style.paddingLeft } });
  }
  return { viewport: content.getBoundingClientRect(), blocks };
}

function exitLayer(content) {
  const host = content.parentElement;
  let layer = host.querySelector(":scope > .exit-layer");
  if (!layer) {
    layer = content.ownerDocument.createElement("div");
    layer.className = "exit-layer";
    layer.setAttribute("aria-hidden", "true");
    host.append(layer);
  }
  return layer;
}

export function clearInboxExits(content) {
  const layer = content.parentElement.querySelector(":scope > .exit-layer");
  if (!layer) return;
  for (const animation of layer.getAnimations({ subtree: true })) animation.cancel();
  layer.remove();
}

function playGhost(layer, { element, rect, paint }) {
  const ghost = element.cloneNode(true);
  for (const node of [ghost, ...ghost.querySelectorAll("[id]")]) node.removeAttribute("id");
  ghost.inert = true;
  ghost.classList.add("exit-ghost");
  const origin = layer.getBoundingClientRect();
  Object.assign(ghost.style, { top: `${rect.top - origin.top}px`, left: `${rect.left - origin.left}px`, width: `${rect.width}px`, height: `${rect.height}px` }, paint || {});
  layer.append(ghost);
  ghost.animate(
    [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateX(16px)" }],
    { duration: EXIT_DURATION, easing: "ease-in", fill: "forwards" },
  ).finished.then(() => ghost.remove(), () => ghost.remove());
}

/** 읽음 처리된 행은 원래 자리에서 흐려지고, 아래 행들이 그 자리로 올라온다. */
export function animateInboxExits(content, previous, readKeys) {
  const document = content.ownerDocument;
  if (!previous || document.defaultView.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const current = new Map([...content.querySelectorAll(BLOCKS)].map(element => [blockKey(element), element]));
  const removed = [...previous.blocks].filter(([key]) => !current.has(key)).map(([, block]) => block);
  const isLeaving = block => block.row ? isMarkedRead(block.row, readKeys)
    : removed.some(other => other.row && block.element.contains(other.element) && isMarkedRead(other.row, readKeys));
  const leaving = removed.filter(block => isLeaving(block)
    && block.rect.bottom > previous.viewport.top && block.rect.top < previous.viewport.bottom);
  if (!leaving.length) return;
  const layer = exitLayer(content);
  for (const block of leaving) {
    if (!leaving.some(other => other !== block && other.element.contains(block.element))) playGhost(layer, block);
  }
  const deltas = new Map();
  for (const [key, element] of current) {
    const before = previous.blocks.get(key);
    if (!before) continue;
    const delta = before.rect.top - element.getBoundingClientRect().top;
    deltas.set(element, delta);
    let ancestor = element.parentElement;
    while (ancestor && ancestor !== content && !deltas.has(ancestor)) ancestor = ancestor.parentElement;
    // 상위 블록도 같은 곡선으로 움직이므로 그만큼을 빼야 화면상 이동량이 delta가 된다.
    const own = delta - (deltas.get(ancestor) ?? 0);
    // 복제본이 다 사라진 뒤에 올라와야 반투명한 복제본과 글자가 겹쳐 보이지 않는다.
    if (Math.abs(own) >= 1) element.animate([{ transform: `translateY(${own}px)` }, { transform: "none" }],
      { duration: SLIDE_DURATION, delay: EXIT_DURATION, easing: EASING, fill: "backwards" });
  }
}
