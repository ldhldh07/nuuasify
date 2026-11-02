import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startFixture } from "./synthetic-provider.mjs";
import { attachElectronFixture } from "./electron-benchmark-fixture.mjs";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const options = {
  native: path.join(root, "native/build/nuuasify.app"),
  tauri: path.join(root, "src-tauri/target/release/bundle/macos/nuuasify.app"),
  output: path.resolve(root, "../../.workflow/swift-rust-native/benchmark"),
  soakSeconds: 0,
  order: ["tauri", "native", "native", "tauri", "tauri", "native"],
};
const optionNames = {
  "--native": "native",
  "--electron": "electron",
  "--tauri": "tauri",
  "--output": "output",
  "--soak-seconds": "soakSeconds",
  "--order": "order",
};
for (let index = 2; index < process.argv.length; index += 2) {
  const key = optionNames[process.argv[index]];
  const value = process.argv[index + 1];
  if (!key || !value) {
    throw new Error("Usage: benchmark-native.mjs --tauri APP --native APP [--electron APP] --output DIRECTORY [--soak-seconds 1800] [--order native,tauri]");
  }
  options[key] = key === "soakSeconds" ? Number(value) : key === "order" ? value.split(",") : path.resolve(value);
}
assert.ok(Number.isFinite(options.soakSeconds) && options.soakSeconds >= 0 && options.soakSeconds <= 7200);
if (options.electron && !process.argv.includes("--order")) {
  options.order = ["electron", "tauri", "native", "native", "electron", "tauri", "tauri", "native", "electron"];
}
const runtimes = options.electron ? ["electron", "tauri", "native"] : ["tauri", "native"];
assert.ok(options.order.length > 0 && options.order.length <= 12 && options.order.every(kind => runtimes.includes(kind)));
if (process.platform !== "darwin") throw new Error("macOS graphical session required");
await fs.mkdir(options.output, { recursive: true });

function call(profile, command, params = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(path.join(profile, "agent/control.sock"));
    let data = "";
    socket.setTimeout(20000, () => socket.destroy(new Error("Control request timeout")));
    socket.on("error", reject);
    socket.on("connect", () => socket.write(JSON.stringify({ command, params }) + "\n"));
    socket.on("data", part => {
      data += part;
      if (!data.includes("\n")) return;
      socket.end();
      try {
        const response = JSON.parse(data.split("\n")[0]);
        assert.equal(response.ok, true, response.error);
        resolve(response.result);
      } catch (error) {
        reject(error);
      }
    });
    socket.on("end", () => {
      if (!data.includes("\n")) reject(new Error("Control socket closed early"));
    });
  });
}

async function processes() {
  const { stdout } = await execute("/bin/ps", ["-axo", "pid=,comm="]);
  return stdout.split("\n").flatMap(line => {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    return match ? [{ pid: Number(match[1]), executable: match[2] }] : [];
  });
}

async function waitFor(check, label, seconds = 30) {
  const deadline = Date.now() + seconds * 1000;
  while (true) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await delay(100);
  }
}

async function bundleBytes(directory) {
  let total = 0;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) total += await bundleBytes(filename);
    else if (entry.isFile()) total += (await fs.stat(filename)).size;
  }
  return total;
}

async function sample(pid, bundle, started) {
  const before = performance.now();
  const { stdout } = await execute("/usr/bin/python3", [
    path.join(root, "scripts/measure-app.py"), "--pid", String(pid), "--bundle", bundle,
  ], { timeout: 30000 });
  return {
    ...JSON.parse(stdout),
    secondsSinceLaunch: (performance.now() - started) / 1000,
    toolSeconds: (performance.now() - before) / 1000,
  };
}

function healthy(status) {
  return status.online === true && status.accounts.length === 2 && status.accounts.every(account =>
    account.lastSyncAt && !account.syncing && !account.error && !(account.nextRetryAt > Date.now()));
}

