import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { HELP, parseArguments } from "../nuuasify.mjs";
const require = createRequire(import.meta.url);
const {
  createControlHandler,
  startControlServer,
} = require("../../electron/ipc/control-server.cjs");
const execute = promisify(execFile);
const cli = fileURLToPath(new URL("../nuuasify.mjs", import.meta.url));

test("CLI parses explicit read actions and rejects ambiguous or invalid arguments", () => {
  assert.deepEqual(parseArguments(["read", "one", "two", "--account", "a"]), {
    command: "read",
    params: { ids: ["one", "two"], accountId: "a" },
  });
  assert.equal(
    parseArguments(["list", "--unread", "--query", "予約", "--limit", "2"])
      .params.limit,
    2,
  );
  assert.throws(() => parseArguments(["read", "one"]), /--account/);
  assert.throws(() => parseArguments(["list", "--limit", "NaN"]), /--limit/);
  assert.throws(
    () => parseArguments(["status", "--account", "a"]),
    /not supported/,
  );
  assert.throws(() => parseArguments(["list", "--query"]), /Missing value/);
  assert.throws(() => parseArguments(["delete-all"]), /Unknown command/);
  assert.deepEqual(parseArguments(["work", "--all", "--query", "예약", "--limit", "5", "--refresh"]), { command: "work", params: { all: true, query: "예약", limit: 5, refresh: true } });
  assert.deepEqual(parseArguments(["brief", "--refresh", "--limit", "3"]),{command:"brief",params:{refresh:true,limit:3}});
  assert.equal(parseArguments(["work","--attention"]).params.attention,true);
  assert.deepEqual(parseArguments(["context","demo-1","--full","--account","a"]),{command:"context",params:{full:true,accountId:"a",key:"DEMO-1"}});
  assert.throws(()=>parseArguments(["context","DEMO-1","--account","a"]),/requires --full/);
  assert.throws(()=>parseArguments(["brief","--query","x"]),/not supported/);
  assert.throws(()=>parseArguments(["work","--attention","--reviews"]),/cannot be combined/);
  assert.deepEqual(parseArguments(["work", "--reviews"]), {command:"work",params:{reviews:true}});
  assert.throws(()=>parseArguments(["work","--reviews","--all"]),/cannot be combined/);
  assert.deepEqual(parseArguments(["context", "demo-1", "--site", "team.atlassian.net"]), { command: "context", params: { key: "DEMO-1", site: "team.atlassian.net" } });
  assert.throws(() => parseArguments(["context", "1 OR key in ()"]), /issue key/);
  assert.throws(() => parseArguments(["work", "--account", "a"]), /not supported/);
  assert.throws(() => parseArguments(["context", "DEMO-1", "--all"]), /Unknown option/);
  assert.throws(() => parseArguments(["list", "--site", "team.atlassian.net"]), /not supported/);
});

test("activity options match the native parser and help", async () => {
  assert.deepEqual(parseArguments(["list", "--grouped", "--unread"]), {command:"list",params:{grouped:true,unread:true}});
  for (const command of ["read","unread"]) {
    assert.deepEqual(parseArguments([command,"one","two","--account","a","--group"]),{command,params:{ids:["one","two"],accountId:"a",group:true}});
  }
  assert.deepEqual(parseArguments(["open","one","--group"]),{command:"open",params:{id:"one",group:true}});
  assert.deepEqual(parseArguments(["retry","--account","a"]),{command:"retry",params:{accountId:"a"}});
  for (const args of [["retry"],["retry","a","--account","a"],["retry","--account"],["retry","--account","a","--account","b"],["retry","--group"],["list","--group"],["read","one","--account","a","--grouped"],["open","one","--read"],["status","--grouped"]]) assert.throws(()=>parseArguments(args),undefined,args.join(" "));
  assert.equal(HELP, await fs.readFile(new URL("../../src-tauri/cli-help.txt",import.meta.url),"utf8"));
});

test("MCP delegates stdio and exit status to the native CLI without JSON wrapping", async t => {
  assert.deepEqual(parseArguments(["mcp"]), { command: "mcp", params: {} });
  assert.deepEqual(parseArguments(["mcp", "--help"]), { help: true });
  for (const args of [["mcp", "--json"], ["mcp", "status"]])
    assert.throws(() => parseArguments(args), /accepts no arguments/);
  const directory = await fs.mkdtemp("/tmp/nuuasify-mcp-cli-");
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const app = `${directory}/Native Fixture.app`;
  await fs.mkdir(`${app}/Contents/MacOS`, { recursive: true });
  await fs.writeFile(`${app}/Contents/MacOS/nuuasify`, `#!/bin/sh
[ "$#" = 2 ] && [ "$1" = --cli ] && [ "$2" = mcp ] || exit 91
[ -z "\${NODE_OPTIONS:-}" ] && [ -z "\${ELECTRON_RUN_AS_NODE:-}" ] || exit 92
printf 'native diagnostics\\n' >&2
cat
exit "\${MCP_FIXTURE_EXIT:-0}"
`, { mode: 0o755 });
  const frame = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n';
  const env = { ...process.env, NUUASIFY_APP_PATH: app, NUUASIFY_SOCKET_PATH: `${directory}/absent.sock`, ELECTRON_RUN_AS_NODE: "1" };
  const execution = execute(process.execPath, [cli, "mcp"], { env });
  execution.child.stdin.end(frame);
  const result = await execution;
  assert.equal(result.stdout, frame);
  assert.equal(result.stderr, "native diagnostics\n");
  const failed = execute(process.execPath, [cli, "mcp"], { env: { ...env, MCP_FIXTURE_EXIT: "7" } });
  failed.child.stdin.end();
  await assert.rejects(failed, error => error.code === 7 && error.stdout === "");
});

