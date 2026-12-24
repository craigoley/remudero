/**
 * W1-T18465: a review running inside the daemon has no process of its own, so the memory.high check charged its whole
 * learned peak although its reviewer and its proofs were already in the working set. On Console (12-23, memory.high
 * 3,867 MiB) two running reviews were always charged 1,690 MiB and a picked third was put back 101 times.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { reviewAdmissionCharge } from "#src/lib/host-memory-admission.js";
import type { DaemonCgroupMemoryReading } from "#src/lib/review-capacity.js";
import { asyncProofSpawnerWith, setProofSandboxForTests } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { inFlightFullReviewCount, type ReviewMemoryHighReaders } from "#src/lib/sweep.js";
import { killProcessGroup } from "#src/lib/worker-containment.js";
import { CLAUDE_BIN_ENV_OVERRIDE, createClaudeExecutableCache, spawnWorker } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { DEFAULT_SWEEP_POLICY, runSweep, withFullSweepRepairAdmission, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

const NOW = Date.parse("2026-12-23T18:00:00Z");
const ESTIMATE = 800;
const POLICY = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 4, reviewLaneMin: 4, reviewLaneMax: 4 };

function greenPr(prNumber: number): OpenPrView {
  return { prNumber, prUrl: `https://github.com/acme/fixture/pull/${prNumber}`, taskId: `W1-T${prNumber}`, reviewState: "none",
    checksState: "green", unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(NOW - 60_000).toISOString(),
    headSha: `head${prNumber}`, autoMergeArmed: false, isPlanFiling: false, createdAt: new Date(NOW - 600_000).toISOString() };
}

/** A daemon whose reviews run in this process. `held` maps a live pid to the MiB its tree holds. */
function daemon(t: TestContext, highMib: number, held: ReadonlyMap<number, number>, runReview: (prNumber: number) => Promise<void>) {
  const { dir } = ownedFixtureDir(t, "t18465-pass");
  const started: number[] = [];
  const asked: number[][] = [];
  const reading: DaemonCgroupMemoryReading = { kind: "bounded", cgroupDir: "/sys/fs/cgroup", highMib, currentMib: 2_000, workingSetMib: 2_000 };
  const reviewMemoryHigh: ReviewMemoryHighReaders = { read: () => reading, estimateMib: () => ESTIMATE,
    residents: (pids) => {
      asked.push([...pids]);
      return pids.flatMap((pid) => held.has(pid) ? [{ pid, mib: held.get(pid)! }] : []);
    } };
  const deps: SweepDeps = withFullSweepRepairAdmission({ log: () => {}, arm: () => "armed", close: () => {}, dispatchFix: () => {},
    escalate: () => {}, ledgerPath: join(dir, "ledger.ndjson"), runId: "SWEEP-T18465", now: () => NOW, reviewMemoryHigh,
    postReview: async (pr) => { started.push(pr.prNumber); await runReview(pr.prNumber); } });
  const standDown = (prNumber: number): unknown => readLedgerLines(deps.ledgerPath)
    .findLast((row) => row.step === "sweep.disposed" && row.pr_number === prNumber)?.stand_down_reason;
  return { started, asked, standDown, pass: (prNumber: number) => runSweep([greenPr(prNumber)], deps, POLICY) };
}

async function until(what: string, ready: () => boolean): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    if (ready()) return;
    await delay(20);
  }
  assert.fail(`never happened: ${what}`);
}

/** A process that says its pid and then runs until `stop` exists. */
const child = (pidFile: string, stop: string): string => `const fs = require("node:fs");
  fs.writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, String(process.pid)); fs.renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});
  setInterval(() => { if (fs.existsSync(${JSON.stringify(stop)})) process.exit(0); }, 20);`;

/** One review with two real proofs, each in its own process, started by the review's own proof spawner. */
function proofReview(t: TestContext) {
  let stop!: string;
  // Registered before the folder is, so a test that fails early still ends its proofs before the folder goes.
  t.after(() => writeFileSync(stop, ""));
  const { dir } = ownedFixtureDir(t, "t18465-proofs");
  stop = join(dir, "stop");
  const files = [join(dir, "first"), join(dir, "second")];
  // Without a pid namespace of its own, a proof child knows the pid this process sees.
  setProofSandboxForTests({ mode: "unsandboxed", reason: "fixture" });
  t.after(() => setProofSandboxForTests());
  const spawn = asyncProofSpawnerWith(async () => ({ release() {} }));
  let end!: () => void;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  t.after(() => end());
  return {
    run: async () => {
      await Promise.all(files.map((file) => spawn(process.execPath, ["-e", child(file, stop)], dir, 60_000)));
      await ended;
    },
    pids: async () => {
      await until("both proofs run", () => files.every((file) => existsSync(file)));
      return files.map((file) => Number(readFileSync(file, "utf8")));
    },
    finishProofs: () => writeFileSync(stop, ""), end,
  };
}

