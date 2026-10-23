"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { registerDesktopBridge, ticketActivityResponse } = require("../desktop-bridge.cjs");
function setup() {
  const handlers = new Map(), listeners = new Map(), webContents = { mainFrame: {} };
  let reads = 0;
  const dispose = registerDesktopBridge({
    ipcMain: { handle: (name, action) => handlers.set(name, action), on: (name, action) => listeners.set(name, action), removeHandler: name => handlers.delete(name), removeListener: name => listeners.delete(name) },
    getWebContents: () => webContents,
    service: { snapshot() { reads++; return { accounts: [] }; }, refresh: async () => { throw new Error("request failed"); } },
    loadWork() {}, controlHandler() {}, desktop: { getLoginState: () => true },
  });
  return { handlers, listeners, dispose, webContents, reads: () => reads, event: { sender: webContents, senderFrame: webContents.mainFrame } };
}
test("IPC rejects another window and embedded frame before executing any action", async () => {
  const fixture = setup(), invoke = fixture.handlers.get("nuuasify:state");
  await assert.rejects(invoke({ sender: {}, senderFrame: fixture.webContents.mainFrame }), /허용하지/);
  await assert.rejects(invoke({ sender: fixture.webContents, senderFrame: {} }), /허용하지/);
  assert.equal(fixture.reads(), 0);
  assert.deepEqual(await invoke(fixture.event), { ok: true, value: { accounts: [], openAtLogin: true } });
  assert.deepEqual(await fixture.handlers.get("nuuasify:refresh")(fixture.event), { ok: false, error: "request failed" });
  fixture.dispose(); assert.equal(fixture.handlers.size, 0); assert.equal(fixture.listeners.size, 0);
});
test("activity IPC returns the display contract without full comments, descriptions, sources or credentials", () => {
  const response = ticketActivityResponse({ timeline: { items: [], undated: 0 }, fetchedAt: 1, sources: [{ lastSyncAt: 1, token: "secret" }], comments: { items: [{ text: "secret" }] }, description: "secret", changes: { unavailable: true, items: [{ secret: true }] } });
  assert.equal(response.partial, true);
  assert.doesNotMatch(JSON.stringify(response), /secret|comments|description|sources/);
  assert.deepEqual(response.changes, { unavailable: true, truncated: undefined });
});
