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
const models = [
  "native/sources/app/AppPage.swift",
  "native/sources/shared/models/ConnectedAccount.swift",
  "native/sources/shared/models/ConnectionDotStatus.swift",
  "native/sources/features/inbox/InboxModels.swift",
  "native/sources/features/work/WorkCard.swift",
  "native/sources/features/settings/CommentRuleDraft.swift",
  "native/sources/features/orca/OrcaModels.swift",
];
const modelSources = [
  ...models,
  "native/sources/runtime/JSONValue.swift",
  "native/sources/app/DemoContent.swift",
  "native/sources/shared/DatePresentation.swift",
  "native/sources/features/inbox/InboxPresentation.swift",
  "native/sources/features/inbox/InboxPolicy.swift",
  "native/sources/app/NativeSession.swift",
  "native/sources/app/NativeOperations.swift",
  "native/sources/features/inbox/InboxStore.swift",
  "native/sources/features/work/WorkPresentation.swift",
  "native/sources/features/work/WorkStore.swift",
  "native/sources/features/settings/SettingsPolicy.swift",
  "native/sources/features/settings/SettingsStore.swift",
  "native/sources/features/settings/CommentRulesStore.swift",
  "native/sources/features/accounts/AccountRecovery.swift",
  "native/sources/features/accounts/AccountConnectionStore.swift",
  "native/sources/features/orca/OrcaIntegrationStore.swift",
  "native/sources/app/AppStore.swift",
];
const viewSources = [
  "native/sources/features/settings/AppUpdateStore.swift",
  "native/sources/shared/ui/Theme.swift",
  "native/sources/shared/ui/LoadingViews.swift",
  "native/sources/shared/ui/NativeScrollView.swift",
  "native/sources/features/inbox/InboxExitPresentation.swift",
  "native/sources/features/inbox/NotificationTitle.swift",
  "native/sources/features/work/WorkViews.swift",
  "native/sources/features/settings/SettingsViews.swift",
  "native/sources/features/orca/OrcaIntegrationView.swift",
  "native/sources/features/accounts/AccountViews.swift",
  "native/sources/features/accounts/AccountTokenEditor.swift",
  "native/sources/features/accounts/FigmaFileViews.swift",
  "native/sources/app/RootView.swift",
  "native/sources/app/NativeNotifications.swift",
  "native/sources/shared/ui/FeedbackViews.swift",
  "native/sources/features/inbox/FiltersView.swift",
  "native/sources/features/accounts/AccountErrorView.swift",
  "native/sources/features/inbox/InboxViews.swift",
  "native/sources/features/inbox/InboxReadSyncDetails.swift",
];
try {
  const compiler = ["swiftc", "-sdk", sdk, "-target", target, "-parse-as-library"];
  await run("/usr/bin/xcrun", [...compiler, ...modelSources, "native/tests/app/StoreTests.swift", "-o", path.join(output, "store-tests")]);
  await run(path.join(output, "store-tests"), []);
  await run("/usr/bin/xcrun", [...compiler, ...modelSources, "native/tests/features/settings/SettingsFlowTests.swift", "-o", path.join(output, "settings-tests")]);
  await run(path.join(output, "settings-tests"), []);
  await run("/usr/bin/xcrun", [...compiler, ...modelSources, "native/tests/features/orca/OrcaIntegrationTests.swift", "-o", path.join(output, "orca-tests")]);
  await run(path.join(output, "orca-tests"), []);
  await run("/usr/bin/xcrun", [...compiler, ...modelSources, "native/tests/features/accounts/AccountConnectionTests.swift", "-o", path.join(output, "account-tests")]);
  await run(path.join(output, "account-tests"), []);
  await run("/usr/bin/xcrun", [...compiler, ...modelSources, "native/tests/features/work/WorkFlowTests.swift", "-o", path.join(output, "work-flow-tests")]);
  await run(path.join(output, "work-flow-tests"), []);
  await run("/usr/bin/xcrun", [...compiler, ...modelSources, "native/tests/app/NavigationParityTests.swift", "-o", path.join(output, "navigation-tests")]);
  await run(path.join(output, "navigation-tests"), []);
  await run("/usr/bin/xcrun", [...compiler, "native/sources/runtime/JSONValue.swift", ...models, "native/sources/features/inbox/InboxPresentation.swift", "native/sources/shared/DatePresentation.swift", "native/sources/features/work/WorkPresentation.swift", "native/tests/features/work/WorkPresentationTests.swift", "-o", path.join(output, "work-tests")]);
  await run(path.join(output, "work-tests"), []);
  const exitSources = [...models, "native/sources/runtime/JSONValue.swift", "native/sources/features/inbox/InboxPresentation.swift", "native/sources/shared/DatePresentation.swift", "native/sources/shared/ui/Theme.swift", "native/sources/shared/ui/LoadingViews.swift", "native/sources/shared/ui/NativeScrollView.swift", "native/sources/features/inbox/InboxExitPresentation.swift"];
  await run("/usr/bin/xcrun", [...compiler, ...exitSources, "native/tests/features/inbox/InboxExitPresentationTests.swift", "-o", path.join(output, "inbox-exit-tests")]);
  await run(path.join(output, "inbox-exit-tests"), []);
  await run("/usr/bin/xcrun", [...compiler, "native/sources/platform/NativeWindowLifecycle.swift", "native/tests/platform/WindowLifecycleTests.swift", "-o", path.join(output, "window-lifecycle-tests")]);
  await run(path.join(output, "window-lifecycle-tests"), []);
  await run("/usr/bin/xcrun", [...compiler, "native/sources/platform/NativeLinkRouting.swift", "native/tests/platform/NativeLinkRoutingTests.swift", "-o", path.join(output, "link-routing-tests")]);
  await run(path.join(output, "link-routing-tests"), []);
  await run("/usr/bin/xcrun", ["clang", "-isysroot", sdk, "-target", target, "-std=c11", "-c", "native/tests/runtime/bridge-stub.c", "-o", path.join(output, "bridge-stub.o")]);
  await run("/usr/bin/xcrun", [...compiler, "-import-objc-header", "native/include/nuuasify_core.h", "native/sources/runtime/JSONValue.swift", "native/sources/runtime/CoreBridge.swift", "native/tests/runtime/BridgeTests.swift", path.join(output, "bridge-stub.o"), "-o", path.join(output, "bridge-tests")]);
  await run(path.join(output, "bridge-tests"), []);
  if (testArguments.includes("--gui-session")) {
    await run("/usr/bin/xcrun", [...compiler, ...modelSources, ...viewSources,
      "native/sources/platform/NativeWindowLifecycle.swift", "native/sources/platform/NativePanel.swift",
      "native/tests/platform/PanelRenderTests.swift", "-o", path.join(output, "panel-render-tests"),
    ]);
    await run(path.join(output, "panel-render-tests"), []);
    await run("/usr/bin/xcrun", [...compiler,
      "native/sources/shared/ui/Theme.swift", "native/sources/shared/ui/LoadingViews.swift",
      "native/tests/shared/SegmentedControlTests.swift", "-o", path.join(output, "segment-tests"),
    ]);
    await run(path.join(output, "segment-tests"), []);
    await run("/usr/bin/xcrun", [...compiler,
      "-import-objc-header", "native/include/nuuasify_core.h",
      "native/sources/runtime/JSONValue.swift", "native/sources/runtime/CoreBridge.swift", "native/sources/platform/NativeSystem.swift", "native/sources/platform/NativeLinkRouting.swift",
      "native/tests/platform/TerminationTests.swift", path.join(output, "bridge-stub.o"),
      "-o", path.join(output, "termination-tests"),
    ]);
    await run(path.join(output, "termination-tests"), ["--gui-session"]);
    await run("/usr/bin/xcrun", [...compiler, ...modelSources,
      ...viewSources,
      "native/tests/features/inbox/InboxExitRenderTests.swift", "-o", path.join(output, "inbox-exit-render-tests"),
    ]);
    await run(path.join(output, "inbox-exit-render-tests"), ["--gui-session"]);
    await run("/usr/bin/xcrun", [...compiler, ...modelSources,
      ...viewSources,
      "native/tests/features/settings/SettingsRenderTests.swift", "-o", path.join(output, "settings-render-tests"),
    ]);
    await run(path.join(output, "settings-render-tests"), ["--gui-session"]);
    await run("/usr/bin/xcrun", [...compiler, ...modelSources,
      ...viewSources,
      "native/tests/features/work/WorkRenderTests.swift", "-o", path.join(output, "work-render-tests"),
    ]);
    await run(path.join(output, "work-render-tests"), ["--gui-session"]);
    await run("/usr/bin/xcrun", [...compiler, ...modelSources,
      ...viewSources,
      "native/tests/features/orca/OrcaRenderTests.swift", "-o", path.join(output, "orca-render-tests"),
    ]);
    await run(path.join(output, "orca-render-tests"), ["--gui-session"]);
    await run("/usr/bin/xcrun", [...compiler, ...modelSources, ...viewSources,
      "native/tests/features/accounts/AccountRecoveryRenderTests.swift", "-o", path.join(output, "account-recovery-render-tests"),
    ]);
    await run(path.join(output, "account-recovery-render-tests"), ["--gui-session"]);
    await run("/usr/bin/xcrun", [...compiler,
      "native/sources/shared/ui/Theme.swift", "native/sources/shared/ui/LoadingViews.swift", "native/sources/shared/ui/NativeScrollView.swift", "native/tests/shared/ScrollViewTests.swift",
      "-o", path.join(output, "scroll-tests"),
    ]);
    await run(path.join(output, "scroll-tests"), []);
  }
} finally { await fs.rm(output, { recursive: true, force: true }); }
