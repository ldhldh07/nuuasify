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
const root = fileURLToPath(new URL("..", import.meta.url));
export function releaseRequirements({ env, identities, platform = process.platform }) {
  const problems = [];
  if (platform !== "darwin") problems.push("Release builds must run on macOS.");
  if (!env.CSC_NAME?.startsWith("Developer ID Application:") || !identities.includes(`"${env.CSC_NAME}"`))
    problems.push("Install a valid Developer ID Application certificate with its private key and set CSC_NAME to that identity.");
  if (!env.APPLE_KEYCHAIN_PROFILE?.trim()) problems.push("Store notarization credentials with notarytool and set APPLE_KEYCHAIN_PROFILE. Credentials must not be committed.");
  return problems;
}
async function main() {
  const identities = await execute("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]).then(r => r.stdout).catch(() => "");
  const problems = releaseRequirements({ env: process.env, identities });
  if (problems.length) throw new Error(problems.join("\n"));
  const child = spawn(process.execPath, [require.resolve("electron-builder/out/cli/cli.js"), "--mac", "dmg", "zip", "--arm64", "--x64", "-c.forceCodeSigning=true", `-c.mac.identity=${process.env.CSC_NAME}`, "-c.mac.notarize=true"], { cwd: root, stdio: "inherit", env: process.env });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  if (code !== 0) throw new Error("Signed release build failed. No release was published.");
  for (const directory of ["mac-arm64", "mac"]) await checkRelease(path.join(root, "dist", directory, "nuuasify.app"));
  const { version } = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  const expected = new Set(["arm64", "x64"].flatMap(arch => ["dmg", "zip"].map(ext => `nuuasify-${version}-${arch}.${ext}`)));
  const artifacts = (await fs.readdir(path.join(root, "dist"))).filter(name => expected.has(name));
  if (artifacts.length !== 4) throw new Error("Expected signed arm64 and x64 DMG/ZIP artifacts.");
  const sums = [];
  for (const artifact of artifacts.sort()) sums.push(`${createHash("sha256").update(await fs.readFile(path.join(root, "dist", artifact))).digest("hex")}  ${artifact}`);
  await fs.writeFile(path.join(root, "dist", `nuuasify-${version}-SHA256SUMS`), sums.join("\n") + "\n");
  console.log("Release validation passed. Artifacts are local; nothing has been uploaded.");
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main().catch(error => { console.error(error.message); process.exitCode = 1; });
