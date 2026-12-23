// W1-T9854: a run child that could not load its own modules stopped the whole daemon. OBSERVED 2026-10-16 (its engine's packages
// were removed) and 2026-12-23 (a package was replaced and no longer had the subpath the engine asked for): each child exited 1
// before it wrote a status, and the daemon read the unnamed losses as its own failure.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { Config } from "#src/lib/config.js";
import { runDaemon } from "#src/lib/daemon.js";
import type { LearnedReservation } from "#src/lib/host-memory-learning.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import {
  childIdentity, fromRunChildFailure, moduleLoadLoss, parseStatus, RUN_CHILD_SCHEMA, toRunChildFailure, writeStatus,
} from "#src/lib/run-child-contract.js";
import { runChildModeEvidence } from "#src/lib/run-child-mode.js";
import { RunChildLostError, spawnRunChild } from "#src/lib/run-child.js";
import type { RunResult } from "#src/lib/run-result.js";
import {
  dispatchesWithoutNewOwnedPr, ENVIRONMENTAL_BLOCK_COOLDOWN_MS, isEnvironmentalBlock, latestIndependentFailureBlock, type GitHub,
} from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runTask } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown> & { step: string };
const NOW = Date.UTC(2026, 11, 23, 17);
const SHA = "b".repeat(40);
const HASH = "a".repeat(64);
const ENGINE = "/home/node/Remudero/state/engines/dfc08fd9";

/** The stderr the four children left on 2026-12-23, with the engine's hash and the stack shortened. */
const OBSERVED_STDERR = `node:internal/modules/esm/resolve:315
  return new ERR_PACKAGE_PATH_NOT_EXPORTED(
         ^

Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: Package subpath './unstable/ast' is not defined by "exports" in ${ENGINE}/node_modules/typescript/package.json imported from ${ENGINE}/dist/child-entries/run-child.mjs
    at exportsNotFound (node:internal/modules/esm/resolve:315:10)
    at packageExportsResolve (node:internal/modules/esm/resolve:663:9)
    at ModuleLoader.getOrCreateModuleJob (node:internal/modules/esm/loader:607:35) {
  code: 'ERR_PACKAGE_PATH_NOT_EXPORTED'
}

Node.js v24.24.0
`;

