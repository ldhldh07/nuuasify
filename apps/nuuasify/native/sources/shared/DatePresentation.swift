import Foundation

func syncDate(_ value: JSONValue) -> Date? {
  if case .number(let milliseconds) = value { return Date(timeIntervalSince1970: milliseconds / 1000) }
  return parsedNotificationDate(value.string)
}
func relativeTime(_ date: Date, now: Date = Date()) -> String {
  let delta = max(0, now.timeIntervalSince(date))
  if delta < 60 { return "방금" }
  if delta < 3600 { return "\(Int(delta / 60))분" }
  if delta < 86400 { return "\(Int(delta / 3600))시간" }
  return "\(Int(delta / 86400))일"
}

func connectionSyncLabel(accounts: [ConnectedAccount], online: Bool, isDemo: Bool) -> String {
  if isDemo { return "데모, 샘플 알림" }
  if !online { return "오프라인, 이전 알림 표시" }
  if accounts.isEmpty { return "연결된 계정 없음" }
  if accounts.contains(where: \.syncing) { return "동기화 중…" }
  if accounts.contains(where: { !$0.error.isEmpty }) { return "연결 확인 필요" }
  let dates = accounts.compactMap { syncDate($0.raw["lastSyncAt"]) }
  guard dates.count == accounts.count, let oldest = dates.min() else { return "첫 동기화 대기 중" }
  return "\(relativeTime(oldest)) 동기화"
}
