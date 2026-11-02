// Local benchmark adapter for the preserved Electron package, without rebuilding it.
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const accountFields = ["id", "provider", "baseUrl", "siteHostname", "siteCloudId", "username", "userId", "name"];

function controlStatus(profile) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(path.join(profile, "agent/control.sock"));
    let data = "";
    socket.setTimeout(5000, () => socket.destroy(new Error("Electron fixture control timeout")));
    socket.on("error", reject);
    socket.on("connect", () => socket.write(JSON.stringify({ command: "status" }) + "\n"));
    socket.on("data", part => {
      data += part;
      if (!data.includes("\n")) return;
      socket.end();
      try {
        const response = JSON.parse(data.split("\n")[0]);
        assert.equal(response.ok, true, response.error);
        resolve(response.result);
      } catch (error) { reject(error); }
    });
    socket.on("end", () => {
      if (!data.includes("\n")) reject(new Error("Electron fixture control closed early"));
    });
  });
}

async function waitForControlStatus(profile) {
  const deadline = Date.now() + 20000;
  while (true) {
    try { return await controlStatus(profile); }
    catch (error) {
      if (!["ENOENT", "ECONNREFUSED"].includes(error.code) || Date.now() > deadline) throw error;
      await delay(100);
    }
  }
}

async function inspectorClient(port) {
  const endpoint = `http://127.0.0.1:${port}/json/list`;
  const deadline = Date.now() + 20000;
  let target;
  while (!target) {
    try {
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(1000) });
      const targets = await response.json();
      target = targets.find(item => item.type === "node");
    } catch { /* LaunchServices may still be starting the isolated app. */ }
    if (!target && Date.now() > deadline) throw new Error("Electron main inspector did not start");
    if (!target) await delay(100);
  }
  const url = new URL(target.webSocketDebuggerUrl);
  assert.equal(url.protocol, "ws:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(Number(url.port), port);
  const socket = new WebSocket(url);
  const pending = new Map();
  let nextId = 0;
  socket.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timeout);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  socket.addEventListener("close", () => {
    for (const request of pending.values()) {
      clearTimeout(request.timeout);
      request.reject(new Error("Electron main inspector closed"));
    }
    pending.clear();
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("Electron inspector connection failed")), { once: true });
  });
  return {
    async evaluate(expression) {
      const id = ++nextId;
      const response = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error("Electron fixture injection timeout"));
        }, 20000);
        pending.set(id, { resolve, reject, timeout });
        socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: {
          expression, awaitPromise: true, returnByValue: true,
        } }));
      });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || "Electron fixture injection failed");
      return response.result.value;
    },
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return;
      await new Promise(resolve => {
        socket.addEventListener("close", resolve, { once: true });
        socket.close();
      });
    },
  };
}

