import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { swiftSDK } from "./swift-toolchain.mjs";
import { demoSnapshot } from "../desktop/app/demo.js";
import { buildWorkboard } from "../domain/workboard.js";

const root = fileURLToPath(new URL("../", import.meta.url));


async function run(command, args, options = {}) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: "inherit", ...options });
    child.on("error", reject);
    child.on("exit", (code, signal) => code === 0 ? resolve() : reject(new Error(`${command} failed (${signal ?? code})`)));
  });
}

function xml(value) {
  return String(value).replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[character]);
}

export async function nativeSwiftSources(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const sources = await Promise.all(entries.map(entry => {
    const location = path.join(directory, entry.name);
    if (entry.isDirectory()) return nativeSwiftSources(location);
    return entry.isFile() && entry.name.endsWith(".swift") ? [location] : [];
  }));
  return sources.flat().sort();
}

export async function packNative({ appPath, updates } = {}) {
  if (process.platform !== "darwin") throw new Error("Native app packaging requires macOS and the Swift toolchain.");
  const identity = JSON.parse(await fs.readFile(path.join(root, "identity.json"), "utf8"));
  const { version } = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  const architecture = { arm64: "arm64", x64: "x86_64" }[process.arch];
  if (!architecture) throw new Error(`Unsupported macOS architecture: ${process.arch}`);
  const native = path.join(root, "native");
  const app = appPath ?? path.join(native, "build", `${identity.appName}.app`);
  const contents = path.join(app, "Contents");
  const env = { ...process.env, MACOSX_DEPLOYMENT_TARGET: "12.0" };
  const sdk = await swiftSDK();
  const localUpdates = updates && !updates.signingIdentity;
  await run("cargo", ["build", "--locked", "--release", "--lib", "--manifest-path", "src-tauri/Cargo.toml", "--no-default-features", "--features", "native-core"], { env });
  await fs.rm(app, { recursive: true, force: true });
  await fs.mkdir(path.join(contents, "MacOS"), { recursive: true });
  await fs.mkdir(path.join(contents, "Resources"), { recursive: true });
  const sources = await nativeSwiftSources(path.join(native, "sources"));
  if (!sources.length) throw new Error("Native Swift sources are missing.");
  await run("/usr/bin/xcrun", [
    "swiftc", "-O", "-whole-module-optimization", "-parse-as-library", "-sdk", sdk, "-target", `${architecture}-apple-macos12.0`,
    "-import-objc-header", path.join(native, "include", "nuuasify_core.h"),
    ...sources, path.join(root, "src-tauri/target/release/libnuuasify_core.a"),
    ...["AppKit", "SwiftUI", "Foundation", "Security", "SystemConfiguration", "UserNotifications", "ServiceManagement"].flatMap(name => ["-framework", name]),
    "-lresolv", "-liconv", "-Xlinker", "-dead_strip",
    ...(updates ? ["-D", "NUUASIFY_SPARKLE", "-F", updates.distribution, "-framework", "Sparkle",
      "-Xlinker", "-rpath", "-Xlinker", "@loader_path/../Frameworks"] : []),
    "-o", path.join(contents, "MacOS", identity.appName),
  ], { env });
  await run("/usr/bin/strip", ["-S", path.join(contents, "MacOS", identity.appName)]);
  const properties = {
    CFBundleExecutable: identity.appName, CFBundleName: identity.appName,
    CFBundleDisplayName: identity.appName, CFBundleIdentifier: identity.bundleId,
    CFBundleVersion: version, CFBundleShortVersionString: version,
    CFBundlePackageType: "APPL", CFBundleIconFile: "nuuasify.icns",
    LSMinimumSystemVersion: "12.0", LSApplicationCategoryType: "public.app-category.productivity",
    NSPrincipalClass: "NSApplication", NSHighResolutionCapable: true, LSUIElement: true,
    ...(updates ? {
      SUFeedURL: updates.feedURL, SUPublicEDKey: updates.publicKey,
      SUEnableAutomaticChecks: false, SUAllowsAutomaticUpdates: false,
      SUVerifyUpdateBeforeExtraction: true, SURequireSignedFeed: true,
      SURequireFeedBundleIdentifier: true, SUSignedFeedFailureExpirationInterval: 0,
    } : {}),
  };
  const localNetwork = localUpdates ? "<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>" : "";
  await fs.writeFile(path.join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>${Object.entries(properties).map(([key, value]) => `<key>${xml(key)}</key>${typeof value === "boolean" ? `<${value}/>` : typeof value === "number" ? `<integer>${value}</integer>` : `<string>${xml(value)}</string>`}`).join("\n")}${localNetwork}</dict></plist>\n`);
  for (const [source, destination] of [
    ["assets/nuuasify.icns", "nuuasify.icns"], ["assets/trayTemplate.png", "trayTemplate.png"],
    ["THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES.md"], ["scripts/install-cli.sh", "install-cli.sh"],
  ]) await fs.copyFile(path.join(root, source), path.join(contents, "Resources", destination));
  await fs.cp(path.join(root, "assets/tray-badges"), path.join(contents, "Resources/tray-badges"), { recursive: true });
  await fs.cp(path.join(root, "assets/product-icons"), path.join(contents, "Resources/product-icons"), { recursive: true });
  const createdAt = Date.now();
  const snapshot = demoSnapshot({});
  const boards = Object.fromEntries(["mine", "reviews", "tickets"].map(mode =>
    [mode, buildWorkboard(snapshot.work, snapshot.notifications, { mode, query: "" })]));
  await fs.writeFile(path.join(contents, "Resources/demo.json"), JSON.stringify({ createdAt, snapshot, boards }));
  const signing = ["--force", "--sign", updates?.signingIdentity ?? "-"];
  if (!localUpdates) signing.push("--options", "runtime");
  if (updates) {
    if (updates.signingIdentity) signing.push("--timestamp");
    const frameworks = path.join(contents, "Frameworks");
    const framework = path.join(frameworks, "Sparkle.framework");
    await fs.mkdir(frameworks);
    await run("/usr/bin/ditto", [path.join(updates.distribution, "Sparkle.framework"), framework]);
    await fs.copyFile(path.join(updates.distribution, "LICENSE"), path.join(contents, "Resources", "Sparkle-LICENSE.txt"));
    if (!localUpdates) {
      const versionRoot = path.join(framework, "Versions", "Current");
      for (const code of ["Autoupdate", "Updater.app", "XPCServices/Downloader.xpc", "XPCServices/Installer.xpc", "."]) {
        await run("/usr/bin/codesign", [...signing, "--preserve-metadata=entitlements", path.join(versionRoot, code)]);
      }
    }
  }
  await run("/usr/bin/codesign", [...signing, app]);
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  console.log(`Native app: ${app}`);
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await packNative().catch(error => { console.error(error.message); process.exitCode = 1; });