const scratch: string[] = [];
function tmp(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}module-load-${label}-`));
  scratch.push(dir);
  return dir;
}
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

const planYaml = (ids: readonly string[]): string => ids.map((id) =>
  `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: medium\n  depends_on: []\n  origin: test\n  status: queued\n  files: [src/${id}.ts]\n`).join("");

/** Programs a real node process runs in a run child's place. The first three cannot load; the others fail some other way. */
const PROGRAMS = {
  esmGone: 'import "yaml-gone";',
  cjsGone: 'import { createRequire } from "node:module"; createRequire(import.meta.url)("tsx-gone");',
  subpathGone: 'import "replaced/unstable/ast";',
  otherError: 'throw new TypeError("cannot read the plan");',
  quoted: `process.stderr.write(${JSON.stringify(OBSERVED_STDERR)}); throw new Error("the worker failed");`,
  silent: "process.exit(1);",
} as const;

/** Starts a real process through the daemon's own spawn path, as `program`, and returns what the daemon is given. */
async function childThatRuns(program: string, statusFirst = false): Promise<{ error: Error; rows: Row[] }> {
  const root = tmp("child");
  const state = join(root, "state");
  const engine = join(state, "engines", HASH);
  const installed = join(root, "installed");
  mkdirSync(engine, { recursive: true });
  mkdirSync(join(installed, "node_modules", "replaced"), { recursive: true });
  writeFileSync(join(installed, "node_modules", "replaced", "package.json"), JSON.stringify({ name: "replaced", version: "2.0.0", exports: { ".": "./index.js" } }));
  writeFileSync(join(engine, "engine.json"), JSON.stringify({ sha: SHA, sourceHash: HASH, builtAt: Date.now() }));
  writeFileSync(join(installed, "entry.mjs"), program);
  const rows: Row[] = [];
  const reservation = {
    id: "reservation-1", workerClass: "implement", estimateMib: 1, estimateSource: "default", bindRoot: () => {}, releaseOccupancy: () => {},
  } as unknown as LearnedReservation;
  const launched = await spawnRunChild({
    taskId: "W9-T1", stateRoot: state, repoDir: root, root, options: { skipGitSync: false, handOffAtPrOpen: true, pairedTrialHost: "daemon" },
    plan: async () => ({ plan: { tasks: [{ id: "W9-T1", title: "t", repo: "remudero", depends_on: [], type: "implement", verify: "auto", status: "queued" }] } }),
    log: (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); },
  } as unknown as Parameters<typeof spawnRunChild>[0], {
    mainSha: async () => SHA, engine: { isCurrent: () => true }, watch: false, pollMs: 60_000, reserve: async () => reservation,
    spawn: (command: string, args: readonly string[], options: { stderrFd: number }) => {
      if (statusFirst) {
        writeStatus(args[args.length - 1]!, {
          schema: RUN_CHILD_SCHEMA, runId: "r", engineSha: SHA, entryKind: "bundle", phase: "load", heartbeatAt: Date.now(), state: "starting",
          identity: childIdentity(process.pid)!,
        });
      }
      return spawn(command, [join(installed, "entry.mjs")], { stdio: ["ignore", "ignore", options.stderrFd] });
    },
  } as unknown as Parameters<typeof spawnRunChild>[1]);
  assert.ok(launched.started, JSON.stringify(launched));
  // The child's own exit settles it; nothing else holds this process open while it runs.
  const alive = setInterval(() => {}, 1_000);
  const error = await launched.settled.then(() => assert.fail("the child must be lost"), (reason: Error) => reason)
    .finally(() => clearInterval(alive));
  launched.acknowledge?.({ status: "rejected", reason: error });
  return { error, rows };
}

/** The failure a child wrote to its status file, as the daemon rebuilds it. */
function throughStatus(error: Error): Error {
  const status = parseStatus(JSON.parse(JSON.stringify({
    schema: { major: 1, minor: 3 }, runId: "r", engineSha: "e", entryKind: "bundle", phase: "load", heartbeatAt: 1, state: "failed",
    identity: { pid: 7, startTicks: "1", containerGeneration: { containerId: "c", initStart: "1" } }, failure: toRunChildFailure(error),
  })));
  assert.ok(status.ok && status.value.failure);
  const settlement = fromRunChildFailure(status.value.failure);
  assert.ok(settlement.kind === "error");
  return settlement.error;
}

/** A daemon whose tasks fail as `failure` says until it says nothing; it stops after `waits` waits. */
async function daemonWith(failure: (start: number) => Error | undefined, waits = 4) {
  const rows: Row[] = [];
  const calls: string[] = [];
  const sleeps: number[] = [];
  const merged = new Set<string>();
  const escalations: string[] = [];
  const summary = await runDaemon(loadPlanFromYaml(planYaml(["W9-T1", "W9-T2"]), "module-load.fixture.yaml"), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => merged.has(id),
    readLedgerLines: () => [],
    runOne: async (id): Promise<RunResult> => {
      calls.push(id);
      const error = failure(calls.length);
      if (error) throw error;
      merged.add(id);
      return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" };
    },
    onSpawnInfraBlocked: ({ reason }) => { escalations.push(reason); },
    sleep: async (ms) => { sleeps.push(ms); },
    checkStop: () => (sleeps.length >= waits ? "the test is over" : undefined),
    now: () => new Date(NOW),
    log: (step, extra = {}) => { rows.push({ step, ...extra }); },
  }, { laneCount: 1, max: 100, pollIntervalMs: 1_000 });
  return { summary, rows, calls, sleeps, merged, escalations };
}

/** The verdict row a real run writes when the harness throws `error` at it. */
async function verdictOf(error: Error): Promise<Row> {
  const root = tmp("run");
  const origin = gitRepo({ bare: true, kind: "module-load-origin" });
  const seed = gitRepo({ kind: "module-load-seed" });
  try {
    const planPath = join(root, "tasks.yaml");
    writeFileSync(planPath, planYaml(["W9-T1"]));
    seed.addRemote("origin", origin.dir);
    seed.git("push", "--quiet", "origin", "HEAD:main");
    mkdirSync(join(root, "repos"), { recursive: true });
    renameSync(gitRepo({ cloneFrom: origin.dir, kind: "module-load-checkout" }).dir, join(root, "repos", "remudero"));
    const github: GitHub = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
    const thrown = await withLiveWritesAllowed(() => runTask("W9-T1", {
      skipGitSync: true, planPath, config: { claudeBin: "/bin/true", root, installRoot: process.cwd() } as Config, github,
      containmentExec: async (token) => ({ transcript: `outside: touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
      isolationExec: async () => ({ transcript: "REPORT", aliasCount: 0, functionCount: 0, costUsd: 0 }),
      spawn: async () => { throw error; },
    })).then(() => undefined, (reason: unknown) => reason);
    assert.equal(thrown, error);
    const verdicts = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row)
      .filter((row) => row.step === "verdict");
    assert.equal(verdicts.length, 1);
    return verdicts[0]!;
  } finally {
    origin.cleanup();
    seed.cleanup();
  }
}

