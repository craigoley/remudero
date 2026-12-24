import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import { startSpawnHelper } from "#src/lib/spawn-helper.js";
import { startedProcessName, startedProcessStillRunning } from "#src/lib/started-processes.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

function dir(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}started-processes-`));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

/** The real loop of an idle product daemon whose whole plan is merged, for at most `polls` idle polls. */
async function idle(t: TestContext, startedProcess: (slept: number) => string | undefined, polls = 6) {
  const file = join(dir(t), "tasks.yaml");
  writeFileSync(file, "- id: SITE-T1\n  title: One task\n  repo: remudero-site\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n");
  let slept = 0;
  const staysUp: unknown[] = [];
  const deps: DaemonDeps = {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => true,
    runOne: async (id) => { throw new Error(`unexpected dispatch of ${id}`); },
    isCreditIndeterminate: () => false,
    readLedgerLines: () => [],
    confirmedOpenPrCount: () => 0,
    idleStarvedSupervised: true,
    targetRepo: "remudero-site",
    startedProcessStillRunning: () => startedProcess(slept),
    checkStop: () => slept >= polls ? "test stop" : undefined,
    sleep: async () => { slept++; },
    log: (step, fields) => { if (step === "daemon.idle_starved.stays_up") staysUp.push(fields?.reason); },
  };
  const summary = await runDaemon(loadPlan(file), deps);
  return { reason: summary.stopReason, slept, staysUp };
}

test("W1-T18349: a daemon stays up while a process it started still runs, and parks one look after it ends", async (t) => {
  const run = await idle(t, (slept) => slept < 2 ? "rmd review" : undefined);
  assert.equal(run.reason, "idle_starved");
  assert.equal(run.slept, 3, "two polls beside the review, and one for the row its owner writes after it");
  assert.deepEqual(run.staysUp, ["process:rmd review", "process_just_ended"]);
});

test("W1-T18349: a process that never ends keeps the daemon up, and the ledger names it once", async (t) => {
  const run = await idle(t, () => "codex");
  assert.equal(run.reason, "stopped");
  assert.deepEqual(run.staysUp, ["process:codex"]);
});

test("W1-T18349: with nothing running the daemon parks at its first look", async (t) => {
  const run = await idle(t, () => undefined);
  assert.deepEqual([run.reason, run.slept, run.staysUp], ["idle_starved", 0, []]);
});

test("W1-T18349: the process list the kernel keeps names a real child nobody registered, until it ends", { skip: process.platform !== "linux" }, async (t) => {
  const script = join(dir(t), "run-task.mjs");
  writeFileSync(script, "process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); console.log('up');\n");
  const child = spawn(process.execPath, [script, "review", "567", "--reviewer-shadow"], { stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => { child.kill("SIGKILL"); });
  await once(child.stdout, "data");
  assert.equal(startedProcessStillRunning(), "rmd review");
  child.stdin.end();
  await once(child, "close");
  assert.equal(startedProcessStillRunning(), undefined);
});

test("W1-T18349: the helper a daemon keeps for its whole life does not count as work", { skip: process.platform !== "linux" }, async (t) => {
  const helper = startSpawnHelper();
  t.after(() => { helper.stop(); });
  assert.equal((await helper.run({ file: "true" })).exitCode, 0);
  assert.equal(startedProcessStillRunning(), "node", "the control: an unnamed helper would keep the daemon up for ever");
  assert.equal(startedProcessStillRunning({ helperPid: helper.pid }), undefined);
});

/** A process table of `pid: [parent, state, args]`. */
function table(rows: Record<string, [number, string, string[]]>) {
  return {
    platform: "linux" as const, parentPid: 7, helperPid: 20, list: () => ["self", "uptime", ...Object.keys(rows)],
    read: (path: string) => {
      const [, pid, file] = /^\/proc\/(\d+)\/(\w+)$/.exec(path)!;
      const [parent, state, args] = rows[pid!]!;
      return file === "cmdline" ? args.join("\0") + "\0" : `${pid} (a (b) c) ${state} ${parent} ${"0 ".repeat(17)}99 0`;
    },
  };
}

test("W1-T18349: only this daemon's own live work counts, never its short reads, a dead child or another process", () => {
  assert.equal(startedProcessStillRunning(table({
    10: [1, "S", ["node", "other.mjs"]], 11: [7, "Z", ["node", "dead.mjs"]], 12: [7, "S", ["/usr/bin/git", "ls-remote"]],
    13: [7, "S", ["gh", "api"]], 15: [7, "S", ["/r/node_modules/@esbuild/linux-x64/bin/esbuild", "--service=0.28.2", "--ping"]], 20: [7, "S", ["node", "-e", "helper"]],
  })), undefined);
  assert.equal(startedProcessStillRunning(table({ 12: [7, "S", ["git", "fetch"]], 14: [7, "S", ["/opt/bin/codex", "exec"]] })), "codex");
});

test("W1-T18349: a process that ends during the read is skipped, and a list that cannot be read is an error, not an empty one", () => {
  const failing = (code: string) => ({ ...table({ 14: [7, "S", ["codex"]] }), read: () => { throw Object.assign(new Error(code), { code }); } });
  assert.equal(startedProcessStillRunning(failing("ENOENT")), undefined);
  assert.equal(startedProcessStillRunning(failing("ESRCH")), undefined);
  assert.throws(() => startedProcessStillRunning(failing("EACCES")), /EACCES/);
  assert.equal(startedProcessStillRunning({ ...failing("EACCES"), platform: "darwin" }), undefined, "no /proc, no answer");
});

test("W1-T18349: a process is named by its program and verb, never by another argument", () => {
  assert.equal(startedProcessName(["node", "--import", "file:///x/loader.mjs", "/r/src/run-task.ts", "review", "567"]), "rmd review");
  assert.equal(startedProcessName(["bash", "/r/bin/rmd", "--main-entry-source", "{\"a\":1}", "review", "567"]), "rmd review");
  assert.equal(startedProcessName(["/usr/bin/node", "/r/dist/check-proof-main.mjs", "secret words"]), "check-proof-main.mjs");
  assert.equal(startedProcessName(["node", "-e", "code"]), "node");
  assert.equal(startedProcessName([]), "unknown");
});
