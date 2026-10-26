"use strict";

function createWindowRefresh({ notifications, work, onError }) {
  const pending = new Map();
  return function refreshWindow() {
    if (pending.has("open")) return pending.get("open");
    const request = Promise.resolve().then(async () => {
      await notifications.refresh();
      work.start();
      await work.refresh({ minAgeMs: 0 });
    }).catch(onError).finally(() => pending.delete("open"));
    pending.set("open", request);
    return request;
  };
}
module.exports = { createWindowRefresh };
