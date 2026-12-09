// Real packaged Swift/Rust host and private socket; provider and tracked job are synthetic.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startFixture } from "./synthetic-provider.mjs";
import { checkBundledRuntime } from "./release-check.mjs";

const execute = promisify(execFile);
const appRoot = fileURLToPath(new URL("../", import.meta.url));
const toolNames = ["get_status", "list_notifications", "get_work", "get_ticket_context", "get_brief", "get_orca_status", "report_orca_result"].sort();
const jobId = "bc72baef-3063-4f53-b454-990b8f89f00a";

function options(args) {
  const result = { app: path.join(appRoot, "native/build/nuuasify.app"), sdk: null, output: null };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (["--app", "--sdk", "--output"].includes(arg) && args[index + 1]) result[arg.slice(2)] = path.resolve(args[++index]);
    else throw new Error("Usage: smoke-mcp-native.mjs [--app APP] [--sdk SDK_DIRECTORY] [--output JSON_FILE]");
  }
  return result;
}
async function waitFor(check, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await delay(40);
  }
  throw new Error(`Timed out: ${label}`);
}
function ownedProcess(command, args, env, stdio = "ignore") {
  const child = spawn(command, args, { env, stdio });
  const exited = new Promise((resolve, reject) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
    child.once("error", reject);
  });
  return {
    child, exited,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        if (!(await Promise.race([exited.then(() => true), delay(3000).then(() => false)]))) { child.kill("SIGKILL"); await exited; }
      }
    },
  };
}
function rpcClient(launcher, env) {
  const process = ownedProcess(launcher, ["mcp"], env, ["pipe", "pipe", "pipe"]);
  const messages = [], pending = new Map();
  let buffer = "", nextId = 1, failure = null;
  const fail = error => { failure = error; for (const request of pending.values()) request.reject(error); pending.clear(); };
  process.child.stdout.setEncoding("utf8");
  process.child.stdout.on("data", chunk => {
    buffer += chunk;
    try {
      assert.ok(Buffer.byteLength(buffer) <= 8 * 1024 * 1024, "Unbounded MCP output.");
      assert.equal(buffer.includes("synthetic-only-token"), false, "MCP exposed a credential.");
      for (let newline; (newline = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        const message = JSON.parse(line);
        assert.equal(message.jsonrpc, "2.0", "Non-protocol stdout.");
        messages.push(message);
        const request = pending.get(message.id);
        if (request) { pending.delete(message.id); request.resolve(message); }
      }
    } catch { fail(new Error("Invalid or unsafe MCP stdout.")); }
  });
  // Drain stderr without retaining provider data or credentials.
  process.child.stderr.resume();
  process.child.stdin.on("error", () => {});
  process.exited.then(() => { if (pending.size) fail(new Error("MCP exited with pending requests.")); }, fail);
  return {
    ...process, messages,
    notify(method, params) { process.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`); },
    request(method, params) {
      if (failure) return Promise.reject(failure);
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP request timed out: ${method}`)); }, 20000);
        pending.set(id, { resolve(value) { clearTimeout(timer); resolve(value); }, reject(error) { clearTimeout(timer); reject(error); } });
        process.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
      });
    },
    async finish() {
      process.child.stdin.end();
      const result = await Promise.race([process.exited, delay(3000).then(() => { throw new Error("MCP did not exit on EOF."); })]);
      assert.equal(result.code, 0);
      assert.equal(buffer, "", "Incomplete MCP output at EOF.");
      if (failure) throw failure;
    },
  };
}
function content(result) {
  assert.equal(result.isError ?? false, false, "MCP tool returned an error.");
  assert.ok(result.structuredContent && typeof result.structuredContent === "object");
  assert.deepEqual(JSON.parse(result.content.find(item => item.type === "text").text), result.structuredContent);
  return result.structuredContent;
}
async function officialClients(sdk, launcher, env) {
  if (!sdk) return { result: "skipped", reason: "Supply --sdk DIRECTORY containing the official MCP client package." };
  const require = createRequire(path.join(sdk, "package.json"));
  const { Client } = await import(pathToFileURL(require.resolve("@modelcontextprotocol/client")).href);
  const { StdioClientTransport } = await import(pathToFileURL(require.resolve("@modelcontextprotocol/client/stdio")).href);
  const versions = [];
  for (const modern of [false, true]) {
    const client = new Client({ name: "nuuasify-smoke", version: "1.0.0" }, modern ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {});
    const transport = new StdioClientTransport({ command: launcher, args: ["mcp"], env, stderr: "pipe" });
    transport.stderr?.resume();
    try {
      await client.connect(transport);
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), toolNames);
      const state = content(await client.callTool({ name: "get_status", arguments: {} }));
      assert.equal(state.accounts.length, 3);
      assert.equal(state.desktopBanners.enabled, false);
      const grouped = content(await client.callTool({ name: "list_notifications", arguments: { product: "jira", grouped: true, unread: true, query: "QA", limit: 1 } }));
      assert.equal(grouped.notificationTotal, 4);
      const reactions = content(await client.callTool({ name: "list_notifications", arguments: { product: "figma", eventType: "reaction" } }));
      assert.deepEqual(reactions.items.map(item => item.eventType), ["reaction"]);
      assert.equal((await client.callTool({ name: "report_orca_result", arguments: { jobId: "94a033be-c56f-4e59-91ba-dc1fc3d444d4", outcome: "completed" } })).isError, true);
      versions.push(modern ? "2026-07-28" : "legacy-initialize");
    } finally { await client.close(); }
  }
  return { result: "passed", versions };
}

