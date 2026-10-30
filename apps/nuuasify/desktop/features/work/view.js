import { escapeHtml as html } from "../../shared/format.js";
import { RELATIONSHIP_LABELS } from "../../../domain/workboard.js";
import { skeletonList } from "../../shared/ui/loading.js";
import { renderSegmentedControl } from "../../shared/ui/segmented-control.js";
import { icon } from "../../shared/ui/icons.js";

const pipelineLabels = { success: "빌드 성공", failed: "빌드 실패", running: "빌드 중", pending: "빌드 대기", canceled: "빌드 취소", skipped: "빌드 생략", manual: "수동 작업 대기" };
function link(label, url, className = "work-link") {
  return url ? `<a href="${html(url)}" class="${className}" data-work-url="${html(url)}">${html(label)}</a>` : "";
}
function disclosure(label, cardId, expanded) {
  return `<button class="work-disclosure" data-work-expand="${html(cardId)}" aria-expanded="${expanded}"${label ? "" : ` aria-label="활동 ${expanded ? "접기" : "펼치기"}"`}>${label ? `<span class="work-disclosure-label">${html(label)}</span> ` : ""}<span class="work-disclosure-action">${expanded ? "접기" : "펼치기"}</span>${icon("chevron")}</button>`;
}
function activityHeader(card, expanded, activity) {
  const refreshLabel = activity.refreshLabel;
  return `<div class="work-disclosure-row"><h3 class="work-disclosure-label">활동</h3>${expanded ? `<div class="timeline-toolbar"><span>최신순</span>${card.key ? `<button class="timeline-refresh${activity.isRefreshing ? " spin" : ""}" data-timeline-retry="${html(card.id)}" aria-label="${refreshLabel}" title="${refreshLabel}" aria-busy="${activity.isBusy}" ${activity.isBusy ? "disabled" : ""}>${icon("refresh")}</button>` : ""}</div>` : ""}${disclosure("",card.id,expanded)}</div>`;
}
function timelineView(card, activity) {
  if (activity.status === "loading") return `<section class="work-timeline" aria-label="티켓 활동 타임라인" aria-busy="true"><div class="timeline-loading" role="status" aria-label="활동을 가져오고 있어요"><span class="skeleton skeleton-title"></span><span class="skeleton skeleton-subtitle"></span></div></section>`;
  const dayLabel = timestamp => new Date(timestamp).toLocaleDateString("ko-KR", { year: "numeric", month: "long", day: "numeric" });
  const items = activity.items.map((item, index, events) => {
    const date = new Date(item.timestamp);
    const day = dayLabel(item.timestamp);
    const heading = index === 0 || dayLabel(events[index - 1].timestamp) !== day ? `<li class="timeline-date">${html(day)}</li>` : "";
    return `${heading}<li class="timeline-event" data-event-kind="${html(item.kind)}"><span class="timeline-dot" aria-hidden="true"></span><div class="timeline-event-meta"><span class="timeline-source">${item.product === "gitlab" ? "GitLab" : "Jira"}</span><strong>${html(item.label)}</strong><time datetime="${html(item.timestamp)}" title="${html(date.toLocaleString("ko-KR"))}">${html(date.toLocaleTimeString("ko-KR",{hour:"2-digit",minute:"2-digit",hour12:false}))}</time></div>${item.url ? link(item.title,item.url,"timeline-title") : `<span class="timeline-title">${html(item.title)}</span>`}${item.actorName ? `<span class="timeline-actor">${html(item.actorName)}</span>` : ""}</li>`;
  }).join("");
  return `<section class="work-timeline" aria-label="티켓 활동 타임라인" aria-busy="${activity.isBusy}">
    ${activity.error ? `<p class="timeline-warning" role="alert">${html(activity.error)}</p>` : ""}
    ${activity.warnings.length ? `<p class="timeline-note">${html(activity.warnings.join(" "))}</p>` : ""}
    ${items ? `<ol class="timeline-list">${items}</ol>` : '<p class="timeline-note">확인할 활동이 없어요.</p>'}
    ${disclosure("",card.id,true)}</section>`;
}
function ticketIdentity(card) {
  const current = card.url ? link(card.key, card.url, "work-key") : '<strong class="work-key">연결 티켓 없는 MR</strong>';
  const parent = card.issue?.parent;
  if (!parent?.url) return current;
  const label = parent.title && parent.title !== parent.key ? `${parent.key}, ${parent.title}` : parent.key;
  return `<nav class="work-breadcrumb" aria-label="티켓 계층"><a href="${html(parent.url)}" class="work-parent-link" data-work-url="${html(parent.url)}" title="${html(label)}">${html(label)}</a>${icon("chevron")}${current}</nav>`;
}
function mergeRequestLabel(label, mr, className = "work-link") {
  return mr.navigationUrl ? link(label, mr.navigationUrl, className)
    : `<span class="${className} work-mr-unavailable" aria-disabled="true">${html(label)}</span>`;
}
function mergeRequestView(mr) {
  const status = mr.statusLabel;
  const evidence = {work:"MR 제목이나 브랜치에 이 티켓 번호가 포함되어 있어요.","comment-mention":"이 티켓의 댓글에서 언급된 MR이에요.","description-link":"이 티켓의 설명에 연결된 MR이에요.","body-mention":"MR 본문에서 이 티켓이 언급됐어요.",reference:"참고 링크로 연결된 MR이에요."}[mr.relationship];
  const relationship = evidence ? mr.relationshipLabel : "";
  return `<div class="work-mr" data-mr-relationship="${html(mr.relationship || "")}" data-mr-state="${html(mr.state || "")}"><div class="work-mr-heading">${mergeRequestLabel(`${mr.project || "GitLab"} !${mr.iid}`, mr)}<span class="work-status">${html(status)}</span>${relationship ? `<span class="work-mr-relationship" title="${html(evidence)}">${html(relationship)}</span>` : ""}</div>${mergeRequestLabel(mr.title, mr, "work-mr-title")}<div class="work-mr-details">${mr.metadataKnown !== false ? `<span>${html(pipelineLabels[mr.pipelineStatus] || "빌드 상태 미확인")}</span>${mr.pipelineUrl ? link("파이프라인", mr.pipelineUrl) : ""}` : ""}</div></div>`;
}
function mergeRequestDisclosure(cardId, label, requests, expanded, kind) {
  if (!requests.length) return "";
  const listId = `${kind}-${cardId}`;
  return `<section class="work-${kind}-mrs"><button class="work-${kind}-toggle" data-work-${kind === "reference" ? "references" : kind}="${html(cardId)}" aria-expanded="${expanded}" aria-controls="${html(listId)}"><span>${label} <span class="work-reference-count">${requests.length}</span></span>${icon("chevron")}</button><div id="${html(listId)}" class="work-${kind}-list" ${expanded ? "" : "hidden"}>${requests.map(mergeRequestView).join("")}</div></section>`;
}
function followUpView(followUp) {
  return followUp ? `<aside class="work-followup" aria-label="병합 후 배포 및 검증 안내">${icon("info", "work-followup-icon")}<div class="work-followup-content"><strong>메인 작업 MR이 병합됐어요.</strong><p>배포 및 검증 진행 상황을 확인해 주세요.</p>${link("Jira 열기 ↗", followUp.url, "work-followup-link")}</div></aside>` : "";
}
function mergeRequestsView(card) {
  const { active, references } = card.mergeRequestGroups;
  return `${active.length ? `<div class="work-main-mrs">${active.map(mergeRequestView).join("")}</div>` : ""}${followUpView(card.followUp)}${mergeRequestDisclosure(card.id, references.some(mr => mr.state === "closed" && ["work", "unlinked"].includes(mr.relationship)) ? "참고 및 닫힌 MR" : "참고 MR", references, card.areReferencesExpanded, "reference")}`;
}
function childrenView(card) {
  const children = card.children;
  if (!children || (!children.items.length && !children.unavailable && !children.truncated)) return "";
  const listId = `children-${card.id}`;
  const summary = children.unavailable ? "하위 작업, 확인 필요"
    : `${children.label || "하위 작업"} ${children.items.length}${children.truncated ? "+" : ""}개, ${children.completed}개 완료`;
  const progress = !children.unavailable && !children.truncated && children.items.length
    ? `<progress class="work-children-progress" max="${children.items.length}" value="${children.completed}" aria-label="하위 작업 완료 진행도">${children.completed} / ${children.items.length}</progress>` : "";
  return `<section class="work-children" aria-label="직속 하위 티켓"><button class="work-children-toggle" data-work-children="${html(card.id)}" aria-expanded="${children.isExpanded}" aria-controls="${html(listId)}"><span class="work-children-summary">${icon("work")}<span>${html(summary)}</span></span>${icon("chevron")}</button>${progress}<div id="${html(listId)}" ${children.isExpanded ? "" : "hidden"}>
    ${children.unavailable ? '<p class="work-meta" role="status">하위 티켓을 확인하지 못했어요. 새로고침하거나 부모 티켓에서 확인해 주세요.</p>' : ""}
    ${children.truncated ? '<p class="work-meta">조회된 하위 티켓 기준이에요. 전체 목록은 부모 티켓에서 확인해 주세요.</p>' : ""}
    <ul class="work-children-list">${children.items.map(child => `<li><div class="work-child-heading">${link(`${child.key}, ${child.title}`, child.url, "work-child-link")}<span class="work-status ${child.statusCategory === "done" ? "completed" : ""}">${html(child.status)}</span></div><span class="work-meta">담당자 ${html(child.assignee)}</span></li>`).join("")}</ul>
  </div></section>`;
}
function ticketStatusView(issue, group) {
  if (!issue) return "";
  const statusClass = group === "awaiting-next-step" ? "awaiting-next-step" : issue.statusCategory === "done" ? "completed" : "";
  return `<div class="work-ticket-statuses" role="group" aria-label="진행 및 배포 상태"><span class="work-status ${statusClass}">${html(issue.status)}</span>${issue.deploymentStatus ? `<span class="work-deployment-status" aria-label="배포 상태: ${html(issue.deploymentStatus)}" title="Jira 배포 상태">${html(issue.deploymentStatus)}</span>` : ""}</div>`;
}

