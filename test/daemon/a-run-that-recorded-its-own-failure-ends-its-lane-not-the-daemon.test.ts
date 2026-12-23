// W1-T18038: a run that wrote its own `failed` verdict and then threw ended the whole daemon. OBSERVED 2026-12-22: one task's
// runs threw "refusing a Codex spawn with no model" and its repository's daemon stopped and restarted on each of them.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";

import type { Config } from "#src/lib/config.js";
import { LANE_DELIVERY_BACKOFF_FLOOR_MS, priorLaneDeliveryParks, runDaemon } from "#src/lib/daemon.js";
import { laneDeliveryFailure, runDrain } from "#src/lib/drain.js";
import { registryFileIO } from "#src/lib/instance-registry-selection.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { fromRunChildFailure, markRunEnded, parseStatus, runEndedBy, toRunChildFailure } from "#src/lib/run-child-contract.js";
import type { RunResult } from "#src/lib/run-result.js";
import type { GitHub } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runTask } from "#test/helpers/run-task-test.js";

const REASON = "refusing a Codex spawn with no model: the account default would run unreviewed";
const NOW = Date.UTC(2026, 11, 23, 12);
type Row = { step: string; extra: Record<string, unknown> };

const planYaml = (ids: readonly string[]): string => ids.map((id) =>
  `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: medium\n  depends_on: []\n  origin: test\n  status: queued\n  files: [src/${id}.ts]\n`).join("");
const planOf = (ids: readonly string[]) => loadPlanFromYaml(planYaml(ids), "run-ended.fixture.yaml");
const merged = (id: string): RunResult => ({ taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" });

function ended(message = REASON, extra: Record<string, unknown> = {}): Error {
  const error = Object.assign(new Error(message), extra);
  markRunEnded(error);
  return error;
}

/** The error as the daemon sees it after a run child wrote it to its status file and the settle loop read it back. */
function throughChild(error: Error): Error {
  const status = parseStatus(JSON.parse(JSON.stringify({
    schema: { major: 1, minor: 3 }, runId: "r", engineSha: "e", entryKind: "bundle", phase: "run", heartbeatAt: 1, state: "failed",
    identity: { pid: 7, startTicks: "1", containerGeneration: { containerId: "c", initStart: "1" } }, failure: toRunChildFailure(error),
  })));
  assert.ok(status.ok, JSON.stringify(status));
  const settlement = fromRunChildFailure(status.value.failure!);
  assert.equal(settlement.kind, "error");
  return (settlement as { error: Error }).error;
}

/** One lane, three tasks, the first of which fails: the lane must be filled again after the failure. */
async function daemonWith(failure: Error, readLedgerLines: () => string[] = () => []) {
  const rows: Row[] = [];
  const calls: string[] = [];
  let idle = 0;
  const summary = await runDaemon(planOf(["W9-T1", "W9-T2", "W9-T3"]), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => calls.includes(id) && id !== "W9-T1",
    readLedgerLines,
    runOne: async (id) => {
      calls.push(id);
      if (id === "W9-T1") throw failure;
      return merged(id);
    },
    sleep: async () => { idle += 1; },
    checkStop: () => (idle > 2 ? "nothing left to start" : undefined),
    now: () => new Date(NOW),
    log: (step, extra = {}) => rows.push({ step, extra }),
  }, { laneCount: 1, max: 3, pollIntervalMs: 1 });
  return { summary, rows, calls };
}

test("a run that recorded its own failure ends its lane, and the daemon goes on to the other tasks", async () => {
  for (const failure of [ended(), throughChild(ended())]) {
    const { summary, rows, calls } = await daemonWith(failure);
    assert.notEqual(summary.stopReason, "error", summary.stopDetail);
    assert.deepEqual(calls, ["W9-T1", "W9-T2", "W9-T3"], "the failed task runs once and its lane is filled again");
    const failed = rows.filter((row) => row.step === "daemon.lane_failed").map((row) => row.extra);
    assert.deepEqual(failed.map((row) => [row.task, row.class, row.error, row.parked_until_ms]),
      [["W9-T1", "run_failed", REASON, NOW + LANE_DELIVERY_BACKOFF_FLOOR_MS]]);
    assert.ok(!rows.some((row) => row.extra.reason === "a lane rejected"), "no lane was closed");
  }
});

test("the failed task's wait outlives a restart and grows with each failure", async () => {
  const first = await daemonWith(ended());
  const ledger = first.rows.map((row) => JSON.stringify({ step: row.step, ...row.extra }));
  assert.equal(priorLaneDeliveryParks(ledger).get("W9-T1")?.consecutive, 1);
  const { calls } = await daemonWith(ended(), () => ledger);
  assert.ok(!calls.includes("W9-T1"), "the next boot leaves the task waiting");
  const expired = ledger.map((line) => line.replace(String(NOW + LANE_DELIVERY_BACKOFF_FLOOR_MS), String(NOW - 1)));
  const { rows } = await daemonWith(ended(), () => expired);
  assert.equal(rows.find((row) => row.step === "daemon.lane_failed")?.extra.backoff_ms, 2 * LANE_DELIVERY_BACKOFF_FLOOR_MS);
});

test("the daemon still stops on an error no run recorded, and on a refused credential", async () => {
  for (const failure of [
    new TypeError(REASON),
    throughChild(new TypeError(REASON)),
    ended("gh: Bad credentials (HTTP 401)"),
    ended("the request was refused", { stderr: "fatal: Authentication failed for 'https://github.com/x/y.git/'" }),
  ]) {
    const { summary } = await daemonWith(failure);
    assert.equal(summary.stopReason, "error", failure.message);
  }
});

test("a drain passes over the failed task and goes on", async () => {
  const calls: string[] = [];
  const summary = await runDrain(planOf(["W9-T1", "W9-T2"]), {
    refreshMerged: () => (id) => calls.includes(id) && id !== "W9-T1",
    runOne: async (id) => {
      calls.push(id);
      if (id === "W9-T1") throw ended();
      return merged(id);
    },
    log: () => {},
  }, { max: 2 });
  assert.notEqual(summary.stopReason, "error", summary.stopDetail);
  assert.deepEqual(calls, ["W9-T1", "W9-T2"]);
});

test("a blocked toolchain is every lane's failure, so it is not taken for one task's", () => {
  assert.equal(laneDeliveryFailure(ended("no worker subscription has headroom", { reasonClass: "blocked_toolchain" })), undefined);
  assert.equal(laneDeliveryFailure(ended())?.failureClass, "run_failed");
  assert.equal(laneDeliveryFailure(ended("Command failed: git push origin HEAD"))?.failureClass, "command_failed", "a more exact class wins");
  assert.equal(laneDeliveryFailure(new Error(REASON)), undefined);
});

test("one failed run closes no other lane: a lane that ends later is filled again", async () => {
  const calls: string[] = [];
  let release = (): void => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const summary = await runDaemon(planOf(["W9-T1", "W9-T2", "W9-T3"]), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => id !== "W9-T1" && calls.includes(id),
    runOne: async (id) => {
      calls.push(id);
      if (id === "W9-T1") throw ended();
      if (id === "W9-T3") release(); // the failed lane took it while W9-T2 was still building
      else await Promise.race([held, new Promise((resolve) => { setTimeout(resolve, 5_000).unref(); })]);
      return merged(id);
    },
    sleep: async () => {},
    now: () => new Date(NOW),
    log: (step, extra = {}) => { if (step === "dispatch.lane_refill_held") calls.push(String(extra.reason)); },
  }, { laneCount: 2, max: 3, pollIntervalMs: 1 });
  assert.notEqual(summary.stopReason, "error", summary.stopDetail);
  assert.deepEqual(calls.slice(0, 3), ["W9-T1", "W9-T2", "W9-T3"]);
});

