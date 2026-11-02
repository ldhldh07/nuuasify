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

test("native command errors preserve the renderer Error.message contract", async () => {
  const existing = new Error("서비스를 사용할 수 없어요.");
  for (const [rejection, message] of [
    ["연결 재시도 실패", "연결 재시도 실패"],
    [existing, existing.message],
    [{ privateDetail: "must not reach the renderer" }, "요청을 처리하지 못했어요."],
  ]) {
    const api = await createTauriBridge({
      event: { listen: async () => () => {} },
      core: { invoke: async () => { throw rejection; } },
    });
    await assert.rejects(api.retryAccount("account"), error => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, message);
      if (rejection === existing) assert.equal(error, existing);
      return true;
    });
    api.dispose();
  }
});


test("external links keep foreground defaults and forward semantic background options", async () => {
  const requests = [];
  const api = await createTauriBridge({ event: { listen: async () => () => {} },
    core: { invoke: async (_command, request) => requests.push(request) } });
  await api.openExternal("https://example.test/plain");
  await api.openExternal("https://example.test/background", { background: true });
  assert.deepEqual(requests, [
    { method: "open", args: ["https://example.test/plain", { background: false }] },
    { method: "open", args: ["https://example.test/background", { background: true }] },
  ]);
  api.dispose();
});