/** What node itself throws for a package that is not there, so the code and the message are the real ones. */
const packageGone = (): Promise<Error> =>
  // @ts-expect-error -- no such package, which is the point; written out so the reach check can read it
  import("tsx-gone").then(() => assert.fail("it must not load"), (error: Error) => error);

/** The rows a reader meets around one run's verdict, in memory: a boot, the run's start, its worker's success and its end. */
function rowsAroundVerdict(verdict: Row): Row[] {
  const at = Date.parse(String(verdict.ts));
  const iso = (ms: number): string => new Date(at + ms).toISOString();
  const own = { task_id: verdict.task_id, run_id: verdict.run_id };
  return [
    { ts: iso(-60_000), step: "daemon.boot", task_id: "DAEMON", head_sha: "aaa", host: verdict.host },
    { ts: iso(-30_000), step: "run.start", ...own },
    { ts: iso(-1_000), step: "implement.done", subtype: "success", provider: "claude", ...own },
    verdict,
  ];
}

test("W1-T9854: a thrown harness module failure names its own cause", async () => {
  const verdict = await verdictOf(await packageGone());
  assert.deepEqual([verdict.verdict, verdict.stage, verdict.cause], ["failed", "run.error", "harness-module-unresolved"]);
});

test("W1-T9854: that verdict is an environmental block, not a task failure", async () => {
  const verdict = await verdictOf(await packageGone());
  assert.equal(isEnvironmentalBlock(verdict.verdict, verdict.stage, verdict.cause), true);
  const at = Date.parse(String(verdict.ts));
  const ledger = rowsAroundVerdict(verdict);
  const blocked = (rows: Row[], ms: number): boolean => latestIndependentFailureBlock(rows, "W9-T1", undefined, at + ms);
  assert.equal(blocked(ledger, 60_000), true, "the paid run is not offered again at once");
  const boot = (sha: string): Row => ({ ts: new Date(at + 60_000).toISOString(), step: "daemon.boot", task_id: "DAEMON", head_sha: sha, host: verdict.host });
  assert.equal(blocked([...ledger, boot("aaa")], 120_000), true, "a restart on the same code changes nothing");
  assert.equal(blocked([...ledger, boot("bbb")], 120_000), false, "a daemon on other code offers it again");
  assert.equal(blocked(ledger, ENVIRONMENTAL_BLOCK_COOLDOWN_MS), false, "and so does the cooldown");
  assert.equal(dispatchesWithoutNewOwnedPr(ledger, "W9-T1"), 0, "it is no strike");
});

