// Real packaged Swift/Rust host and Unix socket; synthetic providers and Orca by default.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startFixture } from "./synthetic-provider.mjs";
import { checkBundledRuntime } from "./release-check.mjs";

const execute = promisify(execFile);
const appRoot = fileURLToPath(new URL("../", import.meta.url));
const repositoryRoot = path.resolve(appRoot, "../..");
const syntheticRepoId = "22a3406c-8d0a-43e6-a18c-c22f9bff7dc4";
const deadline = Date.now() + 90000;

function options(args) {
  const result = { app: path.join(appRoot, "native/build/nuuasify.app"), output: null, live: false };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--live-orca") result.live = true;
    else if (["--app", "--output"].includes(arg) && args[index + 1]) result[arg.slice(2)] = path.resolve(args[++index]);
    else throw new Error("Usage: smoke-orca-native.mjs [--app APP] [--output JSON_FILE] [--live-orca]");
  }
  return result;
}
async function waitFor(check, label, timeout = 30000) {
  const end = Math.min(deadline, Date.now() + timeout);
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await delay(50);
  }
  throw new Error(`Timed out: ${label}`);
}
async function jsonCommand(file, args, env = process.env, expected = true) {
  let response;
  try {
    response = await execute(file, args, { env, timeout: Math.max(1, Math.min(15000, deadline - Date.now())), maxBuffer: 4 * 1024 * 1024 });
  } catch (error) {
    // CLI stderr and raw transport payloads may contain credentials.
    if (expected || typeof error.stdout !== "string") throw new Error("Smoke CLI request did not complete successfully.");
    response = { stdout: error.stdout };
  }
  assert.equal(response.stdout.includes("synthetic-only-token"), false);
  let envelope;
  try { envelope = JSON.parse(response.stdout); } catch { throw new Error("Smoke CLI returned malformed JSON."); }
  if (expected) assert.equal(envelope.ok, true, "Smoke CLI rejected the request.");
  return envelope;
}
async function writeJSON(file, value) {
  await fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });
}
async function launch(executable, env) {
  const child = spawn(executable, ["--background"], { env, stdio: "ignore" });
  const exited = new Promise((resolve, reject) => { child.once("exit", (code, signal) => resolve({ code, signal })); child.once("error", reject); });
  return {
    child,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        if (!(await Promise.race([exited.then(() => true), delay(5000).then(() => false)]))) { child.kill("SIGKILL"); await exited; }
      }
    },
    check() { assert.equal(child.exitCode, null, "Owned packaged app exited before smoke completed."); assert.equal(child.signalCode, null); },
  };
}
async function fakeOrca(profile, executable, repoPath) {
  const program = path.join(profile, "fake-orca.mjs");
  const configuration = path.join(profile, "fake-orca.json");
  await writeJSON(configuration, { executable, repoPath, repoId: syntheticRepoId, argv: path.join(profile, "orca-argv.jsonl"), reports: path.join(profile, "early-reports.jsonl") });
  const source = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const config=JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)),'fake-orca.json'),'utf8'));