const report = {
  date: new Date().toISOString(),
  metric: "Sum of owned app processes kernel ri_phys_footprint charges via proc_pid_rusage RUSAGE_INFO_V0, bytes",
  synthetic: true,
  conditions: {
    accounts: 2,
    notifications: 501,
    workIssues: 1,
    warmupSeconds: 40,
    settleSeconds: 5,
    samplesPerPhase: 10,
    delayAfterSampleSeconds: 1,
    measurementToolTimeAdditional: true,
    order: options.order,
    realCompanyAccounts: false,
  },
  machine: {
    model: (await execute("/usr/sbin/sysctl", ["-n", "hw.model"])).stdout.trim(),
    memoryBytes: Number((await execute("/usr/sbin/sysctl", ["-n", "hw.memsize"])).stdout.trim()),
    osVersion: (await execute("/usr/bin/sw_vers", ["-productVersion"])).stdout.trim(),
    architecture: process.arch,
  },
  versions: {},
  runs: [],
};
for (const kind of runtimes) {
  const executable = path.join(options[kind], "Contents/MacOS/nuuasify");
  report.versions[kind] = {
    binarySHA256: createHash("sha256").update(await fs.readFile(executable)).digest("hex"),
    bundleBytes: await bundleBytes(options[kind]),
    ...(kind === "electron" ? {
      asarSHA256: createHash("sha256").update(await fs.readFile(
        path.join(options[kind], "Contents/Resources/app.asar"),
      )).digest("hex"),
    } : {}),
  };
}
const save = () => fs.writeFile(path.join(options.output, "result.json"), JSON.stringify(report, null, 2));
await save();

