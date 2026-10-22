const terminalStates = new Set(["merged", "closed"]);
const workRelationships = new Set(["work", "unlinked"]);

export function presentMergeRequest(mr) {
  const isCompleted = terminalStates.has(mr.state);
  return {
    ...mr,
    statusLabel: isCompleted ? { merged: "병합됨", closed: "닫힘" }[mr.state]
      : mr.state === "opened" ? mr.draft ? "초안" : "열림" : "상태 미확인",
    group: workRelationships.has(mr.relationship) ? isCompleted ? "completed" : "active" : "reference",
    relationshipLabel: mr.relationship === "work" ? isCompleted ? "작업 MR" : "메인 작업 MR"
      : mr.relationship === "unlinked" ? "" : "참고 MR",
  };
}

export function groupMergeRequests(requests) {
  const models = requests.map(presentMergeRequest);
  return {
    active: models.filter(mr => mr.group === "active"),
    completed: models.filter(mr => mr.group === "completed"),
    references: models.filter(mr => mr.group === "reference"),
  };
}
