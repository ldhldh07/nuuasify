import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const root=fileURLToPath(new URL("..",import.meta.url));
if (process.platform !== "darwin") process.exit(0);
const source=path.join(root,"native/notification-permission.m");
const output=path.join(root,"native/notification-permission.node");
const modified=await fs.stat(output).then(stat=>stat.mtimeMs).catch(()=>0);
if (modified < (await fs.stat(source)).mtimeMs) {
  execFileSync("/usr/bin/clang",["-bundle","-undefined","dynamic_lookup","-fobjc-arc","-fblocks","-mmacosx-version-min=11.0",
    "-arch","arm64","-arch","x86_64","-DNAPI_VERSION=8","-I",path.join(root,"node_modules/node-api-headers/include"),
    "-framework","Foundation","-framework","UserNotifications",source,"-o",output],{stdio:"inherit"});
}
