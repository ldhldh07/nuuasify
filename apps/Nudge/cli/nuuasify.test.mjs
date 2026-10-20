import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseArguments } from "./nuuasify.mjs";
const require = createRequire(import.meta.url);
const {
  createControlHandler,
  startControlServer,
} = require("../electron/control-server.cjs");
const execute = promisify(execFile);
const cli = fileURLToPath(new URL("./nuuasify.mjs", import.meta.url));

test("CLI parses explicit read actions and rejects ambiguous or invalid arguments", () => {
  assert.deepEqual(parseArguments(["read", "one", "two", "--account", "a"]), {
    command: "read",
    params: { ids: ["one", "two"], accountId: "a" },
  });
  assert.equal(
    parseArguments(["list", "--unread", "--query", "予約", "--limit", "2"])
      .params.limit,
    2,
  );
  assert.throws(() => parseArguments(["read", "one"]), /--account/);
  assert.throws(() => parseArguments(["list", "--limit", "NaN"]), /--limit/);
  assert.throws(
    () => parseArguments(["status", "--account", "a"]),
    /not supported/,
  );
  assert.throws(() => parseArguments(["list", "--query"]), /Missing value/);
  assert.throws(() => parseArguments(["delete-all"]), /Unknown command/);
});

test("real CLI subprocess and symlink exchange JSON with the running local server", async () => {
  const directory = await fs.mkdtemp("/tmp/nuuasify-cli-");
  const socketPath = `${directory}/control.sock`;
  const writes = [];
  const notificationId = "opaque-atlassian-id-".repeat(22);
  const service = {
    snapshot: () => ({
      online: true,
      accounts: [{ id: "a", provider: "atlassian", name: "Person" }],
      notifications: [
        {
          id: notificationId,
          accountId: "a",
          product: "jira",
          title: "예약 확인",
          read: false,
          url: "https://example.com",
        },
      ],
    }),
    refresh: async () => {},
    markRead: async (...args) => writes.push(args),
  };
  const server = await startControlServer(
    socketPath,
    createControlHandler({
      service,
      version: "test",
      openExternal: async () => {},
      show() {},
      hide() {},
    }),
  );
  const env = { ...process.env, NUUASIFY_SOCKET_PATH: socketPath };
  try {
    const list = JSON.parse(
      (
        await execute(
          process.execPath,
          [cli, "list", "--query", "예약", "--unread", "--limit", "1"],
          { env },
        )
      ).stdout,
    );
    assert.equal(list.result.items[0].id, notificationId);
    await execute(process.execPath, [cli, "open", notificationId], { env });
    assert.equal(writes.length, 0);
    await execute(
      process.execPath,
      [cli, "read", notificationId, "--account", "a"],
      {
        env,
      },
    );
    assert.deepEqual(writes, [["a", [notificationId], true]]);
    const link = `${directory}/nuuasify`;
    await fs.symlink(cli, link);
    const status = JSON.parse(
      (await execute(process.execPath, [link, "status"], { env })).stdout,
    );
    assert.equal(status.result.version, "test");
  } finally {
    await server.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("CLI reports a missing desktop app as JSON and a nonzero exit code", async () => {
  await assert.rejects(
    execute(process.execPath, [cli, "status"], {
      env: {
        ...process.env,
        NUUASIFY_SOCKET_PATH: "/tmp/nuuasify-nonexistent.sock",
      },
    }),
    (error) => {
      const result = JSON.parse(error.stdout);
      assert.equal(result.ok, false);
      assert.match(result.error, /not running/);
      return true;
    },
  );
});
