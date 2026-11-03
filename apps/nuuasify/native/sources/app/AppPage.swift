import Foundation

enum AppPage: String, CaseIterable, Identifiable {
  case inbox, work, filters, accounts, settings
  var id: String { rawValue }
  var title: String {
    switch self {
    case .inbox: return "알림"
    case .work: return "업무"
    case .filters: return "필터"
    case .accounts: return "계정"
    case .settings: return "설정"
    }
  }
  var icon: String {
    switch self {
    case .inbox: return "tray"
    case .work: return "checklist"
    case .filters: return "line.3.horizontal.decrease"
    case .accounts: return "person.crop.circle"
    case .settings: return "gearshape"
    }
  }
}
