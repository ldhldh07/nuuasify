"use strict";

function createDesktopNotifier({ Notification, reveal, log }) {
  const active = new Set();
  return (body, items = []) => {
    if (!Notification.isSupported()) throw new Error("이 환경에서는 macOS 알림을 지원하지 않아요.");
    const targets = items.map(({ id, accountId }) => ({ id, accountId }));
    const notification = new Notification({ title: "nuuasify", body, silent: true });
    active.add(notification);
    notification.on("click", () => { reveal(targets); active.delete(notification); });
    notification.on("close", () => active.delete(notification));
    notification.on("show", () => log("desktop-notification-shown"));
    notification.on("failed", (_event, error) => {
      active.delete(notification);
      log("desktop-notification-failed", { message: String(error) });
    });
    notification.show();
  };
}
module.exports = { createDesktopNotifier };