test("MCP setup and argument errors leave protocol stdout empty", async () => {
  for (const args of [["mcp"], ["mcp", "unexpected"]]) {
    await assert.rejects(execute(process.execPath, [cli, ...args], {
      env: { ...process.env, NUUASIFY_APP_PATH: "/tmp/nuuasify-mcp-missing.app" },
    }), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, "");
      assert.match(error.stderr, /Install the current native app|accepts no arguments/);
      return true;
    });
  }
});

test("Orca CLI uses a bounded explicit reverse-report contract", () => {
  const job = "12345678-1234-4234-8234-123456789abc";
  assert.deepEqual(parseArguments(["orca"]), {command:"orca",params:{action:"status"}});
  assert.deepEqual(parseArguments(["orca","--json","discover"]), {command:"orca",params:{action:"discover"}});
  assert.deepEqual(parseArguments(["orca","retry",job]), {command:"orca",params:{action:"retry",jobId:job}});
  for (const outcome of ["completed","failed","needs-input"]) {
    assert.deepEqual(parseArguments(["orca","report",job,"--outcome",outcome,"--message","확인이 필요해요\n다음 단계"]), {
      command:"orca",params:{action:"report",jobId:job,outcome,message:"확인이 필요해요\n다음 단계"},
    });
  }
  assert.equal(parseArguments(["orca","report",job,"--outcome","completed"]).params.message, "");
  for (const args of [
    ["orca","delete"], ["orca","status","extra"], ["orca","discover","--account","a"],
    ["orca","retry"], ["orca","retry","bad"], ["orca","retry",job,"--message","x"],
    ["orca","report",job], ["orca","report",job,"--outcome","running"],
    ["orca","report",job,"--outcome","completed","--outcome","failed"],
    ["orca","report",job,"--outcome","completed","--message"],
    ["orca","report",job,"--outcome","completed","--message","한".repeat(667)],
    ["orca","report",job,"--outcome","completed","--message","bad\0text"],
    ["orca","report",job,"--outcome","completed","toString","x"],
  ]) assert.throws(() => parseArguments(args), undefined, args.join(" "));
});

test("Orca reverse report reaches the socket as structured data", async () => {
  const directory = await fs.mkdtemp("/tmp/nuuasify-orca-cli-");
  const socketPath = `${directory}/control.sock`;
  const received = [];
  const server = await startControlServer(socketPath, async request => {
    received.push(request);
    return { acknowledged: true };
  });
  try {
    const job = "12345678-1234-4234-8234-123456789abc";
    const message = "외부 데이터 $(touch /tmp/not-executed) `not-a-command`";
    const response = JSON.parse((await execute(process.execPath, [cli,"orca","report",job,"--outcome","needs-input","--message",message], {
      env:{...process.env,NUUASIFY_SOCKET_PATH:socketPath},
    })).stdout);
    assert.deepEqual(response,{ok:true,result:{acknowledged:true}});
    assert.deepEqual(received,[{command:"orca",params:{action:"report",jobId:job,outcome:"needs-input",message}}]);
  } finally {
    await server.close();
    await fs.rm(directory,{recursive:true,force:true});
  }
});

test("historical Electron server rejects native-only actions instead of silently reading one item", async () => {
  const handler=createControlHandler({service:{snapshot(){throw new Error("must not access state");}}});
  for (const request of [{command:"read",params:{group:true}},{command:"list",params:{grouped:true}},{command:"retry",params:{accountId:"a"}}]) await assert.rejects(handler(request), /네이티브 앱/);
});

