import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startFixture } from "./synthetic-provider.mjs";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const executable = path.join(root, "native/build/nuuasify.app/Contents/MacOS/nuuasify");
const profile = await fs.mkdtemp("/tmp/nuu-cli-");
let provider, child, exited;
try {
  provider = await startFixture(profile, executable, { failureCount: 0, includeWorkflow: true, includeTemplateMentions: true });
  const fixture = path.join(profile, "fixture.json"), script = path.join(profile, "commands.json");
  await fs.writeFile(fixture, JSON.stringify(provider.configuration), { mode: 0o600 });
  await fs.writeFile(script, "[]", { mode: 0o600 });
  const env = { ...process.env, PATH: "/usr/bin:/bin", NUUASIFY_TEST_USER_DATA: profile,
    NUUASIFY_TEST_SCRIPT: script, NUUASIFY_TEST_FIXTURE: fixture,
    NUUASIFY_SOCKET_PATH: path.join(profile, "agent/control.sock") };
  for (const key of ["NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE"]) delete env[key];
  const launcher = path.join(profile, "bin/nuuasify");
  const run = async (file, args) => {
    const { stdout } = await execute(file, args, { env, timeout: 15000 });
    assert.equal(stdout.includes("synthetic-only-token"), false);
    const envelope = JSON.parse(stdout);
    assert.equal(envelope.ok, true, envelope.error);
    return envelope.result;
  };
  await run(executable, ["--install-cli", "--bin-dir", path.dirname(launcher), "--no-path"]);
  child = spawn(executable, ["--background"], { env, stdio: "ignore" });
  exited = new Promise((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });
  const cli = (...args) => run(launcher, args);
  const deadline = Date.now() + 15000;
  while (!(await cli("doctor")).appRunning) {
    assert.ok(Date.now() < deadline, "isolated native CLI did not become ready");
    assert.equal(child.exitCode, null);
    await delay(50);
  }
  const status = await cli("refresh");
  assert.equal(status.accounts.length, 2);
  const raw = await cli("list", "--account", "sample-atlassian");
  const workflow = raw.items.filter(item => item.id.startsWith("workflow-"));
  assert.equal(workflow.length, 4);
  assert.ok(workflow.every(item => item.jiraActivity?.id));
  const grouped = await cli("list", "--grouped", "--query", "QA", "--unread", "--limit", "1");
  assert.equal(grouped.total, 1);
  assert.equal(grouped.notificationTotal, 4);
  assert.equal(grouped.items[0].count, 4);
  const metrics = async () => JSON.parse(await fs.readFile(path.join(profile, "metrics.json"), "utf8"));
  const before = await metrics();
  await cli("list", "--grouped");
  assert.deepEqual(await metrics(), before, "grouping must not call providers");
  const templateMembers = raw.items.filter(item => item.id.startsWith("template-commit-"));
  assert.equal(templateMembers.length, 3);
  assert.equal(new Set(templateMembers.map(item => item.jiraActivity?.id)).size, 1);
  assert.ok(templateMembers.every(item => item.jiraActivity?.correlation === "template-window"));
  const templateGrouped = await cli("list", "--grouped", "--query", "합성 묶음 커밋", "--unread");
  assert.equal(templateGrouped.total, 1);
  assert.equal(templateGrouped.notificationTotal, 3);
  assert.deepEqual(new Set(templateGrouped.items[0].notificationIds), new Set(templateMembers.map(item => item.id)));
  assert.deepEqual(await metrics(), before, "cached template grouping and query must not fetch providers");
  const templateRead = await cli("read", "template-commit-1", "--account", "sample-atlassian", "--group");
  assert.equal(templateRead.updated, 3);
  assert.deepEqual(new Set((await metrics()).readMutations.at(-1).ids), new Set(templateMembers.map(item => item.id)));
  const templateAfterRead = await cli("list", "--account", "sample-atlassian");
  const readTemplateMembers = templateAfterRead.items.filter(item => item.id.startsWith("template-commit-"));
  assert.equal(readTemplateMembers.length, 3);
  assert.ok(readTemplateMembers.every(item => item.read));
  const separateTemplateItems = templateAfterRead.items.filter(item => ["template-other-actor", "template-mr"].includes(item.id));
  assert.equal(separateTemplateItems.length, 2);
  assert.ok(separateTemplateItems.every(item => !item.read), "a group read must preserve the other body actor and MR unread states");
  const templateUnread = await cli("unread", "template-commit-1", "--account", "sample-atlassian", "--group");
  assert.equal(templateUnread.updated, 3);
  assert.equal((await metrics()).readMutations.at(-1).read, false);
  const read = await cli("read", "workflow-qa", "--account", "sample-atlassian", "--group");
  assert.equal(read.updated, 4);
  const mutation = (await metrics()).readMutations.at(-1);
  assert.equal(mutation.read, true);
  assert.deepEqual(new Set(mutation.ids), new Set(workflow.map(item => item.id)));
  const unread = await cli("unread", "workflow-qa", "--account", "sample-atlassian", "--group");
  assert.equal(unread.updated, 4);
  assert.equal((await metrics()).readMutations.at(-1).read, false);
  const beforeRetry = await metrics();
  await cli("retry", "--account", "sample-atlassian");
  const afterRetry = await metrics();
  assert.equal(afterRetry.atlassianReads, beforeRetry.atlassianReads + 1);
  assert.equal(afterRetry.gitlabAttempts, beforeRetry.gitlabAttempts);
  assert.equal(afterRetry.unexpectedNetwork, 0);
  console.log("Packaged native CLI passed: managed launcher, doctor, cached activity groups, group read/unread, account retry; synthetic data only.");
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    const stopped = await Promise.race([exited.then(() => true), delay(5000).then(() => false)]);
    if (!stopped) { child.kill("SIGKILL"); await exited; }
  }
  await provider?.close();
  await fs.rm(profile, { recursive: true, force: true });
}