async function trial(kind, index, soak = false) {
  const bundle = options[kind];
  const executable = path.join(bundle, "Contents/MacOS/nuuasify");
  const profile = await fs.mkdtemp("/tmp/nuu-bench-");
  const script = path.join(profile, "noop.js");
  const fixture = path.join(profile, "fixture.json");
  const run = { runtime: kind, trial: index, soak, phases: [], cleaned: false };
  report.runs.push(run);
  let server;
  let pid;
  let owned = [];
  let before;
  let launchAttempted = false;
  try {
    server = await startFixture(profile, kind === "electron"
      ? path.join(options.native, "Contents/MacOS/nuuasify") : executable,
    { failureCount: 0, itemCount: 500 });
    let electronFixture;
    let inspectorPort;
    if (kind === "electron") {
      electronFixture = JSON.parse(await fs.readFile(path.join(profile, "accounts.json"), "utf8"));
      // The historical binary has no fixture hook. Start without credentials,
      // then attach synthetic session accounts through its loopback debugger.
      await fs.writeFile(path.join(profile, "accounts.json"), JSON.stringify({
        accounts: [], settings: electronFixture.settings,
      }), { mode: 0o600 });
      const reservation = net.createServer();
      await new Promise((resolve, reject) => {
        reservation.once("error", reject);
        reservation.listen(0, "127.0.0.1", resolve);
      });
      inspectorPort = reservation.address().port;
      await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    }
    await fs.writeFile(script, "void 0;", { mode: 0o600 });
    await fs.writeFile(fixture, JSON.stringify(server.configuration), { mode: 0o600 });
    before = new Set((await processes()).map(item => item.pid));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !name.startsWith("NUUASIFY_") && !["NODE_OPTIONS", "ELECTRON_RUN_AS_NODE"].includes(name)));
    const args = ["-n", "-g", "-a", bundle];
    const testEnvironment = {
      NUUASIFY_TEST_USER_DATA: profile,
      NUUASIFY_TEST_SCRIPT: script,
      NUUASIFY_TEST_FIXTURE: fixture,
    };
    for (const [name, value] of Object.entries(testEnvironment)) args.push("--env", `${name}=${value}`);
    args.push("--stdout", path.join(profile, "stdout.log"), "--stderr", path.join(profile, "stderr.log"), "--args", "--background");
    if (inspectorPort) args.push(`--inspect=127.0.0.1:${inspectorPort}`);
    const started = performance.now();
    launchAttempted = true;
    await execute("/usr/bin/open", args, { env });
    pid = await waitFor(async () => {
      const candidates = (await processes()).filter(item => !before.has(item.pid) && item.executable === executable);
      return candidates.length === 1 ? candidates[0].pid : false;
    }, "owned app starts");
    run.pid = pid;
    run.startedAt = new Date(Date.now() - (performance.now() - started)).toISOString();
    if (kind === "electron") {
      run.fixtureAdapter = await attachElectronFixture({
        profile, inspectorPort, configuration: server.configuration, fixtureStore: electronFixture,
      });
    }
    await waitFor(async () => {
      try {
        run.lastStatus = await call(profile, "status");
        delete run.lastStatusError;
        return healthy(run.lastStatus);
      } catch (error) {
        run.lastStatusError = error.message;
        return false;
      }
    }, "healthy isolated fixture");
    const work = await call(profile, "work");
    assert.equal(work.total, 1);
    assert.equal(work.items[0].key, "DEMO-1");
    run.workItemsVerified = work.total;
    await delay(Math.max(0, 40000 - (performance.now() - started)));
    if (soak) {
      const end = performance.now() + options.soakSeconds * 1000;
      let iteration = 0;
      while (performance.now() < end) {
        const state = iteration % 2 === 0 ? "show" : "hide";
        await call(profile, state);
        await call(profile, "work");
        await call(profile, "context", { key: "DEMO-1", site: "team.atlassian.net", full: true });
        await delay(5000);
        const current = await sample(pid, bundle, started);
        owned = current.processes;
        run.phases.push({ state, samples: [current], status: await call(profile, "status") });
        assert.ok(healthy(run.phases.at(-1).status));
        await save();
        console.log(JSON.stringify({ runtime: kind, soakSeconds: Math.round(current.secondsSinceLaunch), footprintBytes: current.footprintBytes }));
        iteration += 1;
        await delay(Math.min(25000, Math.max(0, end - performance.now())));
      }
    } else {
      for (const state of ["hide", "show"]) {
        await call(profile, state);
        await delay(5000);
        const phase = { state, samples: [] };
        run.phases.push(phase);
        for (let count = 0; count < 10; count++) {
          const current = await sample(pid, bundle, started);
          owned = current.processes;
          phase.samples.push(current);
          await save();
          await delay(1000);
        }
        phase.status = await call(profile, "status");
        assert.ok(healthy(phase.status));
        assert.equal(phase.status.notifications, 501);
        console.log(JSON.stringify({ runtime: kind, trial: index, state, bytes: phase.samples.map(item => item.footprintBytes) }));
      }
    }
    run.providerMetrics = JSON.parse(await fs.readFile(path.join(profile, "metrics.json"), "utf8"));
    assert.equal(run.providerMetrics.unexpectedNetwork, 0);
  } finally {
    try {
      // Recover only a newly launched process with this exact executable path.
      if (!pid && launchAttempted) {
        const candidates = (await processes()).filter(item => !before.has(item.pid) && item.executable === executable);
        if (candidates.length === 1) pid = candidates[0].pid;
        else if (candidates.length > 1) throw new Error(`Ambiguous owned launch; preserved profile ${profile}`);
      }
      if (pid) {
        let current = await processes();
        if (current.some(item => item.pid === pid && item.executable === executable)) process.kill(pid, "SIGTERM");
        await waitFor(async () => !(await processes()).some(item => item.pid === pid && item.executable === executable), "owned app exits", 10).catch(async () => {
          run.forcedTermination = true;
          if ((await processes()).some(item => item.pid === pid && item.executable === executable)) process.kill(pid, "SIGKILL");
        });
        await delay(1000);
        current = await processes();
        for (const member of owned) {
          if (current.some(item => item.pid === member.pid && item.executable === member.executable)) process.kill(member.pid, "SIGTERM");
        }
        await waitFor(async () => !(await processes()).some(item =>
          (!before.has(item.pid) && item.executable.startsWith(bundle + "/")) ||
          owned.some(member => item.pid === member.pid && item.executable === member.executable)), "owned helper exits", 10);
      }
      assert.equal((await processes()).some(item => item.executable === executable &&
        (item.pid === pid || (launchAttempted && !before.has(item.pid)))), false, "Owned app remains; preserve its test profile");
      run.socketRemovedBeforeProfileCleanup = !(await fs.stat(path.join(profile, "agent/control.sock")).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      }));
      assert.ok(run.socketRemovedBeforeProfileCleanup, "Owned app did not remove its control socket");
    } finally {
      // A failed ownership check still closes our provider and preserves the profile.
      await server?.close();
    }
    run.providerMetrics = await fs.readFile(path.join(profile, "metrics.json"), "utf8").then(JSON.parse).catch(() => null);
    await fs.rm(profile, { recursive: true, force: true });
    run.cleaned = true;
    await save();
  }
}

try {
  for (const [index, kind] of report.conditions.order.entries()) await trial(kind, index + 1);
  if (options.soakSeconds) await trial("native", options.order.length + 1, true);
  report.complete = true;
  await save();
} catch (error) {
  report.error = error.message;
  await save();
  throw error;
}