async function main() {
  if (process.platform !== "darwin") throw new Error("Packaged native MCP smoke requires macOS.");
  const settings = options(process.argv.slice(2));
  await checkBundledRuntime(settings.app);
  const executable = path.join(settings.app, "Contents/MacOS/nuuasify");
  const profile = await fs.mkdtemp("/tmp/nuu-mcp-");
  await fs.chmod(profile, 0o700);
  const launcher = path.join(profile, "bin/nuuasify");
  let provider, host;
  const clients = [];
  const cleanup = { appStopped: false, clientsStopped: false, providerClosed: false, profileRemoved: false };
  let summary;
  try {
    provider = await startFixture(profile, executable, { failureCount: 0, includeWorkflow: true, includeFigma: true });
    const fixture = path.join(profile, "fixture.json"), script = path.join(profile, "commands.json");
    await fs.writeFile(fixture, JSON.stringify(provider.configuration), { mode: 0o600 });
    await fs.writeFile(script, "[]", { mode: 0o600 });
    await fs.mkdir(path.join(profile, "agent"), { mode: 0o700 });
    await fs.writeFile(path.join(profile, "agent/orca-workflow.json"), JSON.stringify({
      version: 1, revision: 1, configRevision: 1,
      config: { enabled: false, assignmentAction: "prepare", reviewAction: "prepare", agent: "codex", jiraRoutes: [] },
      baselines: {}, seen: [], jobs: [{
        id: jobId, key: "synthetic-mcp-job", kind: "review", accountId: "sample-gitlab", reference: "https://git.example.test/team/repo/-/merge_requests/7",
        title: "Synthetic MCP result", host: "git.example.test", project: "team/repo", iid: 7, headSha: "", status: "started", message: "",
        action: "agent", repoId: "22a3406c-8d0a-43e6-a18c-c22f9bff7dc4", reportReceived: false,
        worktreeId: "synthetic-worktree", worktreePath: "/synthetic/worktree", agentHandle: "synthetic-agent", promptOutcome: "journaled", reused: false,
      }],
    }), { mode: 0o600 });
    const env = { ...process.env, PATH: "/usr/bin:/bin", NUUASIFY_TEST_USER_DATA: profile, NUUASIFY_TEST_SCRIPT: script, NUUASIFY_TEST_FIXTURE: fixture, NUUASIFY_SOCKET_PATH: path.join(profile, "agent/control.sock") };
    for (const key of ["NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE"]) delete env[key];
    async function cli(...args) {
      let stdout;
      try { ({ stdout } = await execute(executable, args, { env, timeout: 20000, maxBuffer: 4 * 1024 * 1024 })); }
      catch { throw new Error("Synthetic native CLI failed."); }
      assert.equal(stdout.includes("synthetic-only-token"), false);
      const envelope = JSON.parse(stdout); assert.equal(envelope.ok, true); return envelope.result;
    }
    await cli("--install-cli", "--bin-dir", path.dirname(launcher), "--no-path");
    host = ownedProcess(executable, ["--background"], env);
    await waitFor(async () => {
      assert.equal(host.child.exitCode, null);
      return (await cli("--cli", "doctor")).appRunning;
    }, "private app socket");
    await cli("--cli", "refresh");
    const rpc = rpcClient(launcher, env); clients.push(rpc);
    const initialized = await rpc.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "native-smoke", version: "1.0.0" } });
    assert.equal(initialized.result.protocolVersion, "2025-11-25");
    rpc.notify("notifications/initialized");
    const listed = (await rpc.request("tools/list", {})).result;
    assert.deepEqual(listed.tools.map(tool => tool.name).sort(), toolNames);
    for (const tool of listed.tools) assert.equal(tool.inputSchema.additionalProperties, false);
    const call = async (name, args = {}) => {
      const response = await rpc.request("tools/call", { name, arguments: args });
      assert.equal(response.error, undefined); return response.result;
    };
    const status = content(await call("get_status"));
    assert.equal(status.accounts.length, 3);
    assert.equal(status.desktopBanners.enabled, false);
    assert.equal(status.desktopBanners.kinds.mentions, true);
    assert.equal(status.desktopBanners.kinds.figmaReactions, false);
    const fileIssues = status.accounts.find(account => account.provider === "figma").figmaFileIssues;
    assert.deepEqual(fileIssues, [{ position: 2, reason: "forbidden" }]);
    const privateFieldsAbsent = !/SyntheticWorking|SyntheticRestricted|encryptedToken/.test(JSON.stringify(status));
    assert.equal(privateFieldsAbsent, true);
    const figma = { product: "figma", unread: true };
    const reactions = content(await call("list_notifications", { ...figma, eventType: "reaction" }));
    const replies = content(await call("list_notifications", { ...figma, eventType: "reply" }));
    const reactionTypes = reactions.items.map(item => item.eventType);
    const replyTypes = replies.items.map(item => item.eventType);
    assert.deepEqual(reactionTypes, ["reaction"]);
    assert.deepEqual(replyTypes, ["reply"]);
    const grouped = content(await call("list_notifications", { product: "jira", accountId: "sample-atlassian", grouped: true, unread: true, query: "QA", limit: 1 }));
    assert.equal(grouped.total, 1); assert.equal(grouped.notificationTotal, 4);
    assert.equal(grouped.items[0].count, 4);
    const groupedMention = content(await call("list_notifications", { product: "jira", grouped: true, unread: true, eventType: "mentioned" }));
    assert.equal(groupedMention.items[0].count, 4);
    assert.deepEqual(groupedMention.items[0].notificationIds, grouped.items[0].notificationIds);
    assert.equal(Object.hasOwn(groupedMention.items[0], "eventType"), false);
    const invalidRejected = (await call("list_notifications", { eventType: " " })).isError;
    assert.equal(invalidRejected, true);
    const work = content(await call("get_work", { view: "all", refresh: true }));
    assert.ok(work.items.some(card => card.key === "DEMO-1"));
    const context = content(await call("get_ticket_context", { key: "DEMO-1", full: true, accountId: "sample-atlassian" }));
    assert.equal(context.full, true); assert.equal(context.card.key, "DEMO-1");
    content(await call("get_brief", { limit: 1 }));
    const tracked = content(await call("get_orca_status"));
    assert.equal(tracked.config.enabled, false); assert.equal(tracked.jobs.length, 1);
    const report = { jobId, outcome: "completed", message: "synthetic MCP completed" };
    const completed = content(await call("report_orca_result", report));
    assert.equal(completed.jobs[0].status, "completed"); assert.equal(completed.jobs[0].reportReceived, true);
    assert.equal(content(await call("report_orca_result", report)).revision, completed.revision);
    assert.equal((await call("report_orca_result", { jobId: "94a033be-c56f-4e59-91ba-dc1fc3d444d4", outcome: "completed" })).isError, true);
    assert.equal((await call("get_work", { command: "read" })).isError, true);
    assert.equal((await rpc.request("tools/call", { name: "read", arguments: {} })).error.code, -32602);
    assert.equal((await rpc.request("arbitrary/command", {})).error.code, -32601);
    assert.deepEqual((await rpc.request("ping", {})).result, {});
    await rpc.finish();
    assert.equal(host.child.exitCode, null, "MCP EOF stopped the desktop app.");
    const sdk = await officialClients(settings.sdk, launcher, env);
    const metrics = await waitFor(async () => { try { return JSON.parse(await fs.readFile(path.join(profile, "metrics.json"), "utf8")); } catch { return false; } }, "provider metrics");
    assert.deepEqual(metrics.readMutations, []); assert.equal(metrics.unexpectedNetwork, 0);
    assert.ok(metrics.contextReads > 0);
    const current = await cli("--cli", "orca", "status");
    assert.equal(current.config.enabled, false); assert.equal(current.jobs.length, 1);
    await host.stop(); cleanup.appStopped = true;
    const offline = rpcClient(launcher, env); clients.push(offline);
    await offline.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "offline-smoke", version: "1.0.0" } });
    offline.notify("notifications/initialized");
    assert.equal((await offline.request("tools/call", { name: "get_status", arguments: {} })).result.isError, true);
    assert.deepEqual((await offline.request("ping", {})).result, {});
    assert.equal((await cli("--cli", "doctor")).appRunning, false, "MCP auto-launched the desktop app.");
    await offline.finish();
    const observations = {
      status: { enabled: status.desktopBanners.enabled, mentions: status.desktopBanners.kinds.mentions, fileIssue: fileIssues[0].position, privateFieldsAbsent },
      figma: { reactionTypes, replyTypes },
      grouped: { jiraGroupCount: groupedMention.items[0].count, invalidRejected },
    };
    summary = { result: "passed", tools: toolNames, protocol: "passed", mapping: "passed", socket: "passed", isolation: "passed", eof: "passed", offline: "passed", sdk, observations, realAgentStarted: false, realWorktreeCreated: false, syntheticOnly: true, cleanup };
  } finally {
    const failures = [];
    async function clean(key, operation) {
      try { await operation(); cleanup[key] = true; }
      catch { failures.push(key); }
    }
    await clean("clientsStopped", async () => {
      const results = await Promise.allSettled(clients.map(client => client.stop()));
      if (results.some(result => result.status === "rejected")) throw new Error("MCP client cleanup failed.");
    });
    await clean("appStopped", async () => { await host?.stop(); });
    await clean("providerClosed", async () => { await provider?.close(); });
    await clean("profileRemoved", () => fs.rm(profile, { recursive: true, force: true }));
    if (failures.length) throw new Error(`Smoke cleanup failed: ${failures.join(", ")}`);
  }
  if (settings.output) await fs.writeFile(settings.output, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify(summary));
}
await main();
