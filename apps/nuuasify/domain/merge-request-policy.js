export function reviewAction(mr) {
  if (["merged", "closed"].includes(mr.state) || !mr.reviewerAssigned || mr.draft || ["reviewed", "approved", "requested_changes"].includes(mr.reviewState)) return null;
  return { kind: "review", label: mr.reviewState === "unreviewed" ? "리뷰 대기" : "리뷰 지정 · 상태 미확인" };
}
export function mergeRequestRelationship(mr, key) {
  if (!key) return "unlinked";
  if (key && (mr.primaryKeys || mr.linkedKeys || []).includes(key)) return "work";
  return mr.source === "comment" ? "comment-mention" : mr.source === "description" ? "description-link" : mr.linkedKeys?.includes(key) ? "body-mention" : "reference";
}