test("a run that throws writes its failed verdict and marks the error it throws", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}run-ended-`));
  const origin = gitRepo({ bare: true, kind: "run-ended-origin" });
  const seed = gitRepo({ kind: "run-ended-seed" });
  try {
    const planPath = join(root, "tasks.yaml");
    writeFileSync(planPath, planYaml(["W9-T1"]));
    seed.addRemote("origin", origin.dir);
    seed.git("push", "--quiet", "origin", "HEAD:main");
    mkdirSync(join(root, "repos"), { recursive: true });
    renameSync(gitRepo({ cloneFrom: origin.dir, kind: "run-ended-checkout" }).dir, join(root, "repos", "remudero"));
    const github: GitHub = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
    const thrown = await withLiveWritesAllowed(() => runTask("W9-T1", {
      skipGitSync: true, planPath, config: { claudeBin: "/bin/true", root, installRoot: process.cwd() } as Config, github,
      containmentExec: async (token) => ({ transcript: `outside: touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
      isolationExec: async () => ({ transcript: "REPORT", aliasCount: 0, functionCount: 0, costUsd: 0 }),
      spawn: async () => { throw new Error(REASON); },
    })).then(() => undefined, (error: unknown) => error);
    assert.equal((thrown as Error | undefined)?.message, REASON);
    assert.equal(runEndedBy(thrown), true);
    const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(rows.filter((row) => row.step === "verdict").map((row) => [row.verdict, row.stage]), [["failed", "run.error"]]);
  } finally {
    origin.cleanup();
    seed.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

// OBSERVED 2026-12-23: a run child's read of the instance registry timed out, and its daemon stopped.
test("a run whose registry read times out ends its lane, and a registry that is refused still stops the daemon", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}run-registry-`));
  const before = process.env.RMD_SELECTED_INSTANCE_REGISTRY;
  const attempt = (): Promise<Error> => runTask("W9-T1", {}).then(() => assert.fail("the run must not start"), (error: Error) => error);
  try {
    process.env.RMD_SELECTED_INSTANCE_REGISTRY = join(root, "absent.yaml");
    const refused = await attempt();
    assert.match(refused.message, /selected instance registry unavailable/);
    const stopped = await daemonWith(throughChild(refused));
    assert.equal(stopped.summary.stopReason, "error", refused.message);
    mock.method(registryFileIO, "lstat", () => new Promise<never>(() => {}));
    const late = await attempt();
    assert.equal(late.message, "selected instance registry unavailable (timeout)");
    const { summary, calls } = await daemonWith(throughChild(late));
    assert.notEqual(summary.stopReason, "error", summary.stopDetail);
    assert.deepEqual(calls, ["W9-T1", "W9-T2", "W9-T3"]);
  } finally {
    mock.restoreAll();
    if (before === undefined) delete process.env.RMD_SELECTED_INSTANCE_REGISTRY; else process.env.RMD_SELECTED_INSTANCE_REGISTRY = before;
    rmSync(root, { recursive: true, force: true });
  }
});