test("real CLI subprocess and symlink exchange JSON with the running local server", async () => {
  const directory = await fs.mkdtemp("/tmp/nuuasify-cli-");
  const socketPath = `${directory}/control.sock`;
  const writes = [];
  const notificationId = "opaque-atlassian-id-".repeat(22);
  const service = {
    snapshot: () => ({
      online: true,
      accounts: [{ id: "a", provider: "atlassian", name: "Person" }],
      notifications: [
        {
          id: notificationId,
          accountId: "a",
          product: "jira",
          title: "예약 확인",
          read: false,
          url: "https://example.com",
        },
      ],
    }),
    refresh: async () => {},
    markRead: async (...args) => writes.push(args),
  };
  const server = await startControlServer(
    socketPath,
    createControlHandler({
      service,
      getWork: async () => ({ online: true, accounts: [{ provider: "atlassian", issues: [{ key: "DEMO-1", title: "Work", assignedToMe: true, statusCategory: "indeterminate", url: "https://team.atlassian.net/browse/DEMO-1" }] }] }),
      getFullContext:async key=>({work:{online:true,accounts:[{provider:"atlassian",lastSyncAt:1234,issues:[{key,title:"Outside",url:`https://team.atlassian.net/browse/${key}`}]}]},description:{text:"Full description",truncated:false},comments:{items:[],total:0,truncated:false,unavailable:false},fetchedAt:1234,stale:false}),
      version: "test",
      openExternal: async () => {},
      show() {},
      hide() {},
    }),
  );
  const env = { ...process.env, NUUASIFY_SOCKET_PATH: socketPath };
  try {
    const list = JSON.parse(
      (
        await execute(
          process.execPath,
          [cli, "list", "--query", "예약", "--unread", "--limit", "1"],
          { env },
        )
      ).stdout,
    );
    assert.equal(list.result.items[0].id, notificationId);
    await execute(process.execPath, [cli, "open", notificationId], { env });
    assert.equal(writes.length, 0);
    await execute(
      process.execPath,
      [cli, "read", notificationId, "--account", "a"],
      {
        env,
      },
    );
    assert.deepEqual(writes, [["a", [notificationId], true]]);
    const link = `${directory}/nuuasify`;
    await fs.symlink(cli, link);
    const status = JSON.parse(
      (await execute(process.execPath, [link, "status"], { env })).stdout,
    );
    assert.equal(status.result.version, "test");
    const work = JSON.parse((await execute(process.execPath, [link, "work", "--all", "--query", "Work"], { env })).stdout);
    assert.equal(work.result.items[0].key, "DEMO-1");
    const context = JSON.parse((await execute(process.execPath, [link, "context", "DEMO-1"], { env })).stdout);
    assert.equal(context.result.card.issue.assignedToMe, true);
    assert.equal(context.result.readOnly, true);
    const brief=JSON.parse((await execute(process.execPath,[link,"brief","--limit","1"],{env})).stdout);
    assert.equal(brief.result.summary.work,1);assert.equal(brief.result.sections.work.items.length,1);
    const attention=JSON.parse((await execute(process.execPath,[link,"work","--attention"],{env})).stdout);
    assert.equal(attention.result.view,"attention");assert.equal(attention.result.total,0);
    assert.equal(writes.length, 1);
  } finally {
    await server.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("CLI reports a missing desktop app as JSON and a nonzero exit code", async () => {
  await assert.rejects(
    execute(process.execPath, [cli, "status"], {
      env: {
        ...process.env,
        NUUASIFY_SOCKET_PATH: "/tmp/nuuasify-nonexistent.sock",
      },
    }),
    (error) => {
      const result = JSON.parse(error.stdout);
      assert.equal(result.ok, false);
      assert.match(result.error, /not running/);
      return true;
    },
  );
});

test("doctor works with no running app and start reuses an existing app without opening a window", async t => {
  assert.deepEqual(parseArguments(["doctor"]), { command: "doctor", params: {} });
  assert.deepEqual(parseArguments(["start"]), { command: "start", params: {} });
  assert.throws(() => parseArguments(["doctor", "--account", "a"]), /not supported/);
  const directory = await fs.mkdtemp("/tmp/nuuasify-doctor-");
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const socketPath = `${directory}/control.sock`;
  const env = { ...process.env, NUUASIFY_SOCKET_PATH: socketPath };
  const offline = JSON.parse((await execute(process.execPath, [cli, "doctor"], { env })).stdout);
  assert.equal(offline.ok, true);
  assert.equal(offline.result.appRunning, false);
  assert.equal(offline.result.standaloneRuntime, false);
  const appPath = `${directory}/nuuasify.app`;
  await fs.mkdir(`${appPath}/Contents/MacOS`, { recursive: true });
  await fs.writeFile(`${appPath}/Contents/MacOS/nuuasify`, "fixture");
  const packaged = JSON.parse((await execute(process.execPath, [cli, "doctor"], { env: { ...env, NUUASIFY_RUNTIME: "tauri", NUUASIFY_APP_PATH: appPath } })).stdout);
  assert.equal(packaged.result.appInstalled, true);
  assert.equal(packaged.result.standaloneRuntime, true);
  assert.equal(packaged.result.appRunning, false);
  const server = await startControlServer(socketPath, async () => ({ version: "test-version", accounts: [{ token: "must-not-appear" }] }));
  t.after(() => server.close());
  const online = JSON.parse((await execute(process.execPath, [cli, "doctor"], { env })).stdout);
  assert.equal(online.result.appRunning, true);
  assert.equal(online.result.appVersion, "test-version");
  assert.doesNotMatch(JSON.stringify(online), /must-not-appear/);
  const started = JSON.parse((await execute(process.execPath, [cli, "start"], { env })).stdout);
  assert.deepEqual(started.result, { appRunning: true, started: false });
});
