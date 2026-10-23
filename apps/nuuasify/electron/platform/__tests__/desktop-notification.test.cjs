const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createDesktopNotifier } = require("../desktop-notification.cjs");

test("each system alert retains its own target and uses only the app icon", () => {
  const alerts = [], routes = [];
  class FakeNotification extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); this.options = options; alerts.push(this); }
    show() {}
  }
  const notify = createDesktopNotifier({ Notification: FakeNotification, reveal: route => routes.push(route), log() {} });
  notify("first", [{ id: "1", accountId: "a", title: "private" }]);
  notify("second", [{ id: "2", accountId: "b" }]);
  alerts[0].emit("click");
  assert.deepEqual(routes, [[{ id: "1", accountId: "a" }]]);
  assert.deepEqual(alerts[0].options, { title: "nuuasify", body: "first", silent: true });
});
