export function ticketRoles(issue) {
  return [["assignee", issue.assignedToMe], ["reporter", issue.reportedByMe], ["reference", issue.referencedByMe], ["watcher", issue.watching]]
    .filter(([, isPresent]) => isPresent).map(([role]) => role);
}
