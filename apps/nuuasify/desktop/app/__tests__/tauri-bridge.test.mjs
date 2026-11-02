import test from "node:test";
import assert from "node:assert/strict";
import { createTauriBridge } from "../tauri-bridge.js";

test("Tauri bridge registers before hydration, forwards errors and releases listeners", async () => {
  const events = new Map(), requests = [];
  const api = await createTauriBridge({
    event: { listen: async (name, callback) => { events.set(name, callback); return () => events.delete(name); } },
    core: { invoke: async (command, request) => { requests.push({ command, request }); return { online: true }; } },
  });
  assert.equal(events.size, 4);
  const changes = [], errors = [];
  const unsubscribe = api.onChange(value => changes.push(value));
  api.onRuntimeError(value => errors.push(value));
  events.get("nuuasify:changed")({ payload: { online: false } });
  events.get("nuuasify:runtime-error")({ payload: "서비스 종료" });
  assert.deepEqual(changes, [{ online: false }]);
  assert.deepEqual(errors, ["서비스 종료"]);
  unsubscribe();
  events.get("nuuasify:changed")({ payload: { online: true } });
  assert.equal(changes.length, 1);
  await api.markRead("account", ["n1"], true);
  assert.deepEqual(requests.at(-1), { command: "desktop_request", request: { method: "read", args: [{ accountId: "account", ids: ["n1"], read: true }] } });
  api.dispose();
  assert.equal(events.size, 0);
});

test("partial event registration failure cleans up earlier subscriptions", async () => {
  let active = 0;
  await assert.rejects(createTauriBridge({ event: { listen: async () => {
    if (active === 2) throw new Error("bridge unavailable");
    active++;
    return () => active--;
  } } }), /bridge unavailable/);
  assert.equal(active, 0);
});
