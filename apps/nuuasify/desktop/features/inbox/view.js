import { icon } from "../../shared/ui/icons.js";
import { PRODUCTS } from "../../shared/products.js";
import { escapeHtml as html } from "../../shared/format.js";
import { skeletonList } from "../../shared/ui/loading.js";
import { productIcon } from "../../shared/ui/product-icon.js";

function emptyState(title, description) {
  return `<div class="empty"><div>${icon("check")}<strong>${html(title)}</strong><p>${html(description)}</p></div></div>`;
}
function welcome() {
  return `<section class="welcome"><div class="welcome-symbol">${icon("logo")}</div><h2>업무 알림, 한곳에서.</h2><p>Jira와 Confluence, GitLab의 새 소식을<br>작은 메뉴바 인박스에 모아보세요.</p><button class="primary" data-action="connect">계정 연결하기</button><button class="text-button" data-action="demo">샘플 알림으로 둘러보기 ${icon("arrow")}</button><div class="welcome-products"><span>Jira</span><span>Confluence</span><span>GitLab</span></div></section>`;
}
function notificationRow(card) {
  const linkTag = card.url ? "a" : "button";
  return `<article class="notification ${card.read ? "read" : ""} ${card.isFocused ? "keyboard-focus" : ""}" data-item-id="${html(card.id)}" data-account-id="${html(card.accountId)}">
    ${productIcon(card.product)}<${linkTag} ${card.url ? `href="${html(card.url)}"` : ""} ${card.label ? `title="${html(card.label)}"` : ""} class="open-notification" data-open="${html(card.id)}" data-account="${html(card.accountId)}"><span class="notification-title">${card.eventLabel ? `<span class="notification-event" title="${html(card.eventType || "종류 정보 없음")}">${html(card.eventLabel)}</span> ` : ""}${html(card.title)}</span><span class="notification-description">${html(card.description)}</span>${card.originalUrl ? '<span class="notification-destination">최근 수정 보기</span>' : ""}</${linkTag}>
    <div class="notification-right"><time datetime="${html(card.timestamp)}">${html(card.timeLabel)}</time>${card.originalUrl ? `<a class="notification-original" href="${html(card.originalUrl)}" data-open="${html(card.id)}" data-account="${html(card.accountId)}" data-open-original="true" aria-label="${html(card.title)}, 원문 보기">원문 보기</a>` : ""}<button class="read-button" data-read="${html(card.id)}" data-account="${html(card.accountId)}" ${card.canReopen ? "" : "disabled"} aria-label="${card.canReopen ? (card.read ? "읽지 않음으로 표시" : "읽음으로 표시") : "GitLab 완료 항목"}" title="${card.canReopen ? (card.read ? "읽지 않음으로 되돌리기" : "읽음 처리") : "GitLab에서 완료한 항목이에요"}">${icon(card.read ? card.canReopen ? "undo" : "check" : "mark-read")}</button></div></article>`;
}
function bundleRow(card) {
  const childrenId = `bundle-${encodeURIComponent(card.accountId)}-${encodeURIComponent(card.id)}`;
  return `<section class="comment-bundle"><article class="notification bundle-summary ${card.read ? "read" : ""} ${card.isFocused ? "keyboard-focus" : ""}" data-item-id="${html(card.id)}" data-account-id="${html(card.accountId)}">
    ${productIcon(card.product)}<button class="open-notification" data-bundle="${html(card.id)}" data-account="${html(card.accountId)}" aria-expanded="${card.isExpanded}" aria-controls="${html(childrenId)}" title="${html(card.tooltip)}"><span class="notification-title bundle-title">${html(card.title)}${icon("chevron")}</span><span class="notification-description" title="${html(card.description)}">${html(card.description)}</span><span class="bundle-note">${card.unreadCount ? `읽지 않음 ${card.unreadCount}개` : "모두 읽음"}</span></button>
    <div class="notification-right"><time datetime="${html(card.timestamp)}">${html(card.timeLabel)}</time><button class="read-button" data-bundle-read="${html(card.id)}" data-account="${html(card.accountId)}" aria-label="묶음 ${card.items.length}개 모두 ${card.read ? "읽지 않음" : "읽음"}으로 표시" title="${card.read ? "묶음 전체 읽지 않음으로 되돌리기" : "묶음 전체 읽음 처리"}">${icon(card.read ? "undo" : "mark-read")}</button></div></article>
    <div id="${html(childrenId)}" class="bundle-children" ${card.isExpanded ? "" : "hidden"}>${card.items.map(notificationRow).join("")}</div></section>`;
}
function groupView(group) {
  const contentId = `notifications-${group.product}`;
  return `<section class="product-group"><button class="product-header ${group.collapsed ? "collapsed" : ""}" data-group="${html(group.key)}" aria-expanded="${!group.collapsed}" aria-controls="${contentId}">${productIcon(group.product)}<span>${PRODUCTS[group.product]?.name || html(group.product)}</span><span class="group-count">${group.notificationCount}</span>${icon("chevron")}</button><div id="${contentId}" ${group.collapsed ? "hidden" : ""}>${group.accounts.map(account =>
    `<section class="account-group">${group.multipleAccounts ? `<div class="account-header"><span class="account-name">${html(account.name)}</span>${account.host ? `<span class="account-host">${html(account.host)}</span>` : ""}</div>` : ""}${account.rows.map(card => card.kind === "bundle" ? bundleRow(card) : notificationRow(card)).join("")}</section>`
  ).join("")}</div></section>`;
}
export function renderInbox(model) {
  const alerts = model.accountAlerts.map(account => `${account.error ? `<p class="error-message" role="alert">${html(account.label)}, ${html(account.error)}</p>` : ""}`).join("");
  if (model.status === "welcome") return welcome();
  const screens = {
    loading: () => skeletonList("inbox", "알림을 가져오고 있어요"),
    ready: () => model.groups.map(groupView).join(""),
    error: () => "",
    empty: () => emptyState(model.hasFilter ? "일치하는 알림이 없어요" : "모두 확인했어요", model.hasFilter ? "검색어나 제품 필터를 바꿔보세요." : "새 알림이 오면 여기에 모아둘게요."),
  };
  const content = screens[model.status]();
  const older = (model.olderAccounts || []).map(account => `<div class="inbox-older" aria-busy="${account.loading}">
    ${account.error ? `<p role="alert">${html(account.error)}</p>` : ""}
    <button data-older-account="${html(account.id)}" ${account.loading ? "disabled" : ""}>${account.loading ? "불러오는 중…" : account.error ? "이전 알림 다시 불러오기" : "이전 알림 더 보기"}</button>
    <span>${html(account.label)}</span></div>`).join("");
  return `${model.isDemo ? '<div class="demo-notice">샘플 알림이에요. 실제 서비스에 연결되어 있지 않습니다.</div>' : ""}${alerts}${content}${older}`;
}
