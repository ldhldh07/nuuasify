#!/usr/bin/env node
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";

export const HELP = `nuuasify — local agent CLI (JSON output)

nuuasify status
nuuasify list [--product jira|confluence|gitlab|bitbucket] [--unread]
              [--query TEXT] [--account ID] [--limit 1..200]
nuuasify refresh
nuuasify work [--all|--reviews] [--query TEXT] [--limit 1..200] [--refresh]
nuuasify context ISSUE_KEY [--site HOST] [--refresh]
nuuasify open NOTIFICATION_ID [--account ID]
nuuasify read|unread NOTIFICATION_ID... --account ID
nuuasify show|hide

open only opens the original URL; read/unread explicitly update the service.
GitLab does not support unread. Tokens and encrypted credentials are never returned.
The desktop app must be running. List/status return the current cache.
work returns my assigned work and unread mentions; --reviews selects review requests.
--all includes all collected ticket/MR cards.
context reads an existing ticket card. --site selects a Jira host for duplicate keys.
Work/context are read-only and share the app cache. --refresh respects cooldowns.
Use --help for this message. All commands emit JSON; errors exit with code 1.
`;

export function parseArguments(argv) {
  const command = argv[0] || "status";
  if (["--help", "-h", "help"].includes(command) || argv.includes("--help"))
    return { help: true };
  if (
    ![
      "status",
      "list",
      "refresh",
      "work",
      "context",
      "open",
      "read",
      "unread",
      "show",
      "hide",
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
    if (["--all", "--reviews"].includes(value) && command === "work") {
      params[value === "--all" ? "all" : "reviews"] = true;
      continue;
    }
    if (value === "--refresh" && ["work", "context"].includes(command)) {
      params.refresh = true;
      continue;
    }
    if (value === "--unread" && command === "list") {
      params.unread = true;
      continue;
    }
    if (options[value]) {
      const key = options[value];
      if (
        !(
          (command === "list" && key !== "site") ||
          (command === "work" && ["query", "limit"].includes(key)) ||
          (command === "context" && key === "site") ||
          (key === "accountId" && ["open", "read", "unread"].includes(command))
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
  if (params.all && params.reviews) throw new Error("--all and --reviews cannot be combined.");
  return { command, params };
}

export function sendCommand(request, socketPath) {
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
    socket.setTimeout(180000, () =>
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

async function main() {
  try {
    const request = parseArguments(process.argv.slice(2));
    if (request.help) {
      process.stdout.write(HELP);
      return;
    }
    const socketPath =
      process.env.NUUASIFY_SOCKET_PATH ||
      path.join(
        os.homedir(),
        "Library/Application Support/Nudge/agent/control.sock",
      );
    const result = await sendCommand(request, socketPath);
    process.stdout.write(JSON.stringify({ ok: true, result }) + "\n");
  } catch (error) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: error.message }) + "\n",
    );
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
