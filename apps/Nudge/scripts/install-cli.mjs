import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const target = path.join(
  root,
  "dist/nuuasify.app/Contents/Resources/cli/nuuasify.mjs",
);
await fs.access(target);
await fs.chmod(target, 0o755);
const directory = path.join(os.homedir(), ".local/bin");
const link = path.join(directory, "nuuasify");
await fs.mkdir(directory, { recursive: true });
try {
  const existing = await fs.lstat(link);
  if (!existing.isSymbolicLink() || (await fs.readlink(link)) !== target)
    throw new Error(
      "Existing nuuasify command is not this app; refusing to overwrite it.",
    );
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  await fs.symlink(target, link);
}
console.log(`Installed ${link}`);
