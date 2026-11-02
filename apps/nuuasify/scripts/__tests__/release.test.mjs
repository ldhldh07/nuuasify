import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { releaseRequirements, buildRelease } from "../release.mjs";
import { validateIdentity, checkBundledRuntime } from "../release-check.mjs";
test("release refuses unsigned builds or missing notarization credentials before packaging", () => {
  assert.equal(releaseRequirements({ env: {}, identities: "0 valid identities found", platform: "darwin" }).length, 2);
  const env = { CSC_NAME: "Developer ID Application: Example (TEAM)", APPLE_KEYCHAIN_PROFILE: "example-notary" };
  assert.deepEqual(releaseRequirements({ env, identities: `1) hash "${env.CSC_NAME}"`, platform: "darwin" }), []);
  assert.equal(releaseRequirements({ env: { ...env, CSC_NAME: "-" }, identities: "", platform: "darwin" }).length, 1);
  assert.equal(validateIdentity("Signature=adhoc\nTeamIdentifier=not set\nflags=0x10002(adhoc,runtime)"), false);
  assert.equal(validateIdentity("Authority=Developer ID Application: Example (TEAM)\nTeamIdentifier=TEAM\nflags=0x10000(runtime)"), true);
});

async function fixture(t, { accepted = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nuuasify-release-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ version: "0.12.24" }));
  const env = { CSC_NAME: "Developer ID Application: Example (TEAM)", APPLE_KEYCHAIN_PROFILE: "fixture-notary", APPLE_PASSWORD: "must-not-inherit" };
  const calls = [];
  async function executeCommand(command, args, options) {
    calls.push({ command, args, options });
    if (command === "/usr/bin/security") return { stdout: `1) hash "${env.CSC_NAME}"` };
    if (command === process.execPath) {
      const target = args[args.indexOf("--target") + 1];
      const app = path.join(root, "src-tauri/target", target, "release/bundle/macos/nuuasify.app");
      for (const filename of ["Contents/MacOS/nuuasify", "Contents/MacOS/nuuasify-node", "Contents/Resources/service/cli/nuuasify.mjs", "Contents/Resources/service/scripts/install-cli.mjs", "Contents/Resources/service/scripts/install-cli.sh", "Contents/Resources/service/runtime/service.cjs"]) {
        await fs.mkdir(path.dirname(path.join(app, filename)), { recursive: true });
        await fs.writeFile(path.join(app, filename), "synthetic release", { mode: 0o755 });
      }
    } else if (command === "/usr/bin/ditto") {
      if (args[0] === "-c") await fs.writeFile(args.at(-1), "synthetic zip");
      else await fs.cp(args[0], args[1], { recursive: true });
    } else if (command === "/usr/bin/hdiutil") await fs.writeFile(args.at(-1), "synthetic dmg");
    if (args[0] === "notarytool") return { stdout: JSON.stringify({ status: accepted ? "Accepted" : "Invalid" }) };
    if (command === "/usr/bin/codesign" && args[0] === "-dv")
      return { stderr: "Authority=Developer ID Application: Example (TEAM)\nTeamIdentifier=TEAM\nflags=0x10000(runtime)" };
    return { stdout: "", stderr: "" };
  }
  return { root, env, calls, executeCommand, platform: "darwin" };
}

test("Tauri release signs both targets, notarizes and staples app before creating DMG/ZIP, then emits checksums", async t => {
  const options = await fixture(t);
  const result = await buildRelease(options);
  assert.equal(result.artifacts.length, 4);
  const sums = await fs.readFile(result.checksum, "utf8");
  assert.equal(sums.trim().split("\n").length, 4);
  assert.match(sums, /nuuasify-0\.12\.24-arm64\.dmg/);
  assert.match(sums, /nuuasify-0\.12\.24-x64\.zip/);
  const builds = options.calls.filter(call => call.command === process.execPath);
  assert.deepEqual(builds.map(call => call.args[call.args.indexOf("--target") + 1]), ["aarch64-apple-darwin", "x86_64-apple-darwin"]);
  for (const call of builds) {
    assert.equal(call.options.env.APPLE_SIGNING_IDENTITY, options.env.CSC_NAME);
    assert.equal(call.options.env.APPLE_PASSWORD, undefined);
    assert.equal(call.options.env.APPLE_KEYCHAIN_PROFILE, undefined);
    const config = JSON.parse(call.args[call.args.indexOf("--config") + 1]);
    assert.equal(config.bundle.macOS.signingIdentity, options.env.CSC_NAME);
    assert.equal(config.bundle.macOS.hardenedRuntime, true);
  }
  for (const target of ["aarch64-apple-darwin", "x86_64-apple-darwin"]) {
    const app = path.join(options.root, "src-tauri/target", target, "release/bundle/macos/nuuasify.app");
    const staple = options.calls.findIndex(call => call.args[0] === "stapler" && call.args[1] === "staple" && call.args[2] === app);
    const copies = options.calls.map((call, index) => ({ call, index })).filter(({ call }) => call.command === "/usr/bin/ditto" && call.args.includes(app));
    assert.ok(staple > copies[0].index);
    assert.ok(copies.slice(1).every(({ index }) => index > staple));
  }
  assert.equal(options.calls.filter(call => call.args[0] === "notarytool").length, 4);
  assert.equal((await fs.readdir(path.join(options.root, "dist"))).some(name => name.startsWith(".release-")), false);
});

test("rejected notarization leaves previous release artifacts intact and no new distributable files", async t => {
  const options = await fixture(t, { accepted: false });
  const dist = path.join(options.root, "dist");
  await fs.mkdir(dist);
  await fs.writeFile(path.join(dist, "nuuasify-0.12.24-SHA256SUMS"), "previous validated release");
  await assert.rejects(buildRelease(options), /not accepted/);
  assert.deepEqual(await fs.readdir(dist), ["nuuasify-0.12.24-SHA256SUMS"]);
  assert.equal(await fs.readFile(path.join(dist, "nuuasify-0.12.24-SHA256SUMS"), "utf8"), "previous validated release");
});

test("release credential gate precedes build and bundled-runtime checks reject missing Node or Electron frameworks", async t => {
  const options = await fixture(t);
  await assert.rejects(buildRelease({ ...options, env: {} }), /Developer ID/);
  assert.equal(options.calls.some(call => call.command === process.execPath), false);
  const app = path.join(options.root, "fixture.app");
  await assert.rejects(checkBundledRuntime(app), { code: "ENOENT" });
  const appFiles = ["Contents/Resources/service/cli/nuuasify.mjs", "Contents/Resources/service/scripts/install-cli.mjs", "Contents/Resources/service/scripts/install-cli.sh", "Contents/Resources/service/runtime/service.cjs", "Contents/MacOS/nuuasify", "Contents/MacOS/nuuasify-node"];
  for (const filename of appFiles) {
    await fs.mkdir(path.dirname(path.join(app, filename)), { recursive: true });
    await fs.writeFile(path.join(app, filename), "fixture", { mode: 0o755 });
  }
  await checkBundledRuntime(app);
  await fs.mkdir(path.join(app, "Contents/Frameworks/Electron Framework.framework"), { recursive: true });
  await assert.rejects(checkBundledRuntime(app), /must not contain/);
});
