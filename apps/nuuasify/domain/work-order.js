import { isDevDeployed } from "./work-deployment.js";

export const isAwaitingNextStep = issue => /^ready[\s_-]+for[\s_-]+(?:merge|release)$/i.test(String(issue?.status || "").trim());

export const WORK_GROUPS = [
  { id: "follow-up", label: "배포 및 검증 확인" },
  { id: "in-progress", label: "진행 중" },
  { id: "dev-deployed", label: "진행 중 (Dev 배포)" },
  { id: "backlog", label: "할 일 / 백로그" },
  { id: "other", label: "기타 확인" },
  { id: "awaiting-next-step", label: "후속 절차 대기" },
];
const priorityRanks = new Map([
  ["highest", 0], ["blocker", 0], ["critical", 0], ["최고", 0], ["긴급", 0],
  ["high", 1], ["높음", 1], ["major", 1],
  ["medium", 2], ["보통", 2], ["normal", 2],
  ["low", 3], ["낮음", 3], ["minor", 3],
  ["lowest", 4], ["최저", 4], ["trivial", 4],
]);
export function workGroup(card) {
  if (isAwaitingNextStep(card.issue)) return "awaiting-next-step";
  if (card.issue?.statusCategory === "indeterminate" && isDevDeployed(card.issue)) return "dev-deployed";
  if (card.followUp) return "follow-up";
  return { indeterminate: "in-progress", new: "backlog" }[card.issue?.statusCategory] || "other";
}
const priorityRank = card => priorityRanks.get(String(card.issue?.priority || "").trim().toLowerCase()) ?? 5;
const updatedTime = card => Date.parse(card.issue?.updatedAt || card.updatedAt) || 0;
export function orderMyWork(cards) {
  const rank = card => WORK_GROUPS.findIndex(group => group.id === workGroup(card));
  return cards.toSorted((a, b) => rank(a) - rank(b) || priorityRank(a) - priorityRank(b)
    || updatedTime(b) - updatedTime(a) || a.id.localeCompare(b.id));
}
