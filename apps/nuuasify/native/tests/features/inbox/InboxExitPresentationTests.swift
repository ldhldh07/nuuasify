import AppKit
import SwiftUI

private func notification(_ id: String, read: Bool = false) -> InboxNotification {
  InboxNotification(raw: .object([
    "id": .string(id), "accountId": .string("account"), "product": .string("jira"),
    "read": .bool(read), "title": .string("합성 알림 " + id),
  ]))
}
private func input(_ items: [InboxNotification], context: String = "unread") -> InboxExitInput {
  InboxExitInput(
    rows: items.filter { !$0.isRead }.map(InboxRow.notification), notifications: items,
    context: context)
}
@main struct InboxExitPresentationTests {
  @MainActor static func main() {
    var checked = 0
    func expect(_ condition: Bool, _ message: String) {
      precondition(condition, message)
      checked += 1
    }
    let before = input([notification("1"), notification("2"), notification("3")])
    let firstRead = input([notification("1", read: true), notification("2"), notification("3")])
    expect(inboxReadExitIDs(previous: before, current: firstRead) == ["account:1"],
      "only a disappearing unread-to-read row exits")
    expect(inboxReadExitIDs(previous: before, current: input([notification("2")])).isEmpty,
      "server removal without read evidence never animates")
    expect(inboxReadExitIDs(previous: before, current: input([notification("1", read: true)], context: "search")).isEmpty,
      "filter changes reset the presentation")
    let bundle = InboxBundle(items: [notification("1"), notification("2")], identity: "group")
    let grouped = InboxExitInput(rows: [.productHeader(product: "jira", count: 2), .bundleHeader(bundle)]
      + bundle.items.map(InboxRow.notification), notifications: bundle.items, context: "unread")
    let readBundle = input([notification("1", read: true), notification("2", read: true)])
    expect(inboxReadExitIDs(previous: grouped, current: readBundle) == Set(grouped.rows.map(\.id)),
      "whole bundle and its emptied product exit together")
    expect(!inboxReadExitIDs(previous: grouped, current: firstRead).contains(bundle.id),
      "a partially dissolved bundle never duplicates its surviving unread child")
    let activityMembers = ["comment-mention", "attachments"].map { id -> InboxNotification in
      var item = notification(id).raw.object
      item["jiraActivity"] = .object([
        "id": .string("same-activity"), "correlation": .string("proximity"),
        "title": .string("합성 댓글 언급과 첨부파일 동시 활동"),
      ])
      return InboxNotification(raw: .object(item))
    }
    let activity = bundleInbox(activityMembers)[0]
    let expandedActivity = InboxExitInput(
      rows: [.bundleHeader(activity)] + activity.items.map(InboxRow.notification),
      notifications: activityMembers, context: "unread")
    let readActivityMembers = activityMembers.map { item -> InboxNotification in
      var raw = item.raw.object
      raw["read"] = .bool(true)
      return InboxNotification(raw: .object(raw))
    }
    expect(inboxReadExitIDs(previous: expandedActivity, current: input(readActivityMembers))
      == Set(expandedActivity.rows.map(\.id)),
      "reading a comment-mention attachment activity exits its header and both original children")
    let partialActivity = input([activityMembers[0], readActivityMembers[1]])
    expect(inboxReadExitIDs(previous: expandedActivity, current: partialActivity)
      == [activityMembers[1].id],
      "reading one activity member only animates that child while the unread comment survives")
    let allMode = InboxExitInput(rows: [.notification(notification("1", read: true))],
      notifications: [notification("1", read: true)], context: "unread")
    expect(inboxReadExitIDs(previous: before, current: allMode).isEmpty,
      "read styling in an all-items list is not a removal")
    let owner = InboxExitPresentation(automaticallySchedules: false)
    owner.reconcile(input([]), viewportHeight: 100, reduceMotion: false, now: 0)
    expect(owner.renderedRows(for: before, reduceMotion: false).map(\.id) == before.rows.map(\.id),
      "new unread content never waits for animation reconciliation after an empty snapshot")
    owner.reconcile(before, viewportHeight: 100, reduceMotion: false, now: 0)
    owner.record(frames: ["account:1": CGRect(x: 0, y: 0, width: 400, height: 40),
                          "account:2": CGRect(x: 0, y: 40, width: 400, height: 40),
                          "account:3": CGRect(x: 0, y: 140, width: 400, height: 40)])
    expect(owner.renderedRows(for: firstRead, reduceMotion: false).map(\.id) == before.rows.map(\.id),
      "an unreconciled read retains visible departing pixels without postponing new content")
    expect(owner.renderedRows(for: firstRead, reduceMotion: true).map(\.id) == firstRead.rows.map(\.id),
      "reduced motion uses current rows before reconciliation")
    let changedFilter = input([notification("new")], context: "search")
    expect(owner.renderedRows(for: changedFilter, reduceMotion: false).map(\.id) == ["account:new"],
      "a new filter cannot inherit another context's cached rows")
    owner.reconcile(firstRead, viewportHeight: 100, reduceMotion: false, now: 0)
    expect(owner.rows.map(\.id) == before.rows.map(\.id), "visible exit retains its layout until160ms")
    expect(owner.exitingIDs == ["account:1"], "the visible read receives its own exit")
    expect(owner.renderedRows(for: before, reduceMotion: false).map(\.id) == before.rows.map(\.id),
      "a returned unread row survives a still-pending exit reconciliation exactly once")
    owner.advance(to: 0.159)
    expect(owner.rows.count == 3, "159ms retains the departing row")
    owner.advance(to: 0.160)
    expect(owner.rows.map(\.id) == ["account:2", "account:3"], "160ms retires only that batch")
    owner.reconcile(before, viewportHeight: 100, reduceMotion: false, now: 1)
    owner.record(frames: ["account:1": CGRect(x: 0, y: 0, width: 400, height: 40)])
    owner.reconcile(firstRead, viewportHeight: 100, reduceMotion: false, now: 1)
    owner.reconcile(before, viewportHeight: 100, reduceMotion: false, now: 1.05)
    owner.advance(to: 1.2)
    expect(owner.rows.map(\.id) == before.rows.map(\.id) && owner.exitingIDs.isEmpty,
      "rollback cancels retirement without duplicating or losing its returned row")
    owner.record(frames: ["account:1": CGRect(x: 0, y: 0, width: 400, height: 40),
                          "account:2": CGRect(x: 0, y: 40, width: 400, height: 40)])
    owner.reconcile(firstRead, viewportHeight: 100, reduceMotion: false, now: 2)
    let bothRead = input([notification("1", read: true), notification("2", read: true), notification("3")])
    owner.reconcile(bothRead, viewportHeight: 100, reduceMotion: false, now: 2.08)
    owner.advance(to: 2.161)
    expect(owner.rows.map(\.id) == ["account:2", "account:3"], "rapid reads keep independent deadlines")
    owner.advance(to: 2.241)
    expect(owner.rows.map(\.id) == ["account:3"], "the second deadline never restarts the first")
    owner.cancel()
    expect(owner.rows.isEmpty && owner.exitingIDs.isEmpty && owner.measuredFrameCount == 0,
      "page teardown releases retained rows and measurements")
    owner.reconcile(before, viewportHeight: 100, reduceMotion: false, now: 3)
    owner.record(frames: ["account:1": CGRect(x: 0, y: -50, width: 400, height: 40)])
    owner.reconcile(firstRead, viewportHeight: 100, reduceMotion: false, now: 3)
    expect(owner.exitingIDs.isEmpty && owner.rows.count == 2, "offscreen rows never acquire ghosts")
    owner.reconcile(before, viewportHeight: 100, reduceMotion: false, now: 4)
    owner.record(frames: ["account:1": CGRect(x: 0, y: 0, width: 400, height: 40)])
    owner.reconcile(firstRead, viewportHeight: 100, reduceMotion: true, now: 4)
    expect(owner.exitingIDs.isEmpty && owner.rows.count == 2, "reduced motion renders the new projection immediately")
    owner.reconcile(before, viewportHeight: 1000, reduceMotion: false, now: 5)
    owner.record(frames: Dictionary(uniqueKeysWithValues: (0..<1000).map {
      ("row:\($0)", CGRect(x: 0, y: Double($0), width: 400, height: 1))
    }))
    expect(owner.measuredFrameCount == 128, "visible geometry storage has a hard bound")
    expect(InboxExitPresentation.exitDuration == 0.16 && InboxExitPresentation.settleDuration == 0.20
      && InboxExitPresentation.exitDistance == 16, "original timing and direction are preserved")
    print("Swift inbox exit tests passed: \(checked)")
  }
}
