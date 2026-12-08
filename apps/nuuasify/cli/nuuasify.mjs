#!/usr/bin/env node
import net from "node:net";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { realpathSync, existsSync } from "node:fs";

export const HELP = `nuuasify — local agent CLI (JSON output)

nuuasify status
nuuasify doctor
nuuasify mcp
nuuasify start
nuuasify list [--product jira|confluence|gitlab|bitbucket|figma] [--unread]
              [--query TEXT] [--account ID] [--limit 1..200] [--grouped]
nuuasify refresh
nuuasify retry --account ID
nuuasify work [--all|--reviews|--attention] [--query TEXT] [--limit 1..200] [--refresh]
nuuasify context ISSUE_KEY [--full] [--site HOST] [--account ID] [--refresh]
nuuasify brief [--limit 1..200] [--refresh]
nuuasify open NOTIFICATION_ID [--account ID] [--group]
nuuasify read|unread NOTIFICATION_ID... --account ID [--group]
nuuasify show|hide
nuuasify orca [status|discover]
nuuasify orca retry JOB_UUID
nuuasify orca report JOB_UUID --outcome completed|failed|needs-input [--message TEXT]

open only opens the original URL; read/unread explicitly update the service.
GitLab does not support unread. Tokens and encrypted credentials are never returned.
The desktop app must be running. Use start to launch it in the background.
doctor reports local installation/connection health without exposing account data.
List/status return the current cache. list --grouped returns complete cached Jira
activity groups; other notifications stay individual. No additional API calls.
--group expands a notification to its cached Jira activity within the same account.
open --group prefers a comment link and still does not mark anything read.
read/unread --group updates all members (maximum 100 unique notifications).
retry reconnects one account, bypassing ordinary backoff but preserving 429/Retry-After.
These activity/retry options require the current native app.
work returns my assigned work and unread mentions; --reviews selects review requests.
--all includes all collected ticket/MR cards; --attention selects explicit follow-ups.
context reads an existing ticket card; --full also fetches description/recent comments
for tickets outside that list. Select a connected Jira host/account with --site/--account.
brief groups current work, reviews, unread explicit mentions and attention items.
Business queries are read-only; --full uses a separate bounded cache.
--refresh respects cooldowns and server retry deadlines.
orca requires the current native app. Configure automation and repository routes in Settings.
status/discover read integration state; retry only retries a safely retryable tracked job.
report sends an explicit agent result to the app; it never changes remote notification read state.
Unknown launch outcomes must be inspected in Orca instead of blindly retried.
mcp serves MCP JSON-RPC over stdin/stdout using the running desktop app's local socket.
It exposes bounded read-only queries and explicit results for known Orca jobs only.
It does not launch the app, mark notifications read, or change automation settings.
Use --help for this message. Other commands emit JSON; errors exit with code 1.
`;

