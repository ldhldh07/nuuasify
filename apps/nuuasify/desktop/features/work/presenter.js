import { groupAssignedWork } from "../../../domain/work-hierarchy.js";
import { WORK_GROUPS, workGroup } from "../../../domain/work-order.js";
import { groupMergeRequests } from "./merge-request-presentation.js";
import { buildWorkboard } from "../../../domain/workboard.js";
import { buildTicketTimeline } from "../../../domain/ticket-activity.js";

const fields = (entity, names) => Object.fromEntries(names.map(name => [name, entity?.[name]]));

function activityModel(card, entry) {
  const activity = entry?.value?.timeline || buildTicketTimeline(card);
  const sourceWarnings = [
    entry?.value?.changes?.unavailable && "상태 변경 이력을 가져오지 못했어요.",
    (entry?.value?.changes?.truncated || activity.truncated) && "최근 활동 일부를 표시하고 있어요.",
    activity.undated && "시각이 없는 활동은 제외했어요.",
  ].filter(Boolean);
  const warnings = entry?.value?.partial && !sourceWarnings.length ? ["일부 서비스의 활동을 확인하지 못했어요."] : sourceWarnings;
  const error = entry?.error || entry?.value?.error || "";
  return {
    status: entry?.loading && !entry.value ? "loading" : activity.items.length ? "ready" : error ? "error" : "empty",
    items: activity.items.map(event => fields(event, ["kind", "product", "label", "timestamp", "title", "actorName", "url"])),
    isBusy: Boolean(entry?.loading), isRefreshing: Boolean(entry?.loading && entry?.value),
    error: error + (error && entry?.value ? " 이전 활동을 표시합니다." : ""), warnings,
    refreshLabel: error || entry?.value?.partial ? "다시 확인" : "활동 새로고침",
  };
}

/** Projects service entities and local view choices into a WorkboardViewModel. */
export function selectWorkView(work, notifications, { mode = "mine", query = "", busy = false, error = "", expanded = new Set(), timelines = new Map(), expandedReferences = new Set(), expandedChildren = new Set() } = {}) {
  const board = buildWorkboard(work, notifications, { mode, query });
  const accounts = work.accounts || [];
  const hasCache = accounts.some(account => account.lastSyncAt);
  const isCountLoading = !error && work.online !== false && ((!work.loaded && !accounts.length)
    || ((busy || accounts.some(account => account.loading)) && (!accounts.length || accounts.some(account => !account.lastSyncAt && !account.error))));
  const errors = accounts.filter(account => account.error);
  const warnings = [
    work.online === false && "오프라인이에요. 마지막으로 가져온 업무를 표시합니다.",
    accounts.some(account => account.commentsUnavailable) && "일부 Jira 댓글을 읽을 권한이 없어 MR 연결을 모두 확인하지 못했어요.",
  ].filter(Boolean);
  const hasError = Boolean(error || errors.length);
  function presentNode({ card, children }) {
    const nestedUrls = new Set(children.map(child => child.card.url));
    const childSummary = card.issue?.children ? { ...card.issue.children,
      items: card.issue.children.items.filter(child => !nestedUrls.has(child.url)),
    } : null;
    return {
      ...fields(card, ["id", "key", "title", "url", "relationships"]),
      group: workGroup(card),
      children: childSummary ? {
        label: children.length ? "다른 하위 작업" : "하위 작업",
        items: childSummary.items.map(child => fields(child, ["key", "title", "url", "status", "statusCategory", "assignee"])),
        completed: childSummary.items.filter(child => child.statusCategory === "done").length,
        truncated: Boolean(childSummary.truncated), unavailable: Boolean(childSummary.unavailable),
        isExpanded: expandedChildren.has(card.id),
      } : null,
      actions: card.actions.filter(action => action.kind !== "assigned" || !card.relationships.includes("assignee")).map(action => fields(action, ["kind", "label"])),
      followUp: card.followUp ? fields(card.followUp, ["kind", "label", "url"]) : null,
      issue: card.issue ? { ...fields(card.issue, ["status", "statusCategory", "deploymentStatus", "referenceKnown", "assignee", "priority"]), links: (card.issue.links || []).map(link => fields(link, ["kind", "url"])), parent: card.issue.parent ? fields(card.issue.parent, ["key", "title", "url"]) : null } : null,
      mergeRequestGroups: groupMergeRequests(card.mergeRequests.map(mr => fields(mr, ["iid", "project", "title", "url", "state", "draft", "relationship", "metadataKnown", "pipelineStatus", "pipelineUrl"]))),
      isExpanded: expanded.has(card.id), areReferencesExpanded: expandedReferences.has(card.id), activity: activityModel(card, timelines.get(card.id)),
      nestedWork: children.map(presentNode),
    };
  }
  return {
    mode, isCountLoading,
    groups: mode === "mine" ? WORK_GROUPS.map(group => ({ ...group, count: board.cards.filter(card => workGroup(card) === group.id).length })).filter(group => group.count > 0) : [],
    tabs: [{ value: "mine", label: "내 업무", count: board.mine }, { value: "reviews", label: "리뷰 요청", count: board.reviews }, { value: "tickets", label: "전체 티켓", count: board.total }]
      .map(option => ({ ...option, count: error && !hasCache ? "—" : option.count, isCountLoading })),
    status: isCountLoading && !hasCache ? "loading" : board.cards.length ? "ready" : hasError ? "error" : "empty",
    errors: [error, ...errors.map(account => `${account.provider === "gitlab" ? "GitLab" : "Jira"} 업무, ${account.error}${account.nextRetryAt ? " 잠시 후 자동으로 다시 확인해요." : ""}`)].filter(Boolean),
    warnings,
    emptyTitle: query ? "일치하는 업무가 없어요" : hasError ? "업무를 확인하지 못했어요" : mode === "mine" ? "표시할 내 업무가 없어요" : mode === "reviews" ? "대기 중인 리뷰 요청이 없어요" : "표시할 티켓이 없어요",
    emptyDescription: hasError ? "위의 연결 안내를 확인해 주세요." : mode === "mine" ? "내 담당 업무와 미읽은 멘션이 여기에 모여요." : mode === "reviews" ? "나에게 검토가 요청된 MR이 여기에 모여요." : "Jira 업무와 알림의 티켓을 모아 보여드려요.",
    cards: groupAssignedWork(board.cards, { mode, query }).map(presentNode),
  };
}