export async function attachElectronFixture({ profile, inspectorPort, configuration, fixtureStore }) {
  assert.equal(path.isAbsolute(profile), true);
  assert.ok(Number.isInteger(inspectorPort) && inspectorPort > 0 && inspectorPort < 65536);
  const endpoint = new URL(configuration.endpoint);
  assert.equal(endpoint.protocol, "http:");
  assert.equal(endpoint.hostname, "127.0.0.1");
  const accounts = fixtureStore.accounts.map(account => Object.fromEntries(
    accountFields.filter(key => account[key] !== undefined).map(key => [key, account[key]]),
  ));
  assert.deepEqual(accounts.map(account => account.id).sort(), ["sample-atlassian", "sample-gitlab"]);
  assert.ok(accounts.every(account => ["https://home.atlassian.com", "https://git.example.test"].includes(account.baseUrl)));
  const client = await inspectorClient(inspectorPort);
  let installed = false;
  try {
    await client.evaluate(`(async () => {
      const createRequire = process.getBuiltinModule("node:module").createRequire;
      const { app } = createRequire(${JSON.stringify(path.join(profile, "noop.js"))})("electron");
      await app.whenReady();
      const load = createRequire(app.getAppPath() + "/package.json");
      if (app.getPath("userData") !== ${JSON.stringify(profile)}) throw new Error("Unexpected Electron benchmark profile");
      const { NotificationService } = load("./electron/services/notification-service.cjs");
      const key = Symbol.for("nuuasify.benchmark.fixture");
      if (globalThis[key]) throw new Error("Electron fixture capture already active");
      const original = NotificationService.prototype.snapshot;
      const capture = { prototype: NotificationService.prototype, original, service: null };
      capture.wrapper = function(...args) {
        capture.service = this;
        return original.apply(this, args);
      };
      globalThis[key] = capture;
      NotificationService.prototype.snapshot = capture.wrapper;
      return true;
    })()`);
    await waitForControlStatus(profile);
    const result = await client.evaluate(`(async () => {
      const key = Symbol.for("nuuasify.benchmark.fixture");
      const capture = globalThis[key];
      if (!capture?.service || capture.prototype.snapshot !== capture.wrapper) throw new Error("Electron service capture failed");
      capture.prototype.snapshot = capture.original;
      delete globalThis[key];
      const service = capture.service;
      if (service.store.accounts().length || service.inflight.size) throw new Error("Electron benchmark profile must start empty");
      const publicAccount = account => Object.fromEntries(${JSON.stringify(accountFields)}
        .filter(field => account[field] !== undefined).map(field => [field, account[field]]));
      const request = async (method, account, extra = {}) => {
        const response = await fetch(${JSON.stringify(endpoint.href)}, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ method, account: publicAccount(account), ...extra }),
          redirect: "error", signal: AbortSignal.timeout(10000),
        });
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error?.message || "Synthetic provider failed");
        return data.value;
      };
      Object.assign(service.providers, {
        profile: account => request("profile", account),
        notifications: (account, options = {}) => request("notifications", account, { options }),
        enrichNotificationComments: (account, items) => request("enrichNotificationComments", account, { items }),
        work: (account, keys = [], context = {}) => request("work", account, { keys, context }),
        context: (account, key, options = {}) => request("context", account, { key, options }),
        markRead: (account, ids, read) => request("markRead", account, { ids, read }),
      });
      service.store.updateSettings(${JSON.stringify(fixtureStore.settings)});
      for (const account of ${JSON.stringify(accounts)}) {
        service.store.sessionAccounts.set(account.id, { ...account, token: "synthetic-only-token" });
      }
      service.publish();
      await service.refresh();
      return { accounts: service.snapshot().accounts.length, notifications: service.snapshot().notifications.length };
    })()`);
    assert.equal(result.accounts, 2);
    assert.equal(result.notifications, 501);
    installed = true;
    // Stop listening as well as detaching the client before taking any samples.
    await client.evaluate(`(() => {
      const load = process.getBuiltinModule("node:module").createRequire(${JSON.stringify(path.join(profile, "noop.js"))});
      setTimeout(() => load("node:inspector").close(), 25).unref();
      return true;
    })()`);
    return { ...result, synthetic: true, realKeychainAccessed: false, inspectorStopped: true };
  } finally {
    if (!installed) {
      await client.evaluate(`(() => {
        const key = Symbol.for("nuuasify.benchmark.fixture");
        const capture = globalThis[key];
        if (capture?.prototype.snapshot === capture.wrapper) capture.prototype.snapshot = capture.original;
        delete globalThis[key];
      })()`).catch(() => {});
    }
    await client.close();
    // inspector.close() runs after the WebSocket disconnect releases it.
    if (installed) {
      const deadline = Date.now() + 5000;
      while (true) {
        const listening = await fetch(`http://127.0.0.1:${inspectorPort}/json/list`, { signal: AbortSignal.timeout(500) })
          .then(() => true, () => false);
        if (!listening) break;
        if (Date.now() > deadline) throw new Error("Electron inspector remained active before measurement");
        await delay(50);
      }
    }
  }
}
