import Foundation
import Combine

#if NUUASIFY_SPARKLE
import Sparkle
#endif

@MainActor
final class AppUpdateStore: NSObject, ObservableObject {
  enum State: Equatable {
    case idle, checking, current, unavailable
    case available(String), installing(String)
  }

  @Published private(set) var state: State = .idle

  #if NUUASIFY_SPARKLE
  private var controller: SPUStandardUpdaterController?
  private var lastCheck: Date?

  static func configured() -> AppUpdateStore? { AppUpdateStore() }

  private func startUpdater() throws -> SPUUpdater {
    if let controller { return controller.updater }
    let controller = SPUStandardUpdaterController(
      startingUpdater: false, updaterDelegate: self, userDriverDelegate: nil)
    try controller.updater.start()
    self.controller = controller
    return controller.updater
  }

  func checkIfNeeded() {
    guard lastCheck.map({ Date().timeIntervalSince($0) >= 3600 }) ?? true else { return }
    check()
  }

  func check() {
    guard controller?.updater.sessionInProgress != true else { return }
    lastCheck = Date()
    do {
      let updater = try startUpdater()
      state = .checking
      updater.checkForUpdateInformation()
    } catch {
      state = .unavailable
    }
  }

  func install() {
    guard case .available(let version) = state, let updater = controller?.updater,
      updater.canCheckForUpdates, !updater.sessionInProgress else { return }
    state = .installing(version)
    updater.checkForUpdates()
  }
  #else
  static func configured() -> AppUpdateStore? { nil }
  func checkIfNeeded() {}
  func check() {}
  func install() {}
  #endif
}

#if NUUASIFY_SPARKLE
extension AppUpdateStore: SPUUpdaterDelegate {
  func updater(_ updater: SPUUpdater, didFindValidUpdate item: SUAppcastItem) {
    if state == .checking { state = .available(item.displayVersionString) }
  }

  func updaterDidNotFindUpdate(_ updater: SPUUpdater) {
    state = .current
  }

  func updater(
    _ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: Error?
  ) {
    switch state {
    case .checking: state = .unavailable
    case .installing(let version): state = .available(version)
    default: break
    }
  }
}
#endif
