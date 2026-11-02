import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execute = promisify(execFile);

export async function swiftSDK() {
  if (process.env.SDKROOT) return process.env.SDKROOT;
  const sdk = (await execute("/usr/bin/xcrun", ["--show-sdk-path"])).stdout.trim();
  const compiler = (await execute("/usr/bin/xcrun", ["--find", "swiftc"])).stdout.trim();
  const toolchain = path.resolve(path.dirname(compiler), "..");
  const macroPlugin = path.join(toolchain, "lib/swift/host/plugins/libSwiftUIMacros.dylib");
  // Some CLT installations ship the macOS 27 SwiftUI interface without its
  // macro plugin. An installed older SDK supports the same macOS 12 target.
  if (/MacOSX27/.test(await fs.realpath(sdk)) && !(await fs.stat(macroPlugin).catch(() => null))) {
    const candidates = (await fs.readdir(path.dirname(sdk))).filter(name => /^MacOSX26(?:\.\d+)?\.sdk$/.test(name)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    if (candidates.length) return path.join(path.dirname(sdk), candidates[0]);
  }
  return sdk;
}
