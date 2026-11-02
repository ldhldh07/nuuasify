"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { setTimeout: delay } = require("node:timers/promises");
const { createRuntime } = require("../service.cjs");
const { createNativeEncryption } = require("../encryption.cjs");

const encryption = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(`test:${value}`),
  decryptString: value => value.toString().replace(/^test:/, ""),
};

async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nuuasify-sidecar-"));
  const events = [], calls = [];
  const item = { id: "first", product: "jira", title: "샘플 댓글", description: "합성 데이터", url: "https://example.test/browse/TEST-1", timestamp: new Date().toISOString(), read: false };
  const providers = {
    profile: async () => ({ userId: "me", name: "샘플 사용자" }),
    notifications: async account => { calls.push("notifications"); return { items: [{ ...item, accountId: account.id }], continuation: null }; },
    work: async () => { calls.push("work"); return { issues: [], mergeRequests: [] }; },
    markRead: async (_account, ids, read) => { calls.push(["read", ids, read]); },
    ...options.providers,
  };
  const runtime = createRuntime({ directory, encryption, providers, emit: (event, value) => events.push({ event, value }), ...options });
  t.after(async () => { await runtime.close(); await fs.rm(directory, { recursive: true, force: true }); });
  return { runtime, directory, events, calls };
}

function cli(directory, request) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(path.join(directory, "agent/control.sock"));
    let response = "";
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", chunk => { response += chunk; });
    socket.on("error", reject);
    socket.on("end", () => { try { resolve(JSON.parse(response)); } catch (error) { reject(error); } });
  });
}

test("sidecar retains stored accounts and settings without keychain access before renderer readiness", async t => {
  let decryptions = 0;
  const f = await fixture(t, { encryption: { ...encryption, decryptString(value) { decryptions++; return encryption.decryptString(value); } } });
  const id = f.runtime.store.add({ provider: "atlassian", baseUrl: "https://example.test", username: "sample@example.test", token: "synthetic-secret", storage: "keychain" }, { userId: "me", name: "샘플" });
  f.runtime.store.updateSettings({ keepWindowOnBlur: true });
  await f.runtime.start();
  const state = await f.runtime.dispatch("state");
  assert.equal(state.accounts[0].id, id);
  assert.equal(state.accounts[0].storage, "keychain");
  assert.equal(state.settings.keepWindowOnBlur, true);
  assert.equal(JSON.stringify(state).includes("synthetic-secret"), false);
  assert.equal(JSON.stringify(state).includes("encryptedToken"), false);
  await delay(140);
  assert.equal(decryptions, 0);
  assert.deepEqual(f.calls, []);
  await f.runtime.dispatch("online", [false]);
  await f.runtime.dispatch("ready");
  await f.runtime.dispatch("ready");
  await delay(140);
  assert.equal(decryptions, 0);
  await f.runtime.dispatch("online", [true]);
  assert.equal(decryptions, 1);
  assert.equal(f.runtime.service.snapshot().notifications.length, 1);
  assert.deepEqual(f.events.filter(entry => entry.event === "service-ready"), [{ event: "service-ready", value: {} }]);
});

test("desktop methods and existing CLI share account, unread and settings state", async t => {
  const f = await fixture(t);
  await f.runtime.start();
  const state = await f.runtime.dispatch("account-add", [{ provider: "atlassian", username: "sample@example.test", token: "synthetic-secret", storage: "session" }]);
  const accountId = state.accounts[0].id;
  assert.equal(state.accounts[0].storage, "session");
  assert.equal(state.notifications.length, 1);
  assert.equal(JSON.stringify(f.events).includes("synthetic-secret"), false);
  const status = await cli(f.directory, { command: "status" });
  assert.equal(status.ok, true);
  assert.equal(status.result.unread, 1);
  await f.runtime.dispatch("read", [{ accountId, ids: ["first"], read: true }]);
  assert.equal((await cli(f.directory, { command: "status" })).result.unread, 0);
  assert.deepEqual(f.calls.find(call => Array.isArray(call)), ["read", ["first"], true]);
  const changed = await f.runtime.dispatch("settings", [{ hideOwnActivity: false }]);
  assert.equal(changed.settings.hideOwnActivity, false);
  assert.equal(f.events.some(event => event.event === "changed"), true);
  await f.runtime.dispatch("account-remove", [accountId]);
  assert.equal((await cli(f.directory, { command: "status" })).result.accounts.length, 0);
});

