import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const MARKER = "# nuuasify-managed-cli-v1";
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export async function installCli({ appPath = "/Applications/nuuasify.app", binDirectory = path.join(os.homedir(), ".local/bin"), profilePath, shell = process.env.SHELL || "/bin/zsh" } = {}) {
  appPath = path.resolve(appPath);
  binDirectory = path.resolve(binDirectory);
  if ([appPath, binDirectory].some(value => /[\r\n\0]/.test(value))) throw new Error("지원하지 않는 설치 경로예요.");
  const executable = path.join(appPath, "Contents/MacOS/nuuasify");
  const cli = path.join(appPath, "Contents/Resources/service/cli/nuuasify.mjs");
  await fs.access(executable, fs.constants.X_OK);
  await fs.access(cli);
  await fs.mkdir(binDirectory, { recursive: true });
  const destination = path.join(binDirectory, "nuuasify");
  try {
    const existing = await fs.lstat(destination);
    if (existing.isSymbolicLink()) {
      const target = path.resolve(path.dirname(destination), await fs.readlink(destination));
      const managedTargets = [cli, path.join(appPath, "Contents/Resources/cli/nuuasify.mjs")];
      if (!managedTargets.includes(target) && await fs.realpath(destination).catch(() => null) !== await fs.realpath(cli))
        throw new Error("다른 nuuasify 명령이 이미 있어요. 기존 명령을 확인한 뒤 다시 설치해 주세요.");
    } else if (!existing.isFile() || !(await fs.readFile(destination, "utf8")).startsWith(`#!/bin/sh\n${MARKER}\n`)) {
      throw new Error("다른 nuuasify 명령이 이미 있어요. 기존 명령을 덮어쓰지 않습니다.");
    }
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const launcher = `#!/bin/sh\n${MARKER}\n# Uses the runtime shipped in the signed app; no system Node is required.\nexec /usr/bin/env -u NODE_OPTIONS -u NODE_REPL_EXTERNAL_MODULE -u ELECTRON_RUN_AS_NODE ${quote(executable)} --cli "$@"\n`;
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, launcher, { mode: 0o755, flag: "wx" });
    await fs.rename(temporary, destination);
  } finally { await fs.unlink(temporary).catch(() => {}); }
  let profileUpdated = false;
  if (profilePath !== false) {
    const name = path.basename(shell);
    profilePath ??= ["zsh", "bash"].includes(name) ? path.join(os.homedir(), name === "zsh" ? ".zprofile" : ".bash_profile") : null;
    if (profilePath) {
      const existing = await fs.readFile(profilePath, "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; });
      const line = `export PATH=${quote(binDirectory)}:"$PATH"`;
      if (!existing.includes(line) && !(process.env.PATH || "").split(path.delimiter).includes(binDirectory)) {
        await fs.appendFile(profilePath, `\n# nuuasify CLI\n${line}\n`, { mode: 0o600 });
        profileUpdated = true;
      }
    }
  }
  return { path: destination, appPath, profileUpdated, requiresNode: false };
}

async function main(args) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--no-path") options.profilePath = false;
    else if (["--app", "--bin-dir"].includes(flag) && args[index + 1]) options[flag === "--app" ? "appPath" : "binDirectory"] = args[++index];
    else throw new Error("Usage: install-cli.sh [--app APP_PATH] [--bin-dir BIN_DIRECTORY] [--no-path]");
  }
  console.log(JSON.stringify({ ok: true, result: await installCli(options) }));
}
if (process.argv[1] && await fs.realpath(process.argv[1]).catch(() => null) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch(error => { console.error(JSON.stringify({ ok: false, error: error.message })); process.exitCode = 1; });
}
