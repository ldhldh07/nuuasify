import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const execute = promisify(execFile);
export function validateIdentity(output) {
  return /^Authority=Developer ID Application:/m.test(output) && /^TeamIdentifier=(?!not set$).+/m.test(output) && /flags=.*runtime/m.test(output);
}
export async function checkBundledRuntime(appPath) {
  for (const filename of ["cli/nuuasify.mjs", "scripts/install-cli.mjs", "scripts/install-cli.sh", "runtime/service.cjs"])
    await fs.access(path.join(appPath, "Contents/Resources/service", filename));
  for (const filename of ["nuuasify", "nuuasify-node"])
    await fs.access(path.join(appPath, "Contents/MacOS", filename), fs.constants.X_OK);
  if (await fs.stat(path.join(appPath, "Contents/Frameworks/Electron Framework.framework")).catch(error => { if (error.code === "ENOENT") return null; throw error; }))
    throw new Error("Tauri release must not contain the Electron framework.");
}
export async function checkRelease(appPath, { run = execute } = {}) {
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
  const identity = await run("/usr/bin/codesign", ["-dv", "--verbose=2", appPath]);
  if (!validateIdentity(identity.stderr)) throw new Error("Release requires a Developer ID signature, Team ID, and hardened runtime; ad-hoc builds are not distributable releases.");
  await run("/usr/bin/xcrun", ["stapler", "validate", appPath]);
  await run("/usr/sbin/spctl", ["--assess", "--type", "execute", appPath]);
  await checkBundledRuntime(appPath);
  return { developerId: true, notarized: true, gatekeeper: true, cliBundled: true };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) { console.error("Usage: npm run release:check -- /path/to/nuuasify.app"); process.exitCode = 1; }
  else await checkRelease(path.resolve(process.argv[2])).then(result => console.log(JSON.stringify(result))).catch(error => { console.error(error.message); process.exitCode = 1; });
}
