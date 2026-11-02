import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { prepareSources, verifyNodeArchive } from "../prepare-tauri.mjs";

const execute = promisify(execFile);
async function temporary(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nuuasify-tauri-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
async function write(root, name, content) {
  await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await fs.writeFile(path.join(root, name), content);
}

test("prepared service runs outside the repository without tests, user data, Electron or development dependencies", async t => {
  const root = await temporary(t);
  const files = {
    "package.json": JSON.stringify({ name: "nuuasify", version: "0.12.24", devDependencies: { electron: "must-not-ship" } }),
    "desktop.html": '<meta charset="UTF-8"><meta\n http-equiv="Content-Security-Policy"\n content="default-src \'self\'; connect-src \'none\'"\n><script type="module" src="desktop/app/renderer.js"></script>',
    "desktop.css": "body{}",
    "desktop/app/renderer.js": 'import "../../domain/value.js";',
    "desktop/app/__tests__/secret.test.js": "must-not-ship",
    "assets/trayTemplate.png": "fixture-png",
    "assets/local-credentials.json": "must-not-ship",
    "domain/value.js": 'export const label = "fixture";',
    "runtime/service.cjs": 'const {value}=require("../electron/services/provider.cjs");process.stdout.write(value);',
    "runtime/__tests__/fixture.cjs": "must-not-ship",
    "electron/services/provider.cjs": 'exports.value=require("re2js").value;',
    "electron/services/credentials.json": "must-not-ship",
    "electron/storage/account-store.cjs": "exports.AccountStore=class {};",
    "electron/ipc/control-server.cjs": "exports.startControlServer=()=>{};",
    "electron/ipc/desktop-bridge.cjs": "exports.ticketActivityResponse=value=>value;",
    "electron/platform/data-directory.cjs": "exports.resolveDataDirectory=()=>{};",
    "electron/platform/inbox-arrivals.cjs": "exports.createInboxArrivalTracker=()=>{};",
    "electron/main.cjs": 'require("electron");',
    "identity.json": JSON.stringify({ appName: "nuuasify", encryptionAppName: "Nudge" }),
    "accounts.json": "must-not-ship",
    "THIRD_PARTY_NOTICES.md": "Fixture notices",
    "cli/nuuasify.mjs": "export const cli=true;",
    "scripts/install-cli.mjs": "export const installer=true;",
    "scripts/install-cli.sh": "#!/bin/sh\nexit 0\n",
    "node_modules/re2js/package.json": JSON.stringify({ name: "re2js", main: "build/index.cjs" }),
    "node_modules/re2js/LICENSE": "fixture-license",
    "node_modules/re2js/build/index.cjs": 'exports.value="standalone-service";',
    "node_modules/electron/index.js": "must-not-ship",
  };
  for (const [name, content] of Object.entries(files)) await write(root, name, content);
  await fs.symlink(path.join(root, "accounts.json"), path.join(root, "runtime/leaked.cjs"));
  const prepared = await prepareSources(root);
  const { stdout } = await execute(process.execPath, [path.join(prepared.service, "runtime/service.cjs")], { cwd: os.tmpdir() });
  assert.equal(stdout, "standalone-service");
  for (const file of ["accounts.json", "electron/main.cjs", "electron/services/credentials.json", "runtime/leaked.cjs", "runtime/__tests__/fixture.cjs", "node_modules/electron/index.js"])
    await assert.rejects(fs.access(path.join(prepared.service, file)), { code: "ENOENT" });
  for (const file of ["desktop/app/__tests__/secret.test.js", "assets/local-credentials.json"])
    await assert.rejects(fs.access(path.join(prepared.frontend, file)), { code: "ENOENT" });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(prepared.service, "package.json"), "utf8")), { name: "nuuasify", version: "0.12.24", type: "module", private: true });
  assert.equal(await fs.readFile(path.join(prepared.frontend, "desktop/app/renderer.js"), "utf8"), files["desktop/app/renderer.js"]);
  const stagedPage = await fs.readFile(path.join(prepared.frontend, "desktop.html"), "utf8");
  assert.doesNotMatch(stagedPage, /Content-Security-Policy/);
  assert.match(stagedPage, /<meta charset="UTF-8">/);
  assert.match(stagedPage, /<script type="module"/);
  assert.equal(await fs.readFile(path.join(root, "desktop.html"), "utf8"), files["desktop.html"]);
  await write(prepared.service, "runtime/stale.cjs", "must-not-ship");
  await prepareSources(root);
  await assert.rejects(fs.access(path.join(prepared.service, "runtime/stale.cjs")), { code: "ENOENT" });
});

test("staged production service can load all dependencies without Electron or starting an account session", async t => {
  const outputRoot = await temporary(t);
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const { service } = await prepareSources(root, { outputRoot });
  const { stdout, stderr } = await execute(process.execPath, ["-e", 'const runtime = require(process.argv[1]); if (typeof runtime.createRuntime !== "function") process.exit(1); process.stdout.write("loaded");', path.join(service, "runtime/service.cjs")], { cwd: os.tmpdir() });
  assert.equal(stdout, "loaded");
  assert.equal(stderr, "");
});

test("Node archive validation rejects altered bytes and substituted official checksums before extraction", async t => {
  const root = await temporary(t), archive = path.join(root, "node.tar.gz");
  const filename = "node-v22.23.1-darwin-arm64.tar.gz";
  const bytes = Buffer.from("synthetic archive bytes"), hash = createHash("sha256").update(bytes).digest("hex");
  await fs.writeFile(archive, bytes);
  await verifyNodeArchive(archive, `${hash}  ${filename}\n`, filename, hash);
  await assert.rejects(verifyNodeArchive(archive, `${"0".repeat(64)}  ${filename}\n`, filename, hash), /공식 Node/);
  await assert.rejects(verifyNodeArchive(archive, `${hash}  unrelated.tar.gz\n`, filename, hash), /공식 Node/);
  await fs.appendFile(archive, "tampered");
  await assert.rejects(verifyNodeArchive(archive, `${hash}  ${filename}\n`, filename, hash), /체크섬이 일치하지/);
});
