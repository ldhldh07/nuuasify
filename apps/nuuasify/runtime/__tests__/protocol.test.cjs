"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { attachProtocol, MAX_REQUEST_BYTES } = require("../protocol.cjs");

test("JSON lines handles chunk boundaries, isolates failures and recovers after oversized requests", async () => {
  const input = new PassThrough(), output = new PassThrough(), responses = [], calls = [];
  output.on("data", chunk => responses.push(...chunk.toString().trim().split("\n").map(JSON.parse)));
  let closed = 0;
  const transport = attachProtocol({ input, output, dispatch: async (method, args) => {
    calls.push([method, args]);
    if (method === "failure") throw new Error("실패했어요.");
    return args[0];
  }, onClose: () => { closed++; } });
  input.write('{"id":1,"method":"state","args":["가');
  input.write('나다"]}\n{not valid secret}\n{"id":2,"method":"failure"}\n');
  input.write(Buffer.alloc(MAX_REQUEST_BYTES + 1, 97));
  input.write('\n{"id":3,"method":"state"}\n{"id":{},"method":"state"}\n');
  await delay(5);
  assert.deepEqual(calls, [["state", ["가나다"]], ["failure", []], ["state", []]]);
  assert.deepEqual(responses.find(response => response.id === 1), { id: 1, ok: true, value: "가나다" });
  assert.deepEqual(responses.find(response => response.id === 2), { id: 2, ok: false, error: "실패했어요." });
  assert.deepEqual(responses.find(response => response.id === 3), { id: 3, ok: true, value: null });
  assert.equal(responses.filter(response => response.id === null).length, 3);
  assert.equal(JSON.stringify(responses).includes("not valid secret"), false);
  input.end();
  await delay(5);
  transport.close();
  assert.equal(closed, 1);
});

test("sidecar child exits on parent stdin closure and removes private CLI socket", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nuuasify-sidecar-child-"));
  const child = spawn(process.execPath, [path.join(__dirname, "../service.cjs")], {
    env: { ...process.env, NUUASIFY_TEST_USER_DATA: directory, NUUASIFY_TEST_FIXTURE: "" }, stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(async () => { if (child.exitCode === null) child.kill("SIGKILL"); await fs.rm(directory, { recursive: true, force: true }); });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  for (let i = 0; i < 100 && !stdout.includes('"service-ready"'); i++) await delay(10);
  assert.match(stdout, /"service-ready"/);
  child.stdin.write('{"id":1,"method":"state"}\n');
  for (let i = 0; i < 100 && !stdout.includes('"id":1'); i++) await delay(10);
  assert.equal(JSON.parse(stdout.trim().split("\n").find(line => line.includes('"id":1'))).value.accounts.length, 0);
  const exited = once(child, "exit");
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  await assert.rejects(fs.stat(path.join(directory, "agent/control.sock")), { code: "ENOENT" });
  assert.equal(stderr, "");
});
