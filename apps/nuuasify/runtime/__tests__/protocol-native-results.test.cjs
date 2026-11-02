"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { PassThrough } = require("node:stream");
const { setTimeout: delay } = require("node:timers/promises");
const { createRuntime } = require("../service.cjs");
const { attachProtocol } = require("../protocol.cjs");

function openFromCli(socketPath, accountId) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let reply = "";
    socket.setTimeout(2000, () => socket.destroy(new Error("Native reply did not reach the CLI.")));
    socket.once("connect", () => socket.write(JSON.stringify({ command: "open", params: { id: "sample", accountId } }) + "\n"));
    socket.on("data", chunk => { reply += chunk; });
    socket.once("error", reject);
    socket.once("end", () => { try { resolve(JSON.parse(reply)); } catch (error) { reject(error); } });
  });
}

test("coalesced native results with unique transport IDs complete both concurrent CLI open requests", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nuuasify-native-results-"));
  const input = new PassThrough(), output = new PassThrough(), frames = [];
  output.on("data", chunk => frames.push(JSON.parse(chunk.toString())));
  let transport;
  const runtime = createRuntime({
    directory,
    encryption: { isEncryptionAvailable: () => { throw new Error("Session accounts must not access Keychain."); } },
    providers: {
      profile: async () => ({ userId: "sample-user", name: "샘플 사용자" }),
      notifications: async account => ({ items: [{ id: "sample", accountId: account.id, product: "jira", title: "합성 티켓", description: "합성 데이터", url: "https://example.test/browse/TEST-1", timestamp: "2026-11-02T00:00:00Z", read: false }], continuation: null }),
    },
    emit: (event, value) => transport.send({ event, value }),
  });
  transport = attachProtocol({ input, output, dispatch: (method, args) => runtime.dispatch(method, args) });
  t.after(async () => {
    transport.close();
    await runtime.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const state = await runtime.dispatch("account-add", [{ provider: "atlassian", username: "sample@example.test", token: "synthetic-session-token", storage: "session" }]);
  const accountId = state.accounts[0].id;
  await runtime.start();
  const socketPath = path.join(directory, "agent/control.sock");
  const opened = Promise.all([openFromCli(socketPath, accountId), openFromCli(socketPath, accountId)]);
  for (let attempt = 0; attempt < 100 && frames.filter(frame => frame.event === "native-request").length < 2; attempt++) await delay(5);
  const requests = frames.filter(frame => frame.event === "native-request");
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0].value.id, requests[1].value.id);
  for (const request of requests) {
    assert.equal(request.value.method, "open-external");
    assert.deepEqual(request.value.args, ["https://example.test/browse/TEST-1"]);
  }
  // The host assigns each envelope a unique transport sequence. The inner ID
  // independently identifies the pending native action in the Node service.
  // A single write reproduces the pipe coalescing that previously dropped the
  // second response when the host used the constant outer ID zero.
  input.write(requests.map((request, index) => JSON.stringify({ id: 100 + index, method: "native-result", args: [{ id: request.value.id, ok: true, value: null }] })).join("\n") + "\n");
  const replies = await opened;
  for (const reply of replies) {
    assert.equal(reply.ok, true);
    assert.equal(reply.result.opened, true);
    assert.equal(reply.result.id, "sample");
  }
  assert.deepEqual(frames.filter(frame => Number.isInteger(frame.id)).map(frame => [frame.id, frame.ok]), [[100, true], [101, true]]);
});