const args=process.argv.slice(2);
fs.appendFileSync(config.argv,JSON.stringify(args)+'\\n',{mode:0o600});
const emit=result=>console.log(JSON.stringify({ok:true,result}));
if(args[0]==='repo' && args[1]==='list') emit({repos:[{id:config.repoId,path:config.repoPath,displayName:'Synthetic Orca smoke',gitRemoteIdentity:{canonicalKey:'git.example.test/synthetic/orca',remoteName:'origin',remoteUrl:'https://git.example.test/synthetic/orca.git'}}]});
else if(args[0]==='reference' && args[1]==='find') emit({truncated:false,matches:[]});
else if(args[0]==='worktree' && args[1]==='create') {
  const name=args[args.indexOf('--name')+1];
  const job=name.match(/^nuuasify-assignment-([a-f0-9-]{36})$/)?.[1];
  if(!job || !args.includes('--agent') || !args.includes('--prompt')) throw new Error('Unexpected synthetic create arguments');
  const output=execFileSync(config.executable,['--cli','orca','report',job,'--outcome','completed','--message','synthetic'],{env:process.env,encoding:'utf8',timeout:10000,maxBuffer:1048576});
  const report=JSON.parse(output); if(report.ok!==true) throw new Error('Early report was rejected');
  fs.appendFileSync(config.reports,JSON.stringify({job,accepted:true})+'\\n',{mode:0o600});
  emit({worktree:{id:config.repoId+'::'+path.join(config.repoPath,'prepared'),path:path.join(config.repoPath,'prepared')},launch:{outcome:{kind:'structured',handle:'synthetic-agent:'+job},prompt:{outcome:'journaled'}}});
} else {console.log(JSON.stringify({ok:false,error:'Unexpected synthetic Orca command'}));process.exitCode=1;}
`;
  await fs.writeFile(program, source, { mode: 0o700 });
  return program;
}
async function readLines(file) {
  return (await fs.readFile(file, "utf8").catch(error => error.code === "ENOENT" ? "" : Promise.reject(error))).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}
async function liveRepository() {
  const orca = "/usr/local/bin/orca";
  const envelope = await jsonCommand(orca, ["repo", "list", "--json"]);
  const repos = envelope.result?.repos;
  assert.ok(Array.isArray(repos), "Orca repo list response missing repos.");
  const matches = [];
  for (const repo of repos) {
    if (typeof repo.path === "string" && await fs.realpath(repo.path).catch(() => null) === await fs.realpath(repositoryRoot)) matches.push(repo);
  }
  if (matches.length !== 1) return { skipped: "Current repository is not uniquely registered in this local Orca runtime." };
  const repo = matches[0], hooks = repo.hookSettings;
  // No --agent is sent. The startup policy controls the timing of an explicitly
  // requested agent, not whether one is requested. Avoid repository setup scripts.
  if (!hooks || Object.values(hooks.scripts ?? {}).some(script => typeof script !== "string" || script.trim())) {
    return { skipped: "Registered repository has setup scripts; no live worktree was created." };
  }
  if (!repo.gitRemoteIdentity?.canonicalKey || !repo.gitRemoteIdentity?.remoteUrl || !repo.gitRemoteIdentity?.remoteName) return { skipped: "Registered repository has no complete remote identity." };
  return { orca, repo };
}

async function main() {
  if (process.platform !== "darwin") throw new Error("Packaged native Orca smoke requires macOS.");
  const settings = options(process.argv.slice(2));
  const executable = path.join(settings.app, "Contents/MacOS/nuuasify");
  await checkBundledRuntime(settings.app);
  let live = null;
  if (settings.live) {
    live = await liveRepository();
    if (live.skipped) return { mode: "live-orca", result: "skipped", reason: live.skipped, realWorktreeCreated: false, realAgentStarted: false };
  }
  const profile = await fs.mkdtemp("/tmp/nuu-orca-");
  await fs.chmod(profile, 0o700);
  const fixture = path.join(profile, "fixture.json"), script = path.join(profile, "commands.json"), socket = path.join(profile, "agent/control.sock");
  const issueKey = `ORCAQA-${Date.now()}`;
  const repoPath = live?.repo.path ?? path.join(profile, "synthetic-repo");
  const repoId = live?.repo.id ?? syntheticRepoId;
  let provider, host, ownedWorktree = null;
  const cleanup = { appStopped: false, providerClosed: false, profileRemoved: false, liveWorktreeRemoved: null };
  let summary, failure;
  try {
    if (!live) await fs.mkdir(repoPath, { mode: 0o700 });
    provider = await startFixture(profile, executable, { failureCount: 0, itemCount: 0, workOverride: account => ({
      issues: account.provider === "atlassian" ? [{ id: issueKey, key: issueKey, accountId: account.id, title: "Synthetic Orca assignment smoke", status: "진행 중", statusCategory: "indeterminate", assignedToMe: true, assignee: "합성 사용자", referenceKnown: true, url: `https://team.atlassian.net/browse/${issueKey}`, mergeRequestLinks: [], links: [] }] : [], mergeRequests: [],
    }) });
    const orca = live?.orca ?? await fakeOrca(profile, executable, repoPath);
    await writeJSON(fixture, { ...provider.configuration, orcaExecutable: orca });
    await fs.writeFile(script, "[]", { mode: 0o600 });
    await fs.mkdir(path.join(profile, "agent"), { mode: 0o700 });
    await writeJSON(path.join(profile, "agent/orca-workflow.json"), {
      version: 1, revision: 1, configRevision: 1,
      config: { enabled: true, assignmentAction: live ? "prepare" : "agent", reviewAction: "off", agent: "codex", jiraRoutes: [{ host: "team.atlassian.net", project: "ORCAQA", repoId }] },
      baselines: { "sample-atlassian": 1 }, seen: [], jobs: [],
    });
    const env = { ...process.env, NUUASIFY_TEST_USER_DATA: profile, NUUASIFY_TEST_SCRIPT: script, NUUASIFY_TEST_FIXTURE: fixture, NUUASIFY_SOCKET_PATH: socket };
    for (const key of ["NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE"]) delete env[key];
    const cli = async (...args) => (await jsonCommand(executable, ["--cli", ...args], env)).result;
    const state = () => cli("orca", "status");
    const ready = async () => {
      host = await launch(executable, env);
      await waitFor(async () => { host.check(); return (await cli("doctor")).appRunning; }, "isolated packaged app socket", 15000);
    };
    await ready();
    const completed = await waitFor(async () => {
      host.check(); const current = await state();
      assert.equal(current.error, "", "Automation coordinator surfaced an error.");
      return current.jobs?.length === 1 && current.jobs[0].status === (live ? "prepared" : "completed") && current.jobs[0].worktreeId ? current : false;
    }, "one durable automation receipt", 30000);
    const job = completed.jobs[0];
    assert.equal(job.reference, `https://team.atlassian.net/browse/${issueKey}`);
    if (live) {
      ownedWorktree = { id: job.worktreeId, path: job.worktreePath };
      assert.ok(ownedWorktree.id.startsWith(`${repoId}::`));
      const found = (await jsonCommand(live.orca, ["reference", "find", job.reference, "--repo", `id:${repoId}`, "--json"])).result;
      assert.equal(found.truncated, false);
      assert.ok(found.matches.some(match => match.workspace?.id === ownedWorktree.id));
    } else {
      assert.equal(job.reportReceived, true);
      assert.equal(job.message, "synthetic");
      assert.equal(job.promptOutcome, "journaled");
      assert.equal((await readLines(path.join(profile, "early-reports.jsonl"))).length, 1);
      const duplicate = await cli("orca", "report", job.id, "--outcome", "completed", "--message", "synthetic");
      assert.equal(duplicate.revision, completed.revision, "Duplicate report must be idempotent.");
      const unknown = await jsonCommand(executable, ["--cli", "orca", "report", randomUUID(), "--outcome", "completed", "--message", "synthetic"], env, false);
      assert.equal(unknown.ok, false, "Unknown job reports must be rejected.");
    }
    const readMetrics = () => waitFor(async () => {
      try { return JSON.parse(await fs.readFile(path.join(profile, "metrics.json"), "utf8")); }
      catch { return false; }
    }, "complete provider metrics", 2000);
    const beforeRestart = await readMetrics();
    assert.deepEqual(beforeRestart.readMutations, []);
    assert.equal(beforeRestart.unexpectedNetwork, 0);
    await host.stop(); host = null;
    await ready();
    await waitFor(async () => { const current = await state(); return current.jobs?.length === 1 && current.jobs[0].id === job.id && current.jobs[0].status === (live ? "prepared" : "completed"); }, "restart durable state", 15000);
    await cli("work");
    await delay(1000);
    const restarted = await state();
    assert.equal(restarted.jobs.length, 1); assert.equal(restarted.jobs[0].id, job.id);
    const metrics = await readMetrics();
    assert.deepEqual(metrics.readMutations, []); assert.equal(metrics.unexpectedNetwork, 0);
    if (!live) {
      const calls = await readLines(path.join(profile, "orca-argv.jsonl"));
      assert.equal(calls.filter(args => args[0] === "worktree" && args[1] === "create").length, 1);
      assert.ok(calls.every(args => [["repo", "list"], ["reference", "find"], ["worktree", "create"]].some(prefix => prefix.every((arg, index) => args[index] === arg))), "Unexpected Orca mutation command.");
    }
    summary = { mode: live ? "live-orca" : "synthetic-orca", result: "passed", packagedHost: "Swift/Rust", actualUnixSocket: true, actualPackagedCLI: true, syntheticProvidersOnly: true, realWorktreeCreated: Boolean(live), realAgentStarted: false, simulatedAgentStarted: !live, earlyCompletionBeforeLaunchReceipt: !live, duplicateReportIdempotent: !live, unknownJobRejected: !live, durableJobs: 1, restartCreatedDuplicate: false, readMutations: 0, unexpectedProviderRequests: 0 };
  } catch (error) { failure = error; }
  finally {
    if (host) {
      try { await host.stop(); cleanup.appStopped = true; }
      catch { failure ??= new Error("Owned packaged app did not stop cleanly."); }
    }
    if (ownedWorktree) {
      // Only the exact receipt owned by this run is eligible, and only while clean.
      const result = await execute("/usr/bin/git", ["-C", ownedWorktree.path, "status", "--porcelain"], { timeout: 10000 }).catch(() => null);
      if (result?.stdout === "") {
        try {
          await jsonCommand(live.orca, ["worktree", "rm", "--worktree", `id:${ownedWorktree.id}`, "--delete-branch", "--json"]);
          cleanup.liveWorktreeRemoved = true;
        } catch { cleanup.liveWorktreeRemoved = false; failure ??= new Error("Owned live smoke worktree cleanup needs inspection."); }
      } else { cleanup.liveWorktreeRemoved = false; failure ??= new Error("Owned live smoke worktree is not provably clean; it was preserved."); }
    }
    try { await provider?.close(); cleanup.providerClosed = true; }
    catch { failure ??= new Error("Owned synthetic provider did not close cleanly."); }
    try { await fs.rm(profile, { recursive: true, force: true }); cleanup.profileRemoved = true; }
    catch { failure ??= new Error("Owned smoke profile cleanup failed."); }
  }
  if (failure) throw failure;
  return { ...summary, cleanup };
}

const settings = options(process.argv.slice(2));
try {
  const summary = await main();
  if (settings.output) { await fs.mkdir(path.dirname(settings.output), { recursive: true }); await fs.writeFile(settings.output, JSON.stringify(summary, null, 2), { mode: 0o600 }); }
  console.log(JSON.stringify(summary));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Packaged Orca smoke failed.");
  process.exitCode = 1;
}
