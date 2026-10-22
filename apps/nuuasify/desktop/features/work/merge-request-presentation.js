const terminalStates = new Set(["merged", "closed"]);
const workRelationships = new Set(["work", "unlinked"]);

export function presentMergeRequest(mr) {
  const isCompleted = terminalStates.has(mr.state);
  return {
    ...mr,
    navigationUrl: mr.metadataKnown === false ? null : mr.url,
    statusLabel: isCompleted ? { merged: "병합됨", closed: "닫힘" }[mr.state]
      : mr.state === "opened" ? mr.draft ? "초안" : "열림" : "상태 미확인",
    group: workRelationships.has(mr.relationship) && mr.state !== "closed" ? "active" : "reference",
    relationshipLabel: mr.relationship === "work" ? mr.state === "closed" ? "작업 MR" : "메인 작업 MR"
      : mr.relationship === "unlinked" ? "" : "참고 MR",
  };
}

export function groupMergeRequests(requests) {
  const models = requests.map(presentMergeRequest);
  return {
    active: models.filter(mr => mr.group === "active"),
    references: models.filter(mr => mr.group === "reference"),
  };
}
