import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { swiftSDK } from "./swift-toolchain.mjs";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const testArguments = process.argv.slice(2);
if (testArguments.some(argument => argument !== "--gui-session")) throw new Error("Usage: test-native.mjs [--gui-session]");
if (process.platform !== "darwin") throw new Error("Swift native tests require macOS.");
const output = await fs.mkdtemp(path.join(os.tmpdir(), "nuuasify-swift-tests-"));
const sdk = await swiftSDK();
const target = `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos12.0`;
const run = async (command, args) => {
  const result = await execute(command, args, { cwd: root, timeout: 120000, maxBuffer: 2 * 1024 * 1024 });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
};
const modelSources = [
  "JSONValue", "Models", "DemoContent", "DatePresentation", "InboxPresentation", "InboxPolicy",
  "NativeSession", "NativeOperations", "InboxStore", "WorkPresentation", "WorkStore",
  "SettingsPolicy", "SettingsStore", "CommentRulesStore", "AccountConnectionStore", "AppStore",
].map(name => `native/${name}.swift`);
try {
  const compiler = ["swiftc", "-sdk", sdk, "-target", target, "-parse-as-library"];
  await run("/usr/bin/xcrun", [...compiler, ...modelSources, "native/tests/StoreTests.swift", "-o", path.join(output, "store-tests")]);
  await run(path.join(output, "store-tests"), []);
  await run("/usr/bin/xcrun", [...compiler, ...modelSources, "native/tests/SettingsFlowTests.swift", "-o", path.join(output, "settings-tests")]);
  await run(path.join(output, "settings-tests"), []);
  await run("/usr/bin/xcrun", [...compiler, ...modelSources, "native/tests/AccountConnectionTests.swift", "-o", path.join(output, "account-tests")]);
  await run(path.join(output, "account-tests"), []);
  await run("/usr/bin/xcrun", [...compiler, ...modelSources, "native/tests/WorkFlowTests.swift", "-o", path.join(output, "work-flow-tests")]);
  await run(path.join(output, "work-flow-tests"), []);
  await run("/usr/bin/xcrun", [...compiler, ...modelSources, "native/tests/NavigationParityTests.swift", "-o", path.join(output, "navigation-tests")]);
  await run(path.join(output, "navigation-tests"), []);
  await run("/usr/bin/xcrun", [...compiler, "native/JSONValue.swift", "native/Models.swift", "native/InboxPresentation.swift", "native/DatePresentation.swift", "native/WorkPresentation.swift", "native/tests/WorkPresentationTests.swift", "-o", path.join(output, "work-tests")]);
  await run(path.join(output, "work-tests"), []);
  const exitSources = ["JSONValue", "Models", "InboxPresentation", "DatePresentation", "Theme", "LoadingViews", "InboxScrollView", "InboxExitPresentation"].map(name => `native/${name}.swift`);
  await run("/usr/bin/xcrun", [...compiler, ...exitSources, "native/tests/InboxExitPresentationTests.swift", "-o", path.join(output, "inbox-exit-tests")]);
  await run(path.join(output, "inbox-exit-tests"), []);
  await run("/usr/bin/xcrun", [...compiler, "native/NativeWindowLifecycle.swift", "native/tests/WindowLifecycleTests.swift", "-o", path.join(output, "window-lifecycle-tests")]);
  await run(path.join(output, "window-lifecycle-tests"), []);
  await run("/usr/bin/xcrun", ["clang", "-isysroot", sdk, "-target", target, "-std=c11", "-c", "native/tests/bridge-stub.c", "-o", path.join(output, "bridge-stub.o")]);
  await run("/usr/bin/xcrun", [...compiler, "-import-objc-header", "native/include/nuuasify_core.h", "native/JSONValue.swift", "native/CoreBridge.swift", "native/tests/BridgeTests.swift", path.join(output, "bridge-stub.o"), "-o", path.join(output, "bridge-tests")]);
  await run(path.join(output, "bridge-tests"), []);
  if (testArguments.includes("--gui-session")) {
    await run("/usr/bin/xcrun", [...compiler,
      "-import-objc-header", "native/include/nuuasify_core.h",
      "native/JSONValue.swift", "native/CoreBridge.swift", "native/NativeSystem.swift",
      "native/tests/TerminationTests.swift", path.join(output, "bridge-stub.o"),
      "-o", path.join(output, "termination-tests"),
    ]);
    await run(path.join(output, "termination-tests"), ["--gui-session"]);
    await run("/usr/bin/xcrun", [...compiler, ...modelSources,
      ...["Theme", "LoadingViews", "InboxScrollView", "InboxExitPresentation", "NotificationTitle", "Views", "WorkViews", "SettingsViews", "AccountViews"].map(name => `native/${name}.swift`),
      "native/tests/InboxExitRenderTests.swift", "-o", path.join(output, "inbox-exit-render-tests"),
    ]);
    await run(path.join(output, "inbox-exit-render-tests"), ["--gui-session"]);
    await run("/usr/bin/xcrun", [...compiler, ...modelSources,
      ...["Theme", "LoadingViews", "InboxScrollView", "InboxExitPresentation", "NotificationTitle", "Views", "WorkViews", "SettingsViews", "AccountViews"].map(name => `native/${name}.swift`),
      "native/tests/SettingsRenderTests.swift", "-o", path.join(output, "settings-render-tests"),
    ]);
    await run(path.join(output, "settings-render-tests"), ["--gui-session"]);
    await run("/usr/bin/xcrun", [...compiler,
      "native/Theme.swift", "native/LoadingViews.swift", "native/InboxScrollView.swift", "native/tests/ScrollViewTests.swift",
      "-o", path.join(output, "scroll-tests"),
    ]);
    await run(path.join(output, "scroll-tests"), []);
  }
} finally { await fs.rm(output, { recursive: true, force: true }); }
