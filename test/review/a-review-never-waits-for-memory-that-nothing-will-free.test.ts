/**
 * W1-T18794: two reasons a green pull request waited for its review on a small container. A review that runs in a fresh
 * tree is a process of its own, but the daemon did not note it, so its memory was counted in the working set and charged
 * again. And a review that does not fit waited even when nothing was running whose end could free any room.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { reviewMemoryHighVerdict, type DaemonCgroupMemoryReading } from "#src/lib/review-capacity.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { ReviewMemoryHighReaders } from "#src/lib/sweep.js";
import { spawnRmdReviewForFreshTree } from "#test/helpers/run-task-test.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { DEFAULT_SWEEP_POLICY, runSweep, withFullSweepRepairAdmission, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

const NOW = Date.parse("2026-12-24T23:30:00Z");
const ESTIMATE = 1_539;
const HIGH = 3_952;
const POLICY = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 4, reviewLaneMin: 4, reviewLaneMax: 4 };

function greenPr(prNumber: number): OpenPrView {
  return { prNumber, prUrl: `https://github.com/acme/fixture/pull/${prNumber}`, taskId: `W1-T${prNumber}`, reviewState: "none",
    checksState: "green", unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(NOW - 60_000).toISOString(),
    headSha: `head${prNumber}`, autoMergeArmed: false, isPlanFiling: false, createdAt: new Date(NOW - 600_000).toISOString() };
}

function bounded(workingSetMib: number): DaemonCgroupMemoryReading {
  return { kind: "bounded", cgroupDir: "/sys/fs/cgroup", highMib: HIGH, currentMib: workingSetMib, workingSetMib };
}

/** A daemon with `workers` other workers whose container already uses `workingSetMib`. `held` maps a pid to its tree's MiB. */
function daemon(t: TestContext, at: { workingSetMib: number; workers?: number; held?: ReadonlyMap<number, number> },
  runReview: (prNumber: number) => Promise<unknown> = async () => undefined) {
  const { dir } = ownedFixtureDir(t, "t18794-pass");
  const started: number[] = [];
  const reviewMemoryHigh: ReviewMemoryHighReaders = { read: () => bounded(at.workingSetMib), estimateMib: () => ESTIMATE,
    residents: (pids) => pids.flatMap((pid) => at.held?.has(pid) ? [{ pid, mib: at.held.get(pid)! }] : []) };
  const deps: SweepDeps = withFullSweepRepairAdmission({ log: () => {}, arm: () => "armed", close: () => {}, dispatchFix: () => {},
    escalate: () => {}, ledgerPath: join(dir, "ledger.ndjson"), runId: "SWEEP-T18794", now: () => NOW, reviewMemoryHigh,
    readActiveWorkerCount: () => at.workers ?? 0,
    postReview: async (pr) => { started.push(pr.prNumber); await runReview(pr.prNumber); } });
  const standDown = (prNumber: number): string => String(readLedgerLines(deps.ledgerPath)
    .findLast((row) => row.step === "sweep.disposed" && row.pr_number === prNumber)?.stand_down_reason);
  return { started, standDown, pass: (...prNumbers: number[]) => runSweep(prNumbers.map(greenPr), deps, POLICY),
    passOf: (prs: OpenPrView[]) => runSweep(prs, deps, POLICY) };
}

/** A reviewer tree whose `bin/rmd` says its pid and runs until `stop` exists. */
function freshTree(t: TestContext) {
  // Registered before the folder's own removal: the child must see `stop` and end before its folder goes.
  let stop = "";
  let running: Promise<unknown> | undefined;
  t.after(async () => { writeFileSync(stop, ""); await running; });
  const { dir } = ownedFixtureDir(t, "t18794-tree");
  stop = join(dir, "stop");
  const pidFile = join(dir, "pid");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "rmd"), `#!/bin/sh\necho $$ > ${pidFile}.tmp && mv ${pidFile}.tmp ${pidFile}\nwhile [ -d ${dir} ] && [ ! -e ${stop} ]; do sleep 0.05; done\n`);
  chmodSync(join(dir, "bin", "rmd"), 0o755);
  return {
    run: () => running = spawnRmdReviewForFreshTree(dir, ["195"]),
    pid: async () => {
      for (let i = 0; i < 1_000 && !existsSync(pidFile); i++) await delay(20);
      return Number(readFileSync(pidFile, "utf8"));
    },
    end: () => writeFileSync(stop, ""),
  };
}

test("W1-T18794 criterion 1: a review in a fresh tree is charged its learned peak less what its own process holds", async (t) => {
  const tree = freshTree(t);
  const held = new Map<number, number>();
  // 2,300 in use, of which the running review holds 1,500: with its other 39 a second review comes to 3,878.
  const host = daemon(t, { workingSetMib: 2_300, held }, (prNumber) => prNumber === 195 ? tree.run() : Promise.resolve());
  const first = host.pass(195);
  const pid = await tree.pid();
  await host.pass(193);
  assert.match(host.standDown(193), /1 admitted review\(s\) still running charged 1539 MiB \+/, "setup: nothing readable keeps the whole charge");
  held.set(pid, 1_500);
  await host.pass(193);
  assert.deepEqual(host.started, [195, 193], host.standDown(193));
  tree.end();
  await first;
});

test("W1-T18794 criterion 2: with nothing running one review that would never fit is started, and only one", async (t) => {
  const host = daemon(t, { workingSetMib: 3_055 }, () => delay(50));
  await host.pass(193, 195);
  assert.equal(host.started.length, 1, "3,055 + 1,539 is over 3,952, and no running work will free the difference");
  const waits = [193, 195].find((prNumber) => prNumber !== host.started[0])!;
  assert.match(host.standDown(waits), /memory\.high headroom .* 1 admitted review\(s\) still running/, "the second waits for the first");
});

test("W1-T18794 criterion 3: invariant:running-work-is-waited-for - a review that does not fit waits while other work runs", async (t) => {
  const host = daemon(t, { workingSetMib: 3_055, workers: 1 });
  await host.pass(193);
  assert.deepEqual(host.started, []);
  assert.match(host.standDown(193), /0 admitted review\(s\) still running .* = 4594 MiB > memory\.high 3952 MiB/);
  // A plan review has a lane of its own and is charged nothing here, and it is running work all the same.
  let endPlan = (): void => {};
  const planRuns = new Promise<void>((resolve) => { endPlan = resolve; });
  const mixed = daemon(t, { workingSetMib: 3_055 }, (prNumber) => prNumber === 200 ? planRuns : Promise.resolve());
  const both = mixed.passOf([{ ...greenPr(200), isPlanFiling: true }, greenPr(193)]);
  for (let i = 0; i < 500 && !/memory\.high headroom/.test(mixed.standDown(193)); i++) await delay(10);
  assert.deepEqual(mixed.started, [200], "the code review waits while only a plan review runs");
  endPlan();
  await both;
  const charge = { admittedChargeMib: 0, candidateMib: ESTIMATE, nothingRunning: true };
  assert.equal(reviewMemoryHighVerdict(bounded(3_055), { ...charge, admitted: 1 }).admit, false, "a running review is running work");
  assert.deepEqual(reviewMemoryHighVerdict(bounded(3_055), { ...charge, admitted: 0 }), { admit: true, why: "nothing-to-wait-for" });
  assert.deepEqual(reviewMemoryHighVerdict(bounded(1_000), { ...charge, admitted: 0 }), { admit: true, why: "fits" });
});
