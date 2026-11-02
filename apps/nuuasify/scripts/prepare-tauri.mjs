import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

async function copyTree(source, destination, extensions) {
  await fs.mkdir(destination, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "__tests__") continue;
    const input = path.join(source, entry.name), output = path.join(destination, entry.name);
    if (entry.isDirectory()) await copyTree(input, output, extensions);
    else if (entry.isFile() && extensions.includes(path.extname(entry.name))) await fs.copyFile(input, output);
  }
}

// Only browser source and fixed notices/scripts ship. Legacy JS services are
// retained as test oracles and never copied into the native application.
export async function prepareSources(root, { outputRoot = root } = {}) {
  const frontend = path.join(outputRoot, ".tauri-ui");
  const resources = path.join(outputRoot, ".tauri-resources");
  await fs.rm(frontend, { recursive: true, force: true });
  await fs.rm(resources, { recursive: true, force: true });
  await fs.mkdir(frontend, { recursive: true });
  await fs.mkdir(resources, { recursive: true });
  for (const directory of ["desktop", "domain"])
    await copyTree(path.join(root, directory), path.join(frontend, directory), [".js", ".css"]);
  await copyTree(path.join(root, "assets"), path.join(frontend, "assets"), [".png", ".svg"]);
  await fs.copyFile(path.join(root, "desktop.css"), path.join(frontend, "desktop.css"));
  const page = await fs.readFile(path.join(root, "desktop.html"), "utf8");
  await fs.writeFile(path.join(frontend, "desktop.html"), page.replace(/<meta\b(?=[^>]*\bhttp-equiv\s*=\s*["']Content-Security-Policy["'])[^>]*>/gi, ""));
  for (const filename of ["THIRD_PARTY_NOTICES.md", "scripts/install-cli.sh"])
    await fs.copyFile(path.join(root, filename), path.join(resources, path.basename(filename)));
  return { frontend, resources };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await prepareSources(fileURLToPath(new URL("../", import.meta.url))).then(() => console.log("Tauri UI 준비 완료: 서비스와 CLI는 Rust 실행 파일에 포함됩니다.")).catch(error => { console.error(error.message); process.exitCode = 1; });