function cardView(card) {
  const { isExpanded: expanded, activity: timeline } = card;
  const issue = card.issue;
  const directRoles = card.relationships.filter(kind => kind !== "watcher");
  const roles = directRoles.length ? directRoles : card.relationships;
  return `<article class="work-card" data-work-card="${html(card.id)}">
    <div class="work-card-heading"><div class="work-card-identity">${ticketIdentity(card)}</div>${issue ? `<div class="work-card-metadata"><div class="work-roles"${roles.length ? ' role="group" aria-label="이 티켓에서 내 역할"' : ""}>${roles.map(kind => `<span class="work-role work-role--${html(kind)}" data-role="${html(kind)}">${html(RELATIONSHIP_LABELS[kind])}</span>`).join("")}</div>${ticketStatusView(issue, card.group)}</div>` : ""}</div>
    <h2 class="work-title">${card.url ? link(card.title, card.url, "work-title-link") : html(card.title)}</h2>
    ${issue ? `${!roles.length ? `<p class="work-meta">${issue.referenceKnown === false ? "내 역할 일부 미확인" : "알림으로 연결됨"}</p>` : ""}<p class="work-meta">담당자 ${html(issue.assignee)}${issue.priority ? `, 우선순위 ${html(issue.priority)}` : ""}</p>` : ""}
    ${childrenView(card)}
    ${card.actions.length ? `<div class="work-reasons">${card.actions.map(action => `<span>${html(action.label)}</span>`).join("")}</div>` : ""}
    ${mergeRequestsView(card)}
    ${issue?.links?.length ? `<div class="work-links">${issue.links.map(item => link(item.kind === "design" ? "디자인" : "문서", item.url)).join("")}</div>` : ""}
    ${activityHeader(card,expanded,timeline)}
    ${expanded ? timelineView(card,timeline) : ""}
    ${card.nestedWork?.length ? `<section class="work-nested" aria-label="내 하위 업무"><h3 class="work-nested-heading">내 하위 업무 <span>${card.nestedWork.length}개</span></h3>${card.nestedWork.map(cardView).join("")}</section>` : ""}
  </article>`;
}
export function renderWorkboard(model) {
  const tabs = renderSegmentedControl({ name: "work", label: "업무 보기", value: model.mode, className: "work-tabs", isBusy: model.isCountLoading, options: model.tabs });
  const content = model.status === "loading" ? skeletonList("work", "담당 업무와 리뷰 요청을 가져오고 있어요.")
    : model.status === "ready" ? model.mode === "mine"
      ? model.groups.map(group => `<section class="work-status-group${group.id === "awaiting-next-step" ? " work-awaiting-next-step" : ""}" data-work-group="${html(group.id)}" aria-label="${html(group.label)}"><h2 class="work-group-heading">${html(group.label)} <span class="work-group-count">${group.count}</span></h2>${model.cards.filter(card => card.group === group.id).map(cardView).join("")}</section>`).join("")
      : model.cards.map(cardView).join("")
    : `<div class="work-empty"><strong>${html(model.emptyTitle)}</strong><p>${html(model.emptyDescription)}</p></div>`;
  return `<section class="workboard" aria-label="업무 목록">${tabs}
    ${model.errors.map(message => `<p class="error-message" role="alert">${html(message)}</p>`).join("")}
    ${model.warnings.map(message => `<p class="work-warning">${html(message)}</p>`).join("")}
    ${content}</section>`;
}
