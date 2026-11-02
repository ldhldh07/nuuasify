import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const execute = promisify(execFile);

test("native notification completion, foreground, tap and teardown contracts without OS delivery", { skip: process.platform !== "darwin" }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nuuasify-notification-native-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const binary = path.join(directory, "notification-contract");
  const fixture = fileURLToPath(new URL("./fixtures/native-notifications.m", import.meta.url));
  await execute("/usr/bin/xcrun", ["clang", "-fobjc-arc", "-fblocks", "-mmacosx-version-min=12.0", "-Wall", "-Wextra", "-Werror", "-Wno-unused-parameter", fixture, "-framework", "Foundation", "-framework", "UserNotifications", "-o", binary], { timeout: 30000 });
  const { stdout } = await execute(binary, [], { timeout: 10000 });
  assert.deepEqual(JSON.parse(stdout), { accepted: true, rejected: true, timeout: true, lateCompletion: true, foreground: true, tap: true, stoppedCallbacks: true, mainThreadGuard: true });
});
