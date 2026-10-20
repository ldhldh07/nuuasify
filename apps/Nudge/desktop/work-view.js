import { escapeHtml as html, timeAgo } from "./inbox-model.js";
import { buildWorkboard, RELATIONSHIP_LABELS } from "./work-model.js";

const pipelineLabels = { success: "빌드 성공", failed: "빌드 실패", running: "빌드 중", pending: "빌드 대기", canceled: "빌드 취소", skipped: "빌드 생략", manual: "수동 작업 대기" };
function link(label, url, className = "work-link") {
  return url ? `<button class="${className}" data-work-url="${html(url)}">${html(label)}</button>` : "";
}
function cardView(card, expanded) {
  const issue = card.issue;
  const directRoles = card.relationships.filter(kind => kind !== "watcher");
  const roles = directRoles.length ? directRoles : card.relationships;
  return `<article class="work-card" data-work-card="${html(card.id)}">
    <div class="work-card-heading"><strong class="work-key">${html(card.key || "연결 티켓 없는 MR")}</strong>${issue ? `<span class="work-status ${issue.statusCategory === "done" ? "completed" : ""}">${html(issue.status)}</span>` : ""}</div>
    <h2 class="work-title">${html(card.title)}</h2>
    ${issue ? `<p class="work-meta"><strong>내 관계 · ${roles.length ? roles.map(kind => html(RELATIONSHIP_LABELS[kind])).join(" · ") : issue.referenceKnown === false ? "일부 미확인" : "알림으로 연결됨"}</strong></p><p class="work-meta">담당자 ${html(issue.assignee)}${issue.priority ? ` · 우선순위 ${html(issue.priority)}` : ""}</p>` : ""}
    ${card.actions.length ? `<div class="work-reasons">${card.actions.map(action => `<span>${html(action.label)}</span>`).join("")}</div>` : ""}
    ${card.mergeRequests.map(mr => `<div class="work-mr">${link(`${mr.project} !${mr.iid}`, mr.url)}<span>${mr.draft ? "초안 · " : ""}${html(pipelineLabels[mr.pipelineStatus] || "빌드 상태 미확인")}</span>${mr.pipelineUrl ? link("파이프라인", mr.pipelineUrl) : ""}</div>`).join("")}
    <div class="work-links">${link("티켓 열기", card.url)}${(issue?.links || []).map(item => link(item.kind === "design" ? "디자인" : "문서", item.url)).join("")}${card.notifications.length ? `<button class="work-link" data-work-expand="${html(card.id)}" aria-expanded="${expanded}">알림 ${card.notifications.length}${card.unread ? ` · 미읽음 ${card.unread}` : ""} ${expanded ? "접기" : "펼치기"}</button>` : ""}</div>
    ${expanded ? `<div class="work-events">${card.notifications.map(item => `<div>${link(item.title, item.url, "work-event-link")}<small>${html(item.actorName || "")}${item.actorName ? " · " : ""}${timeAgo(item.timestamp)}</small></div>`).join("")}</div>` : ""}
  </article>`;
}
export function renderWorkboard(work, notifications, { mode, query, busy, error, expanded }) {
  const board = buildWorkboard(work, notifications, { mode, query });
  const accounts = work.accounts || [];
  const firstLoading = busy && !accounts.some(account => account.lastSyncAt);
  const errors = accounts.filter(account => account.error);
  const latest = accounts.map(account => account.lastSyncAt).filter(Boolean);
  return `<section class="workboard">
    <div class="work-tabs" role="group" aria-label="업무 보기"><button data-work-mode="mine" aria-pressed="${mode === "mine"}">내 차례 <span>${board.mine}</span></button><button data-work-mode="tickets" aria-pressed="${mode === "tickets"}">티켓 <span>${board.total}</span></button></div>
    <p class="work-note">내 담당·리뷰 요청을 알림 읽음과 따로 관리해요.${latest.length ? `<br>업무 ${timeAgo(Math.min(...latest))} 갱신${busy || accounts.some(account => account.loading) ? " · 갱신 중" : " · 2분마다 확인"}` : ""}</p>
    ${work.online === false ? '<p class="work-warning">오프라인이에요. 마지막으로 가져온 업무를 표시합니다.</p>' : ""}
    ${error ? `<p class="error-message">${html(error)}</p>` : ""}
    ${errors.map(account => `<p class="error-message">${account.provider === "gitlab" ? "GitLab" : "Jira"} 업무 · ${html(account.error)}${account.nextRetryAt ? " 잠시 후 자동으로 다시 확인해요." : ""}</p>`).join("")}
    ${accounts.some(account => account.truncated || account.detailLimited) ? '<p class="work-warning">일부 최신 업무와 MR 상세만 표시하고 있어요. 전체 내용은 원본 서비스에서 확인해 주세요.</p>' : ""}
    ${firstLoading ? '<div class="work-empty">담당 업무와 리뷰 요청을 가져오고 있어요.</div>' : board.cards.length ? board.cards.map(card => cardView(card, expanded.has(card.id))).join("") : `<div class="work-empty"><strong>${query ? "일치하는 업무가 없어요" : errors.length || error ? "업무를 확인하지 못했어요" : mode === "mine" ? "지금 내 차례인 업무가 없어요" : "표시할 티켓이 없어요"}</strong><p>${errors.length || error ? "위의 연결 안내를 확인해 주세요." : mode === "mine" ? "담당 업무와 리뷰 요청, 미읽은 멘션이 여기에 모여요." : "Jira 업무와 알림의 티켓을 모아 보여드려요."}</p></div>`}
  </section>`;
}