function parseOrcaArguments(argv) {
  const args = argv.filter(argument => argument !== "--json");
  const action = args[0] || "status";
  if (!["status", "discover", "retry", "report"].includes(action))
    throw new Error("Unknown Orca action. Use status, discover, retry or report.");
  const params = { action };
  let index = 1;
  if (["retry", "report"].includes(action)) {
    const job = args[index++];
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(job || ""))
      throw new Error("Orca retry/report requires one job UUID.");
    params.jobId = job;
  }
  while (index < args.length) {
    const option = args[index++];
    const key = action !== "report" ? null : option === "--outcome" ? "outcome" : option === "--message" ? "message" : null;
    if (!key) throw new Error(`Unsupported argument for orca ${action}: ${option}.`);
    if (params[key] !== undefined) throw new Error(`Duplicate option: ${option}.`);
    const value = args[index++];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${option}.`);
    if (value.includes("\0") || Buffer.byteLength(value, "utf8") > 2000)
      throw new Error("Orca report text must be at most 2000 UTF-8 bytes without NUL.");
    params[key] = value;
  }
  if (action === "report") {
    if (!["completed", "failed", "needs-input"].includes(params.outcome))
      throw new Error("Orca report requires --outcome completed|failed|needs-input.");
    params.message ??= "";
  }
  return { command: "orca", params };
}

export function parseArguments(argv) {
  const command = argv[0] || "status";
  if (["--help", "-h", "help"].includes(command) || argv.includes("--help"))
    return { help: true };
  if (command === "mcp") {
    if (argv.length !== 1) throw new Error("mcp accepts no arguments. Run nuuasify mcp --help.");
    return { command: "mcp", params: {} };
  }
  if (command === "orca") return parseOrcaArguments(argv.slice(1));
  if (
    ![
      "status",
      "doctor",
      "start",
      "list",
      "refresh",
      "work",
      "context",
      "brief",
      "open",
      "read",
      "unread",
      "show",
      "hide",
      "retry",
    ].includes(command)
  )
    throw new Error("Unknown command. Run nuuasify --help.");
  const params = {},
    ids = [];
  const options = {
    "--product": "product",
    "--query": "query",
    "--account": "accountId",
    "--limit": "limit",
    "--site": "site",
  };
  for (let index = 1; index < argv.length; index++) {
    const value = argv[index];
    if (value === "--json") continue;
    if (["--all", "--reviews", "--attention"].includes(value) && command === "work") {
      params[value.slice(2)] = true;
      continue;
    }
    if (value === "--refresh" && ["work", "context", "brief"].includes(command)) {
      params.refresh = true;
      continue;
    }
    if (value === "--full" && command === "context") { params.full = true; continue; }
    if (["--unread", "--grouped"].includes(value) && command === "list") {
      params[value.slice(2)] = true;
      continue;
    }
    if (value === "--group" && ["open", "read", "unread"].includes(command)) {
      params.group = true;
      continue;
    }
    if (options[value]) {
      const key = options[value];
      if (
        !(
          (command === "list" && key !== "site") ||
          (command === "work" && ["query", "limit"].includes(key)) ||
          (command === "context" && ["site", "accountId"].includes(key)) ||
          (command === "brief" && key === "limit") ||
          (key === "accountId" && ["open", "read", "unread", "retry"].includes(command))
        )
      )
        throw new Error(`Option ${value} is not supported for ${command}.`);
      const next = argv[++index];
      if (!next || next.startsWith("--"))
        throw new Error(`Missing value for ${value}.`);
      if (params[key] !== undefined)
        throw new Error(`Duplicate option: ${value}.`);
      params[key] = key === "limit" ? Number(next) : next;
    } else if (value.startsWith("-"))
      throw new Error(`Unknown option: ${value}.`);
    else ids.push(value);
  }
  if (command === "context") {
    if (ids.length !== 1 || !/^[a-z][a-z0-9_]{0,49}-\d{1,15}$/i.test(ids[0])) throw new Error("context requires one Jira issue key.");
    params.key = ids[0].toUpperCase();
  } else if (command === "open") {
    if (ids.length !== 1) throw new Error("open requires one notification ID.");
    params.id = ids[0];
  } else if (["read", "unread"].includes(command)) {
    if (!ids.length || !params.accountId)
      throw new Error(
        "read/unread requires notification IDs and --account ID.",
      );
    params.ids = ids;
  } else if (ids.length)
    throw new Error(`Unexpected arguments for ${command}.`);
  if (
    params.limit !== undefined &&
    (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > 200)
  )
    throw new Error("--limit must be 1..200.");
  if ([params.all,params.reviews,params.attention].filter(Boolean).length>1) throw new Error("--all, --reviews and --attention cannot be combined.");
  if (command === "retry" && !params.accountId) throw new Error("retry requires --account ID.");
  if (command === "context" && params.accountId && !params.full) throw new Error("context --account requires --full.");
  return { command, params };
}

export function sendCommand(request, socketPath, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = Buffer.alloc(0);
    let settled = false;
    const fail = (error) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(error);
      }
    };
    socket.once("connect", () => socket.write(JSON.stringify(request) + "\n"));
    socket.once("error", (error) =>
      fail(
        new Error(
          ["ENOENT", "ECONNREFUSED"].includes(error.code)
            ? "nuuasify app is not running. Open the desktop app and retry."
            : "Cannot connect to the local nuuasify app.",
        ),
      ),
    );
    socket.setTimeout(timeoutMs, () =>
      fail(
        new Error(
          "Request timed out. The operation may still be running; check status before retrying.",
        ),
      ),
    );
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 4 * 1024 * 1024)
        return fail(new Error("Response is too large; use a smaller --limit."));
      if (!buffer.includes(10)) return;
      try {
        const response = JSON.parse(
          buffer.subarray(0, buffer.indexOf(10)).toString("utf8"),
        );
        if (
          !response ||
          typeof response !== "object" ||
          typeof response.ok !== "boolean"
        )
          throw new Error("Invalid response envelope.");
        settled = true;
        socket.destroy();
        if (response.ok) resolve(response.result);
        else reject(new Error(response.error || "Command failed."));
      } catch {
        fail(new Error("Invalid response from nuuasify."));
      }
    });
    socket.once("end", () => {
      if (!settled)
        fail(
          new Error(
            "nuuasify closed the connection before replying. Check status before retrying.",
          ),
        );
    });
  });
}

const execute = promisify(execFile);
const appPath = process.env.NUUASIFY_APP_PATH || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
async function runMcp() {
  const nativeApp = process.env.NUUASIFY_APP_PATH || (appPath.endsWith(".app") ? appPath : "/Applications/nuuasify.app");
  const executable = path.join(nativeApp, "Contents/MacOS/nuuasify");
  if (!nativeApp.endsWith(".app") || !existsSync(executable))
    throw new Error("Install the current native app first, or set NUUASIFY_APP_PATH to its .app bundle. MCP does not launch the desktop app.");
  const environment = { ...process.env };
  for (const key of ["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_REPL_EXTERNAL_MODULE"])
    delete environment[key];
  const child = spawn(executable, ["--cli", "mcp"], { stdio: "inherit", env: environment });
  const forwardInterrupt = () => child.kill("SIGINT");
  const forwardTermination = () => child.kill("SIGTERM");
  process.on("SIGINT", forwardInterrupt);
  process.on("SIGTERM", forwardTermination);
  try {
    process.exitCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve(code ?? 128 + (os.constants.signals[signal] || 1)));
    });
  } finally {
    process.off("SIGINT", forwardInterrupt);
    process.off("SIGTERM", forwardTermination);
  }
}
async function connectionStatus(socketPath) {
  try {
    const status = await sendCommand({ command: "status", params: {} }, socketPath, 2000);
    return { appRunning: true, appVersion: status.version || status.appVersion || null };
  } catch { return { appRunning: false, appVersion: null }; }
}
async function startApp(socketPath) {
  if ((await connectionStatus(socketPath)).appRunning) return { appRunning: true, started: false };
  if (!appPath.endsWith(".app") || !existsSync(path.join(appPath, "Contents/MacOS/nuuasify")))
    throw new Error("Install the desktop app and its CLI first.");
  const launchEnvironment = { ...process.env };
  // Launch the GUI without CLI runtime flags or inherited Node injection.
  for (const key of ["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_REPL_EXTERNAL_MODULE", "NUUASIFY_RUNTIME", "NUUASIFY_APP_PATH"])
    delete launchEnvironment[key];
  await execute("/usr/bin/open", ["-g", "-a", appPath, "--args", "--background"], { env: launchEnvironment });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if ((await connectionStatus(socketPath)).appRunning) return { appRunning: true, started: true };
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error("App did not become ready. Open nuuasify to check macOS permissions and account setup.");
}

async function main() {
  try {
    const request = parseArguments(process.argv.slice(2));
    if (request.help) {
      process.stdout.write(HELP);
      return;
    }
    if (request.command === "mcp") {
      await runMcp();
      return;
    }
    const socketPath =
      process.env.NUUASIFY_SOCKET_PATH ||
      path.join(
        os.homedir(),
        "Library/Application Support/nuuasify/agent/control.sock",
      );
    let result;
    if (request.command === "doctor") {
      result = { platform: process.platform, appInstalled: appPath.endsWith(".app") && existsSync(path.join(appPath, "Contents/MacOS/nuuasify")), standaloneRuntime: process.env.NUUASIFY_RUNTIME === "tauri", ...(await connectionStatus(socketPath)) };
    } else if (request.command === "start") result = await startApp(socketPath);
    else result = await sendCommand(request, socketPath);
    process.stdout.write(JSON.stringify({ ok: true, result }) + "\n");
  } catch (error) {
    if (process.argv[2] === "mcp") process.stderr.write(`${error.message}\n`);
    else process.stdout.write(JSON.stringify({ ok: false, error: error.message }) + "\n");
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
