import { isDevDeployed } from "./work-deployment.js";
import { isAwaitingNextStep } from "./work-order.js";

export function workFollowUp(issue, mergeRequests, ticketUrl) {
  const workMergeRequests = mergeRequests.filter(mr => mr.relationship === "work" && mr.state !== "closed");
  const isAssignedWorkOpen = issue?.assignedToMe && !isAwaitingNextStep(issue) && !isDevDeployed(issue) && ["new", "indeterminate"].includes(issue.statusCategory);
  const areAllWorkMergeRequestsMerged = workMergeRequests.length > 0 && workMergeRequests.every(mr => mr.state === "merged");
  return isAssignedWorkOpen && areAllWorkMergeRequestsMerged
    ? { kind: "jira-status-check", label: "병합 후 배포 및 검증 확인", url: ticketUrl } : null;
}
