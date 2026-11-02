import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execute = promisify(execFile);
export const NODE_VERSION = "22.23.1";
const NODE_TARGETS = Object.freeze({
  "aarch64-apple-darwin": { architecture: "arm64", sha256: "ef28d8fab2c0e4314522d4bb1b7173270aa3937e93b92cb7de79c112ac1fa953" },
  "x86_64-apple-darwin": { architecture: "x64", sha256: "b8da981b8a0b1241b70249204916da76c63573ddf5814dbd2d1e41069105cb81" },
});

async function copyTree(source, destination, extensions) {
  await fs.mkdir(destination, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "__tests__") continue;
    const input = path.join(source, entry.name), output = path.join(destination, entry.name);
    if (entry.isDirectory()) await copyTree(input, output, extensions);
    else if (entry.isFile() && extensions.includes(path.extname(entry.name))) await fs.copyFile(input, output);
  }
}

// Use explicit roots and file types so local accounts, fixtures and build output
// can never become application resources through a broad repository copy.
export async function prepareSources(root, { outputRoot = root } = {}) {
  const frontend = path.join(outputRoot, ".tauri-ui");
  const resources = path.join(outputRoot, ".tauri-resources");
  await fs.rm(frontend, { recursive: true, force: true });
  await fs.rm(resources, { recursive: true, force: true });
  const service = path.join(resources, "service");
  await fs.mkdir(frontend, { recursive: true });
  await fs.mkdir(service, { recursive: true });
  for (const directory of ["desktop", "domain"])
    await copyTree(path.join(root, directory), path.join(frontend, directory), [".js", ".css"]);
  await copyTree(path.join(root, "assets"), path.join(frontend, "assets"), [".png", ".svg"]);
  await fs.copyFile(path.join(root, "desktop.css"), path.join(frontend, "desktop.css"));
  // Tauri injects its IPC-aware CSP from tauri.conf.json. The source page's
  // browser/Electron connect-src 'none' would independently block that channel.
  const page = await fs.readFile(path.join(root, "desktop.html"), "utf8");
  await fs.writeFile(path.join(frontend, "desktop.html"), page.replace(/<meta\b(?=[^>]*\bhttp-equiv\s*=\s*["']Content-Security-Policy["'])[^>]*>/gi, ""));
  const bridge = path.join(root, "tauri-bridge.js");
  if (await fs.stat(bridge).catch(error => { if (error.code === "ENOENT") return null; throw error; }))
    await fs.copyFile(bridge, path.join(frontend, "tauri-bridge.js"));
  for (const directory of ["runtime", "electron/services", "electron/storage", "domain"])
    await copyTree(path.join(root, directory), path.join(service, directory), [".cjs", ".mjs", ".js"]);
  for (const filename of ["identity.json", "THIRD_PARTY_NOTICES.md", "cli/nuuasify.mjs", "scripts/install-cli.mjs", "scripts/install-cli.sh", "electron/ipc/control-server.cjs", "electron/ipc/desktop-bridge.cjs", "electron/platform/data-directory.cjs", "electron/platform/inbox-arrivals.cjs"] ) {
    const output = path.join(service, filename);
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.copyFile(path.join(root, filename), output);
  }
  const metadata = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  await fs.writeFile(path.join(service, "package.json"), JSON.stringify({ name: metadata.name, version: metadata.version, type: "module", private: true }));
  const re2 = path.join(service, "node_modules/re2js");
  await fs.mkdir(path.join(re2, "build"), { recursive: true });
  for (const filename of ["package.json", "LICENSE", "build/index.cjs"])
    await fs.copyFile(path.join(root, "node_modules/re2js", filename), path.join(re2, filename));
  return { frontend, resources, service };
}

export async function verifyNodeArchive(archive, checksums, filename, expectedHash) {
  const entry = checksums.split(/\r?\n/).find(line => line.endsWith(`  ${filename}`));
  if (!entry || entry.split(/\s+/)[0] !== expectedHash)
    throw new Error(`공식 Node ${NODE_VERSION} 체크섬을 확인하지 못했어요.`);
  const actual = createHash("sha256").update(await fs.readFile(archive)).digest("hex");
  if (actual !== expectedHash) throw new Error("Node 다운로드 체크섬이 일치하지 않아요. 실행 파일을 만들지 않습니다.");
}

async function download(url, destination) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Node 다운로드 실패: HTTP ${response.status}`);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, new Uint8Array(await response.arrayBuffer()), { flag: "wx" });
    await fs.rename(temporary, destination);
  } finally { await fs.rm(temporary, { force: true }); }
}

export async function prepareNodeBinary(root, target) {
  const selected = NODE_TARGETS[target];
  if (!selected) throw new Error(`지원하지 않는 Tauri 빌드 대상이에요: ${target}`);
  const cache = path.join(root, ".tauri-tools", `node-v${NODE_VERSION}`);
  await fs.mkdir(cache, { recursive: true });
  const directory = `node-v${NODE_VERSION}-darwin-${selected.architecture}`;
  const filename = `${directory}.tar.gz`, archive = path.join(cache, filename);
  const checksumsPath = path.join(cache, "SHASUMS256.txt");
  const base = `https://nodejs.org/download/release/v${NODE_VERSION}`;
  for (const [name, destination] of [["SHASUMS256.txt", checksumsPath], [filename, archive]]) {
    if (!(await fs.stat(destination).catch(error => { if (error.code === "ENOENT") return null; throw error; })))
      await download(`${base}/${name}`, destination);
  }
  await verifyNodeArchive(archive, await fs.readFile(checksumsPath, "utf8"), filename, selected.sha256);
  const extraction = path.join(cache, `extract-${randomUUID()}`);
  const binary = path.join(root, "src-tauri/binaries", `nuuasify-node-${target}`);
  try {
    await fs.mkdir(extraction);
    await execute("/usr/bin/tar", ["-xzf", archive, "-C", extraction, `${directory}/bin/node`, `${directory}/LICENSE`]);
    await fs.mkdir(path.dirname(binary), { recursive: true });
    await fs.copyFile(path.join(extraction, directory, "bin/node"), binary);
    await fs.chmod(binary, 0o755);
    const notices = path.join(root, ".tauri-resources/service");
    await fs.mkdir(notices, { recursive: true });
    await fs.copyFile(path.join(extraction, directory, "LICENSE"), path.join(notices, "NODE_LICENSE"));
  } finally { await fs.rm(extraction, { recursive: true, force: true }); }
  return binary;
}

async function main(args) {
  if (args.length && (args.length !== 2 || args[0] !== "--target"))
    throw new Error("Usage: prepare-tauri.mjs [--target aarch64-apple-darwin|x86_64-apple-darwin]");
  const target = args[1] || process.env.TAURI_ENV_TARGET_TRIPLE || (process.platform === "darwin" ? `${process.arch === "arm64" ? "aarch64" : "x86_64"}-apple-darwin` : "");
  if (!NODE_TARGETS[target]) throw new Error("Tauri 앱 빌드는 Apple Silicon 또는 Intel Mac 대상을 지정해 주세요.");
  const root = fileURLToPath(new URL("../", import.meta.url));
  await prepareSources(root);
  await prepareNodeBinary(root, target);
  console.log(`Tauri UI와 Node ${NODE_VERSION} 서비스 준비 완료 (${target})`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