test("W1-T9854: a run child that cannot load its modules defers instead of stopping the daemon", async () => {
  assert.match(moduleLoadLoss(OBSERVED_STDERR) ?? "", /^it could not load its own modules \(ERR_PACKAGE_PATH_NOT_EXPORTED\): Error .*'\.\/unstable\/ast'/);
  assert.equal(moduleLoadLoss(OBSERVED_STDERR.slice(-120)), "it could not load its own modules (ERR_PACKAGE_PATH_NOT_EXPORTED)", "a tail that lost its first lines");
  for (const [program, code] of [["esmGone", "ERR_MODULE_NOT_FOUND"], ["cjsGone", "MODULE_NOT_FOUND"], ["subpathGone", "ERR_PACKAGE_PATH_NOT_EXPORTED"]] as const) {
    const { error, rows } = await childThatRuns(PROGRAMS[program]);
    assert.ok(error instanceof RunChildLostError, String(error));
    assert.ok(error.message.startsWith(`run child lost: it could not load its own modules (${code}): Error`), error.message);
    const cycle = runChildModeEvidence(rows).current;
    assert.deepEqual([cycle.lost, cycle.roundTrips], [1, 0], "the run-child evidence still counts the child as lost");

    // The engine is rebuilt while the daemon waits: both tasks then build.
    const { summary, rows: daemonRows, calls, merged } = await daemonWith((start) => (start <= 2 ? error : undefined));
    assert.notEqual(summary.stopReason, "error", summary.stopDetail);
    assert.deepEqual([...merged].sort(), ["W9-T1", "W9-T2"], calls.join());
    assert.ok(!daemonRows.some((row) => row.step === "daemon.lane_failed"), "no task is charged");
  }
  // A child whose run path fails to load after its first status says so in that status.
  const late = throughStatus(await packageGone());
  const { summary } = await daemonWith(() => late);
  assert.notEqual(summary.stopReason, "error", summary.stopDetail);
});

test("W1-T9854: a child that never loads is tried ever less often, and its cause is reported once", async () => {
  const errors = [await childThatRuns(PROGRAMS.cjsGone), await childThatRuns(PROGRAMS.cjsGone)].map(({ error }) => error);
  assert.equal(errors[0]!.message, errors[1]!.message, "two runs lost to one cause say the same");
  const { summary, calls, sleeps, escalations } = await daemonWith((start) => errors[start % 2], 6);
  assert.notEqual(summary.stopReason, "error", summary.stopDetail);
  assert.deepEqual(sleeps, [1_000, 2_000, 4_000, 8_000, 16_000, 32_000]);
  assert.equal(calls.length, sleeps.length, "one start for each wait");
  assert.equal(escalations.length, 1, escalations.join("\n"));
});

test("W1-T9854: invariant:other-failures-unchanged — a failure with no module-load code is charged as before", async () => {
  // A child that fails for another reason, by its own status: the daemon stops, and the run's cause and strike stay.
  const quoting = new Error("the worker said: Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'");
  for (const failure of [new TypeError("cannot read the plan"), quoting, Object.assign(new Error("no such file"), { code: "ENOENT" })]) {
    const { summary, calls } = await daemonWith(() => throughStatus(failure));
    assert.deepEqual([summary.stopReason, summary.stopDetail, calls.length], ["error", `W9-T1: ${failure.message}`, 1]);
  }
  const verdict = await verdictOf(quoting);
  assert.deepEqual([verdict.verdict, verdict.stage, verdict.cause], ["failed", "run.error", "run-error"]);
  assert.equal(isEnvironmentalBlock(verdict.verdict, verdict.stage, verdict.cause), false);
  assert.equal(dispatchesWithoutNewOwnedPr(rowsAroundVerdict(verdict), "W9-T1"), 1, "it is a strike");
  assert.equal(latestIndependentFailureBlock(rowsAroundVerdict(verdict), "W9-T1", undefined, Date.parse(String(verdict.ts)) + 1_000), false);

  // A lost child with no such code at the end of its stderr, or one that had already started, is an ordinary loss: the
  // daemon never reads it as a blocked toolchain. What it does with an ordinary loss is not this test's to say.
  for (const { error, rows } of [
    await childThatRuns(PROGRAMS.otherError), await childThatRuns(PROGRAMS.quoted), await childThatRuns(PROGRAMS.silent),
    await childThatRuns(PROGRAMS.subpathGone, true),
  ]) {
    assert.match(error.message, /^run child run-W9-T1-\S+ lost: the child exited \(1\) in state /);
    assert.equal(runChildModeEvidence(rows).current.lost, 1);
    assert.equal((error as { reasonClass?: unknown }).reasonClass, undefined);
    const { rows: daemonRows, escalations, calls } = await daemonWith(() => error);
    assert.ok(calls.length >= 1, "the daemon started the task");
    assert.deepEqual([daemonRows.filter((row) => row.step === "daemon.spawn_infra_blocked"), escalations], [[], []]);
  }
});
