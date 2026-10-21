import { escapeHtml as html, timeAgo } from "./inbox-model.js";
import { buildWorkboard, RELATIONSHIP_LABELS } from "./work-model.js";
import { skeletonCount, skeletonList } from "./loading-view.js";
import { icon } from "./icons.js";

const pipelineLabels = { success: "빌드 성공", failed: "빌드 실패", running: "빌드 중", pending: "빌드 대기", canceled: "빌드 취소", skipped: "빌드 생략", manual: "수동 작업 대기" };
function link(label, url, className = "work-link") {
  return url ? `<button class="${className}" data-work-url="${html(url)}">${html(label)}</button>` : "";
}
function disclosure(label, cardId, expanded) {
  return `<button class="work-disclosure" data-work-expand="${html(cardId)}" aria-expanded="${expanded}"${label ? "" : ' aria-label="알림 접기"'}>${label ? `<span class="work-disclosure-label">${html(label)}</span> ` : ""}<span class="work-disclosure-action">${expanded ? "접기" : "펼치기"}</span>${icon("chevron")}</button>`;
}
function ticketIdentity(card) {
  const current = card.url ? link(card.key, card.url, "work-key") : '<strong class="work-key">연결 티켓 없는 MR</strong>';
  const parent = card.issue?.parent;
  if (!parent?.url) return current;
  const label = parent.title && parent.title !== parent.key ? `${parent.key} · ${parent.title}` : parent.key;
  return `<nav class="work-breadcrumb" aria-label="티켓 계층"><button class="work-parent-link" data-work-url="${html(parent.url)}" title="${html(label)}">${html(label)}</button>${icon("chevron")}${current}</nav>`;
}
function mergeRequestView(mr) {
  const status = mr.draft ? "초안" : { opened: "열림", merged: "병합됨", closed: "닫힘" }[mr.state] || "상태 미확인";
  return `<div class="work-mr"><div class="work-mr-heading">${link(`${mr.project || "GitLab"} !${mr.iid}`, mr.url)}<span class="work-status">${html(status)}</span></div>${link(mr.title, mr.url, "work-mr-title")}<div class="work-mr-details">${mr.metadataKnown !== false ? `<span>${html(pipelineLabels[mr.pipelineStatus] || "빌드 상태 미확인")}</span>${mr.pipelineUrl ? link("파이프라인", mr.pipelineUrl) : ""}` : ""}</div></div>`;
}
function cardView(card, expanded) {
  const issue = card.issue;
  const directRoles = card.relationships.filter(kind => kind !== "watcher");
  const roles = directRoles.length ? directRoles : card.relationships;
  return `<article class="work-card" data-work-card="${html(card.id)}">
    <div class="work-card-heading"><div class="work-card-identity">${ticketIdentity(card)}${issue && roles.length ? `<div class="work-roles" role="group" aria-label="이 티켓에서 내 역할">${roles.map(kind => `<span class="work-role work-role--${html(kind)}" data-role="${html(kind)}">${html(RELATIONSHIP_LABELS[kind])}</span>`).join("")}</div>` : ""}</div>${issue ? `<span class="work-status ${issue.statusCategory === "done" ? "completed" : ""}">${html(issue.status)}</span>` : ""}</div>
    <h2 class="work-title">${card.url ? link(card.title, card.url, "work-title-link") : html(card.title)}</h2>
    ${issue ? `${!roles.length ? `<p class="work-meta">${issue.referenceKnown === false ? "내 역할 일부 미확인" : "알림으로 연결됨"}</p>` : ""}<p class="work-meta">담당자 ${html(issue.assignee)}${issue.priority ? ` · 우선순위 ${html(issue.priority)}` : ""}</p>` : ""}
    ${card.followUp ? `<div class="work-followup"><strong>${html(card.followUp.label)}</strong><p>연결된 MR이 병합됐어요. 작업도 끝났다면 Jira 상태를 확인해 주세요.</p>${link("Jira 상태 확인", card.followUp.url)}</div>` : ""}
    ${card.actions.length ? `<div class="work-reasons">${card.actions.map(action => `<span>${html(action.label)}</span>`).join("")}</div>` : ""}
    ${card.mergeRequests.map(mergeRequestView).join("")}
    ${issue?.links?.length ? `<div class="work-links">${issue.links.map(item => link(item.kind === "design" ? "디자인" : "문서", item.url)).join("")}</div>` : ""}
    ${card.notifications.length ? `<div class="work-disclosure-row">${disclosure(`알림 ${card.notifications.length}개${card.unread ? ` · 미읽음 ${card.unread}` : ""}`, card.id, expanded)}</div>` : ""}
    ${expanded ? `<div class="work-events">${card.notifications.map(item => `<div>${link(item.title, item.url, "work-event-link")}<small>${html(item.actorName || "")}${item.actorName ? " · " : ""}${timeAgo(item.timestamp)}</small></div>`).join("")}${disclosure("", card.id, true)}</div>` : ""}
  </article>`;
}
export function renderWorkboard(work, notifications, { mode, query, busy, error, expanded }) {
  const board = buildWorkboard(work, notifications, { mode, query });
  const accounts = work.accounts || [];
  const hasCache = accounts.some(account => account.lastSyncAt);
  const pendingCounts = !error && work.online !== false && ((!work.loaded && !accounts.length)
    || ((busy || accounts.some(account => account.loading)) && (!accounts.length || accounts.some(account => !account.lastSyncAt && !account.error))));
  const firstLoading = pendingCounts && !hasCache;
  const count = value => pendingCounts ? skeletonCount() : `<span>${error && !hasCache ? "—" : value}</span>`;
  const errors = accounts.filter(account => account.error);
  return `<section class="workboard">
    <div class="work-tabs" role="group" aria-label="업무 보기" aria-busy="${pendingCounts}"><button data-work-mode="mine" aria-pressed="${mode === "mine"}">내 업무 ${count(board.mine)}</button><button data-work-mode="reviews" aria-pressed="${mode === "reviews"}">리뷰 요청 ${count(board.reviews)}</button><button data-work-mode="tickets" aria-pressed="${mode === "tickets"}">전체 티켓 ${count(board.total)}</button></div>
    ${work.online === false ? '<p class="work-warning">오프라인이에요. 마지막으로 가져온 업무를 표시합니다.</p>' : ""}
    ${error ? `<p class="error-message">${html(error)}</p>` : ""}
    ${errors.map(account => `<p class="error-message">${account.provider === "gitlab" ? "GitLab" : "Jira"} 업무 · ${html(account.error)}${account.nextRetryAt ? " 잠시 후 자동으로 다시 확인해요." : ""}</p>`).join("")}
    ${accounts.some(account => account.truncated || account.detailLimited) ? '<p class="work-warning">일부 최신 업무와 MR 상세만 표시하고 있어요. 전체 내용은 원본 서비스에서 확인해 주세요.</p>' : ""}
    ${accounts.some(account => account.commentsLimited) ? '<p class="work-warning">댓글 연결은 최근 티켓 20개와 티켓별 최신 댓글 200개까지 확인했어요.</p>' : ""}
    ${accounts.some(account => account.commentsUnavailable) ? '<p class="work-warning">일부 Jira 댓글을 읽을 권한이 없어 MR 연결을 모두 확인하지 못했어요.</p>' : ""}
    ${accounts.some(account => account.linksUnavailable) ? '<p class="work-warning">일부 MR 상세에 접근하지 못했어요. 확인한 원본 링크는 표시합니다.</p>' : ""}
    ${firstLoading ? skeletonList("work", "담당 업무와 리뷰 요청을 가져오고 있어요.") : board.cards.length ? board.cards.map(card => cardView(card, expanded.has(card.id))).join("") : `<div class="work-empty"><strong>${query ? "일치하는 업무가 없어요" : errors.length || error ? "업무를 확인하지 못했어요" : mode === "mine" ? "표시할 내 업무가 없어요" : mode === "reviews" ? "대기 중인 리뷰 요청이 없어요" : "표시할 티켓이 없어요"}</strong><p>${errors.length || error ? "위의 연결 안내를 확인해 주세요." : mode === "mine" ? "내 담당 업무와 미읽은 멘션이 여기에 모여요." : mode === "reviews" ? "나에게 검토가 요청된 MR이 여기에 모여요." : "Jira 업무와 알림의 티켓을 모아 보여드려요."}</p></div>`}
  </section>`;
}
