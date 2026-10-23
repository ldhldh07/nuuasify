import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { installCli } from "../install-cli.mjs";
const execute = promisify(execFile);

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nuuasify install ' "));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const appPath = path.join(root, "renamed app.app");
  await fs.mkdir(path.join(appPath, "Contents/MacOS"), { recursive: true });
  await fs.mkdir(path.join(appPath, "Contents/Resources/cli"), { recursive: true });
  const cli = path.join(appPath, "Contents/Resources/cli/nuuasify.mjs");
  await fs.writeFile(cli, "unused");
  await fs.writeFile(path.join(appPath, "Contents/MacOS/nuuasify"), '#!/bin/sh\n[ "$ELECTRON_RUN_AS_NODE" = 1 ] || exit 8\n[ -z "${NODE_OPTIONS:-}" ] || exit 9\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  return { appPath, binDirectory: path.join(root, "bin"), profilePath: path.join(root, ".zprofile"), cli };
}
test("installed launcher uses the app runtime without Node and preserves quoted paths/arguments", async t => {
  const options = await fixture(t);
  const result = await installCli(options);
  const { stdout } = await execute(result.path, ["context", "DEMO-1", "--query", "a $(not-executed) 'quoted'"], { env: { PATH: "/usr/bin:/bin", NODE_OPTIONS: "invalid" } });
  assert.deepEqual(stdout.trimEnd().split("\n"), [options.cli, "context", "DEMO-1", "--query", "a $(not-executed) 'quoted'"]);
  assert.equal(result.requiresNode, false);
  await installCli(options);
  const profile = await fs.readFile(options.profilePath, "utf8");
  assert.equal(profile.match(/# nuuasify CLI/g).length, 1);
  assert.equal((await fs.stat(result.path)).mode & 0o777, 0o755);
});
test("installer upgrades its legacy symlink but preserves unrelated commands", async t => {
  const options = await fixture(t);
  await fs.mkdir(options.binDirectory);
  const destination = path.join(options.binDirectory, "nuuasify");
  await fs.symlink(options.cli, destination);
  await installCli({ ...options, profilePath: false });
  assert.equal((await fs.lstat(destination)).isSymbolicLink(), false);
  await fs.writeFile(destination, "unrelated tool");
  await assert.rejects(installCli(options), /덮어쓰지/);
  assert.equal(await fs.readFile(destination, "utf8"), "unrelated tool");
});