test("show captures arrivals from an inactive inbox before focus acknowledges them", async t => {
  const { runtime } = await fixture(t);
  await runtime.start();
  await runtime.dispatch("inbox-selected", [true]);
  await runtime.dispatch("window-active", [true]);
  runtime.service.emit("new-notifications", [{ id: "seen-in-visible-inbox", accountId: "sample" }]);
  assert.deepEqual(await runtime.dispatch("show"), { navigation: null });
  await runtime.dispatch("window-active", [false]);
  runtime.service.emit("new-notifications", [{ id: "arrived-while-working-elsewhere", accountId: "sample" }]);
  assert.deepEqual(await runtime.dispatch("show"), { navigation: { unreadInbox: true } });
  await runtime.dispatch("window-active", [true]);
  assert.deepEqual(await runtime.dispatch("show"), { navigation: null });
});

test("CLI opens HTTPS through acknowledged native request and rejects unsafe links before host", async t => {
  const f = await fixture(t);
  await f.runtime.start();
  const state = await f.runtime.dispatch("account-add", [{ provider: "atlassian", username: "sample@example.test", token: "synthetic-secret", storage: "session" }]);
  const accountId = state.accounts[0].id;
  const opened = cli(f.directory, { command: "open", params: { id: "first", accountId } });
  let request;
  for (let i = 0; i < 20 && !request; i++) {
    request = f.events.find(event => event.event === "native-request");
    if (!request) await delay(5);
  }
  assert.deepEqual(request.value.args, ["https://example.test/browse/TEST-1"]);
  assert.equal(request.value.method, "open-external");
  assert.throws(() => f.runtime.dispatch("native-result", [{ id: request.value.id + 1, ok: true }]), /대기 중인 앱 요청/);
  f.runtime.dispatch("native-result", [{ id: request.value.id, ok: true }]);
  assert.equal((await opened).result.opened, true);
  assert.throws(() => f.runtime.dispatch("native-result", [{ id: request.value.id, ok: true }]), /대기 중인 앱 요청/);
  f.runtime.service.cache.get(accountId).items[0].url = "file:///etc/passwd";
  const denied = await cli(f.directory, { command: "open", params: { id: "first", accountId } });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /HTTPS/);
  assert.equal(f.events.filter(event => event.event === "native-request").length, 1);
});

test("native errors are sanitized and shutdown releases only this runtime socket", async t => {
  const f = await fixture(t);
  await f.runtime.start();
  const state = await f.runtime.dispatch("account-add", [{ provider: "atlassian", username: "sample@example.test", token: "synthetic-secret", storage: "session" }]);
  const accountId = state.accounts[0].id;
  const opened = cli(f.directory, { command: "open", params: { id: "first", accountId } });
  let request;
  for (let i = 0; i < 20 && !request; i++) {
    request = f.events.find(event => event.event === "native-request");
    if (!request) await delay(5);
  }
  f.runtime.dispatch("native-result", [{ id: request.value.id, ok: false, error: "synthetic-secret" }]);
  assert.deepEqual(await opened, { ok: false, error: "링크를 열지 못했어요." });
  assert.throws(() => f.runtime.dispatch("constructor", []), /지원하지 않는/);
  assert.throws(() => f.runtime.dispatch("state", [1, 2]), /지원하지 않는/);
  assert.throws(() => f.runtime.dispatch("native-result", [{}]), /잘못된 앱 응답/);
  await f.runtime.close();
  assert.throws(() => f.runtime.dispatch("state"), /종료 중/);
  await assert.rejects(fs.stat(path.join(f.directory, "agent/control.sock")), { code: "ENOENT" });
});

