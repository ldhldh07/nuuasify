import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { checkRelease } from "./release-check.mjs";
const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const projectRoot = fileURLToPath(new URL("..", import.meta.url));
export function releaseRequirements({ env, identities, platform = process.platform }) {
  const problems = [];
  if (platform !== "darwin") problems.push("Release builds must run on macOS.");
  if (!env.CSC_NAME?.startsWith("Developer ID Application:") || !identities.includes(`"${env.CSC_NAME}"`))
    problems.push("Install a valid Developer ID Application certificate with its private key and set CSC_NAME to that identity.");
  if (!env.APPLE_KEYCHAIN_PROFILE?.trim()) problems.push("Store notarization credentials with notarytool and set APPLE_KEYCHAIN_PROFILE. Credentials must not be committed.");
  return problems;
}
async function run(command, args, options = {}) {
  if (command !== process.execPath) return execute(command, args, options);
  const child = spawn(command, args, { ...options, stdio: "inherit" });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  if (code !== 0) throw new Error("Signed Tauri release build failed. No release was published.");
  return { stdout: "", stderr: "" };
}

export async function buildRelease({ root = projectRoot, env = process.env, platform = process.platform, executeCommand = run } = {}) {
  const identities = await executeCommand("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]).then(result => result.stdout).catch(() => "");
  const problems = releaseRequirements({ env, identities, platform });
  if (problems.length) throw new Error(problems.join("\n"));
  const { version } = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  const dist = path.join(root, "dist");
  await fs.mkdir(dist, { recursive: true });
  const staging = await fs.mkdtemp(path.join(dist, ".release-"));
  const buildEnvironment = { ...env, APPLE_SIGNING_IDENTITY: env.CSC_NAME, CARGO_TARGET_DIR: path.join(root, "src-tauri/target") };
  // Notarize explicitly with the existing Keychain profile after signing.
  for (const key of ["APPLE_ID", "APPLE_PASSWORD", "APPLE_API_KEY", "APPLE_API_ISSUER", "APPLE_API_KEY_PATH", "APPLE_KEYCHAIN_PROFILE"])
    delete buildEnvironment[key];
  const artifacts = [];
  const submit = async file => {
    const result = await executeCommand("/usr/bin/xcrun", ["notarytool", "submit", file, "--keychain-profile", env.APPLE_KEYCHAIN_PROFILE, "--wait", "--output-format", "json"]);
    let status;
    try { status = JSON.parse(result.stdout).status; } catch { throw new Error("Cannot verify the notarization result. No release was published."); }
    if (status !== "Accepted") throw new Error("Notarization was not accepted. No release was published.");
  };
  try {
    for (const [architecture, target] of [["arm64", "aarch64-apple-darwin"], ["x64", "x86_64-apple-darwin"]]) {
      await executeCommand(process.execPath, [require.resolve("@tauri-apps/cli/tauri.js"), "build", "--bundles", "app", "--target", target, "--config", JSON.stringify({ bundle: { macOS: { signingIdentity: env.CSC_NAME, hardenedRuntime: true } } })], { cwd: root, env: { ...buildEnvironment, TAURI_ENV_TARGET_TRIPLE: target } });
      const app = path.join(root, "src-tauri/target", target, "release/bundle/macos/nuuasify.app");
      const requestZip = path.join(staging, `${architecture}-notarize.zip`);
      await executeCommand("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, requestZip]);
      await submit(requestZip);
      await executeCommand("/usr/bin/xcrun", ["stapler", "staple", app]);
      await checkRelease(app, { run: executeCommand });
      const zip = `nuuasify-${version}-${architecture}.zip`, dmg = `nuuasify-${version}-${architecture}.dmg`;
      const zipOutput = path.join(staging, zip), dmgOutput = path.join(staging, dmg);
      await executeCommand("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, zipOutput]);
      const volume = path.join(staging, `volume-${architecture}`);
      await fs.mkdir(volume);
      await executeCommand("/usr/bin/ditto", [app, path.join(volume, "nuuasify.app")]);
      await fs.symlink("/Applications", path.join(volume, "Applications"));
      await executeCommand("/usr/bin/hdiutil", ["create", "-volname", "nuuasify", "-srcfolder", volume, "-format", "UDZO", "-o", dmgOutput]);
      await executeCommand("/usr/bin/codesign", ["--force", "--sign", env.CSC_NAME, "--timestamp", dmgOutput]);
      await submit(dmgOutput);
      await executeCommand("/usr/bin/xcrun", ["stapler", "staple", dmgOutput]);
      await executeCommand("/usr/bin/xcrun", ["stapler", "validate", dmgOutput]);
      await executeCommand("/usr/bin/codesign", ["--verify", "--strict", dmgOutput]);
      artifacts.push(zip, dmg);
    }
    // Keep new artifacts private until both architectures pass every gate.
    for (const filename of artifacts) await fs.rename(path.join(staging, filename), path.join(dist, filename));
    const sums = [];
    for (const filename of artifacts.sort()) sums.push(`${createHash("sha256").update(await fs.readFile(path.join(dist, filename))).digest("hex")}  ${filename}`);
    const checksum = path.join(dist, `nuuasify-${version}-SHA256SUMS`);
    await fs.writeFile(checksum, sums.join("\n") + "\n");
    return { artifacts, checksum };
  } finally { await fs.rm(staging, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await buildRelease().then(() => console.log("Release validation passed. Artifacts are local; nothing has been uploaded.")).catch(error => { console.error(error.message); process.exitCode = 1; });
