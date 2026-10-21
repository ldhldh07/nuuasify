import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const execute = promisify(execFile);
export function validateIdentity(output) {
  return /^Authority=Developer ID Application:/m.test(output) && /^TeamIdentifier=(?!not set$).+/m.test(output) && /flags=.*runtime/m.test(output);
}
export async function checkRelease(appPath) {
  await execute("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
  const identity = await execute("/usr/bin/codesign", ["-dv", "--verbose=2", appPath]);
  if (!validateIdentity(identity.stderr)) throw new Error("Release requires a Developer ID signature, Team ID, and hardened runtime; ad-hoc builds are not distributable releases.");
  await execute("/usr/bin/xcrun", ["stapler", "validate", appPath]);
  await execute("/usr/sbin/spctl", ["--assess", "--type", "execute", appPath]);
  await fs.access(path.join(appPath, "Contents/Resources/cli/nuuasify.mjs"));
  await fs.access(path.join(appPath, "Contents/Resources/scripts/install-cli.sh"));
  return { developerId: true, notarized: true, gatekeeper: true, cliBundled: true };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) { console.error("Usage: npm run release:check -- /path/to/nuuasify.app"); process.exitCode = 1; }
  else await checkRelease(path.resolve(process.argv[2])).then(result => console.log(JSON.stringify(result))).catch(error => { console.error(error.message); process.exitCode = 1; });
}
