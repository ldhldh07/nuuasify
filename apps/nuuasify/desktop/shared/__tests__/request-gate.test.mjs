import test from "node:test";
import assert from "node:assert/strict";
import { createRequestGate } from "../request-gate.js";

test("duplicate requests share one operation while different keys remain independent", async () => {
  const gate = createRequestGate();
  const deferred = Promise.withResolvers();
  const first = gate.run("work", () => deferred.promise);
  assert.equal(gate.run("work", () => assert.fail("duplicate task ran")), first);
  assert.equal(gate.isPending("work"), true);
  assert.equal(await gate.run("timeline", () => "detail"), "detail");
  deferred.resolve("snapshot");
  assert.equal(await first, "snapshot");
  assert.equal(gate.isPending("work"), false);
});

test("both synchronous failures and rejected requests release the key for retry", async () => {
  const gate = createRequestGate();
  for (const task of [() => { throw new Error("offline"); }, () => Promise.reject(new Error("offline"))]) {
    await assert.rejects(gate.run("work", task), /offline/);
    assert.equal(gate.isPending("work"), false);
    assert.equal(await gate.run("work", () => "recovered"), "recovered");
  }
});