test("native encryption caches one derived key and sends secrets only through stdin", () => {
  const requests = [], key = Buffer.alloc(16, 7).toString("base64");
  const adapter = createNativeEncryption("/test/nuuasify", (executable, args, options) => {
    requests.push({ executable, args, options });
    const input = JSON.parse(options.input);
    if (args[1] === "key-create") return JSON.stringify({ value: key });
    assert.equal(input.key, key);
    return JSON.stringify({ value: args[1] === "encrypt" ? Buffer.from(`test:${input.value}`).toString("base64") : Buffer.from(input.value, "base64").toString().slice(5) });
  });
  assert.equal(adapter.isEncryptionAvailable(), true);
  for (let i = 0; i < 3; i++) {
    const encrypted = adapter.encryptString("synthetic-secret");
    assert.equal(adapter.decryptString(encrypted), "synthetic-secret");
    assert.equal(adapter.isEncryptionAvailable(), true);
  }
  assert.deepEqual(requests.map(request => request.args[1]), ["key-create", "encrypt", "decrypt", "encrypt", "decrypt", "encrypt", "decrypt"]);
  assert.equal(requests[0].options.input, "{}");
  assert.equal(requests[1].options.input, JSON.stringify({ value: "synthetic-secret", key }));
  for (const { args, options } of requests) {
    for (const secret of [key, "synthetic-secret"]) {
      assert.equal(JSON.stringify(args).includes(secret), false);
      assert.equal(JSON.stringify(options.env).includes(secret), false);
    }
    assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
  }
});

test("decrypt-first never creates a missing key and caches only a successful lookup", () => {
  const operations = [], key = Buffer.alloc(16, 8).toString("base64");
  let lookups = 0;
  const adapter = createNativeEncryption("/test/nuuasify", (_executable, args, options) => {
    operations.push(args[1]);
    if (args[1] === "key-existing") {
      if (++lookups === 1) throw new Error("synthetic-secret subprocess stdout stderr");
      return JSON.stringify({ value: key });
    }
    assert.equal(args[1], "decrypt");
    assert.equal(JSON.parse(options.input).key, key);
    return JSON.stringify({ value: "synthetic-secret" });
  });
  const encrypted = Buffer.from("synthetic-ciphertext");
  assert.throws(() => adapter.decryptString(encrypted), error => /키체인 승인/.test(error.message) && !error.message.includes("synthetic-secret"));
  assert.equal(adapter.decryptString(encrypted), "synthetic-secret");
  assert.equal(adapter.decryptString(encrypted), "synthetic-secret");
  assert.deepEqual(operations, ["key-existing", "key-existing", "decrypt", "decrypt"]);
});

test("invalid derived keys are never cached and native failures expose no secret payloads", () => {
  for (const value of ["synthetic-secret", "!", Buffer.alloc(15).toString("base64"), Buffer.alloc(17).toString("base64"), 16]) {
    const operations = [];
    const adapter = createNativeEncryption("/test/nuuasify", (_executable, args) => {
      operations.push(args[1]);
      return JSON.stringify({ value });
    });
    assert.equal(adapter.isEncryptionAvailable(), false);
    assert.throws(() => adapter.encryptString("synthetic-secret"), error => /키체인 승인/.test(error.message) && !error.message.includes("synthetic-secret"));
    assert.deepEqual(operations, ["key-create", "key-create"]);
  }
  const broken = createNativeEncryption("/test/nuuasify", () => { throw new Error("synthetic-secret subprocess stdout stderr"); });
  assert.equal(broken.isEncryptionAvailable(), false);
  assert.throws(() => broken.encryptString("synthetic-secret"), error => !error.message.includes("synthetic-secret"));
});

test("CLI installer accepts only the running app bundle and isolates test launchers", async t => {
  const calls = [];
  const f = await fixture(t, {
    hostBinary: "/Applications/nuuasify.app/Contents/MacOS/nuuasify", testUserData: "test-profile",
    installCli: async options => { calls.push(options); return { path: path.join(options.binDirectory, "nuuasify") }; },
  });
  await assert.rejects(f.runtime.dispatch("install-cli", ["/Applications/other.app"]), /설치한 nuuasify 앱/);
  await assert.rejects(f.runtime.dispatch("install-cli", ["relative.app"]), /설치한 nuuasify 앱/);
  assert.deepEqual(calls, []);
  const result = await f.runtime.dispatch("install-cli", ["/Applications/nuuasify.app"]);
  assert.deepEqual(calls, [{ appPath: "/Applications/nuuasify.app", binDirectory: path.join(f.directory, "test-bin"), profilePath: false }]);
  assert.equal(result.path, path.join(f.directory, "test-bin/nuuasify"));
  const dev = await fixture(t, { hostBinary: "/repo/target/debug/nuuasify", installCli: async () => assert.fail("development executable must not install CLI") });
  await assert.rejects(dev.runtime.dispatch("install-cli", ["/repo"]), /설치한 nuuasify 앱/);
});
