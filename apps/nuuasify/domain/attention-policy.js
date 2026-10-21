import { reviewAction } from "./merge-request-policy.js";

export function isUnreadMention(item) {
  return !item.read && /mention|directly_addressed/i.test(`${item.eventType || ""} ${item.category || ""}`);
}
export function attentionReasons(card) {
  const reviews = card.mergeRequests.filter(reviewAction);
  const mine = card.issue?.assignedToMe && card.issue.statusCategory !== "done";
  const failed = card.mergeRequests.filter(mr => mr.state === "opened" && mr.pipelineStatus === "failed"
    && ((mine && (!mr.relationship || mr.relationship === "work")) || mr.authoredByMe || mr.reviewerAssigned));
  return [
    card.followUp && { kind: "jira-status-check", label: card.followUp.label, urls: [card.followUp.url] },
    reviews.length > 0 && { kind: "review-request", label: reviews.every(mr => mr.reviewState === "unknown") ? "리뷰 지정 · 상태 미확인" : "검토가 필요한 리뷰 요청", urls: reviews.map(mr => mr.url).filter(Boolean) },
    failed.length > 0 && { kind: "pipeline-failed", label: "열린 MR 파이프라인 실패", urls: failed.map(mr => mr.pipelineUrl || mr.url).filter(Boolean) },
  ].filter(Boolean);
}
