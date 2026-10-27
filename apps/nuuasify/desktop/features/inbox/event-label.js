const gitlabActions = new Map([
  ["assigned", "담당 지정"], ["mentioned", "멘션"], ["directly_addressed", "직접 멘션"],
  ["review_requested", "리뷰 요청"], ["review_submitted", "리뷰 제출"],
  ["approval_required", "승인 필요"], ["added_approver", "승인자 지정"],
  ["build_failed", "빌드 실패"], ["unmergeable", "병합 불가"],
  ["marked", "할 일 추가"], ["merge_train_removed", "병합 대기열 제외"],
  ["member_access_requested", "접근 권한 요청"], ["okr_checkin_requested", "목표 체크인 요청"],
  ["ssh_key_expired", "SSH 키 만료"], ["ssh_key_expiring_soon", "SSH 키 만료 예정"],
  ["duo_pro_access_granted", "Duo Pro 권한 부여"], ["duo_enterprise_access_granted", "Duo Enterprise 권한 부여"],
  ["duo_core_access_granted", "Duo Core 권한 부여"], ["duo_workflow_input_required", "Duo 입력 필요"],
  ["transfer_failed", "이전 실패"],
]);

export function notificationEventLabel(notification) {
  return notification.product === "gitlab" ? gitlabActions.get(notification.eventType) || "GitLab 알림" : "";
}