test("W1-T18465 criterion 1: a review inside the daemon is charged its learned peak less what its own proofs hold", async (t) => {
  const review = proofReview(t);
  const held = new Map<number, number>();
  // 2,000 in use + 800 for a second review leaves 400 for what the first may still take.
  const host = daemon(t, 3_200, held, (prNumber) => prNumber === 41_001 ? review.run() : Promise.resolve());
  const first = host.pass(41_001);
  const pids = await review.pids();

  await host.pass(41_002);
  assert.deepEqual(host.started, [41_001], "with nothing readable the first review keeps its whole charge");
  assert.match(String(host.standDown(41_002)), /1 admitted review\(s\) still running charged 800 MiB \+/);

  held.set(pids[0]!, 300).set(pids[1]!, 200);
  await host.pass(41_002);
  assert.deepEqual(host.asked.at(-1)?.toSorted(), pids.toSorted(), "exactly the review's own processes are read");
  assert.deepEqual(host.started, [41_001, 41_002], "500 of its 800 MiB are in the working set already");
  review.finishProofs();
  review.end();
  await first;
});

test("W1-T18465 criterion 2: the reviewer a review starts inside the daemon counts as that review's own process", async (t) => {
  const { dir } = ownedFixtureDir(t, "t18465-reviewer");
  const pidFile = join(dir, "reviewer"), stop = join(dir, "stop"), settingsFile = join(dir, "worker.json");
  writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }));
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  t.after(() => release());
  // Only the model is replaced: the process is started by the containment `spawnWorker` installed.
  const queryFn = (({ options }: { options: Options }) => (async function* () {
    const reviewer = options.spawnClaudeCodeProcess!({ command: process.execPath, args: ["-e", child(pidFile, stop)], cwd: dir,
      env: options.env!, signal: new AbortController().signal }) as unknown as { pid: number };
    t.after(() => { killProcessGroup(reviewer.pid); });
    await released;
    yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "fixture", total_cost_usd: 0, num_turns: 1 };
  })()) as never;
  const held = new Map<number, number>();
  const host = daemon(t, 3_200, held, async (prNumber) => {
    if (prNumber !== 41_011) return;
    await spawnWorker({ cwd: dir, permissionMode: "bypassPermissions", settingsFile, prompt: "fixture review", workerClass: "review",
      config: { claudeBin: "/unused", root: dir } as never, egress: { mode: "off" }, queryFn,
      claudeExecutable: { cache: createClaudeExecutableCache(), deps: { env: { [CLAUDE_BIN_ENV_OVERRIDE]: "/fake/claude" }, home: dir,
        exists: () => true, canExecute: () => true, locations: [] } },
      keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4102444800000 } }) } });
  });
  const first = host.pass(41_011);
  await until("the reviewer runs", () => existsSync(pidFile));
  held.set(Number(readFileSync(pidFile, "utf8")), 500);
  await host.pass(41_012);
  assert.deepEqual(host.started, [41_011, 41_012]);
  release();
  await first;
});

test("W1-T18465 criterion 3: invariant:only-its-own-processes — a process that ended, or that no review started, lowers no charge", async (t) => {
  const review = proofReview(t);
  const held = new Map<number, number>([[process.pid, 5_000]]);
  const host = daemon(t, 3_200, held, (prNumber) => prNumber === 41_021 ? review.run() : Promise.resolve());
  const first = host.pass(41_021);
  const pids = await review.pids();
  // The proofs end while the review goes on. Their pids may be reused by anything, so they stop counting for it.
  review.finishProofs();
  await until("the proofs ended", () => pids.every((pid) => { try { process.kill(pid, 0); return false; } catch { return true; } }));
  for (const pid of pids) held.set(pid, 500);
  await delay(50);
  assert.equal(inFlightFullReviewCount(), 1, "setup: the review itself still runs");
  await host.pass(41_022);
  assert.deepEqual(host.started, [41_021]);
  assert.match(String(host.standDown(41_022)), /still running charged 800 MiB \+/);
  // A review with no process of its own is measured by nobody else's.
  assert.deepEqual(reviewAdmissionCharge([[]], ESTIMATE, [{ pid: process.pid, mib: 5_000 }]), { chargeMib: ESTIMATE, measured: 0, measuredMib: 0 });
  review.end();
  await first;
});

test("W1-T18465 criterion 4: invariant:the-limit-stays — a correctly counted review that would cross memory.high still waits", async (t) => {
  const review = proofReview(t);
  const held = new Map<number, number>();
  // Counted right, the sum is 2,000 + 300 + 800 = 3,100 MiB: one more than fits.
  const host = daemon(t, 3_099, held, (prNumber) => prNumber === 41_031 ? review.run() : Promise.resolve());
  const first = host.pass(41_031);
  const pids = await review.pids();
  held.set(pids[0]!, 300).set(pids[1]!, 200);
  await host.pass(41_032);
  assert.deepEqual(host.started, [41_031]);
  assert.match(String(host.standDown(41_032)), /charged 300 MiB \(1 measured, their 500 MiB RSS already in the working set\) \+ .* = 3100 MiB > memory\.high 3099 MiB/);
  // A review that already holds more than its learned peak is charged nothing more, never less than nothing.
  assert.equal(reviewAdmissionCharge([[1, 2]], ESTIMATE, [{ pid: 1, mib: 700 }, { pid: 2, mib: 700 }]).chargeMib, 0);
  review.finishProofs();
  review.end();
  await first;
});
