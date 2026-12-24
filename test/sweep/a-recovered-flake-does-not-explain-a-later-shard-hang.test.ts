// W1-T17690 — a pool failure that recovered does not explain a hang in a later pool.
//
// The pool fails, its isolated re-run passes, and a later run leaves one file unfinished until the job is
// cancelled. The recovered failure is not the hang's cause, so the shard keeps its one bounded requeue.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { extractCiFailureRegion } from "#src/lib/tick-read-worker.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  deterministicTimeoutSignature,
  runSweep,
  type CancelledRequiredCheck,
  type OpenPrView,
  type SweepDeps,
} from "#test/helpers/sweep-test.js";

const NOW = Date.parse("2026-10-11T13:40:00Z");
const HEAD = "abc123def456";
const SHARD = "ci-shard (3/8)";
const HUNG = "test/hung.test.ts";
const RERUN_ATTEMPT = "11111111-1111-1111-1111-111111111111";
const LATER_ATTEMPT = "22222222-2222-2222-2222-222222222222";

const diagnostic = (attemptId: string, phase: string, file: string): string =>
  `RMD-TEST-FILE-DIAGNOSTIC ${JSON.stringify({ diagnosticVersion: 1, attemptId, sequence: 1, phase, elapsedMs: 1, file })}`;

const stamp = (lines: readonly string[]): string =>
  lines.map((line, i) => `2026-10-11T12:10:${String(i % 60).padStart(2, "0")}.0000000Z ${line}`).join("\n");

const RECOVERED_POOL = [
  "not ok 41 - the recovered flake",
  "  ---",
  "  ...",
  "pure-test-pool: the pool of 12 file(s) failed (status 1); re-running them isolated once.",
  diagnostic(RERUN_ATTEMPT, "dequeued", "test/flaky.test.ts"),
  diagnostic(RERUN_ATTEMPT, "completed", "test/flaky.test.ts"),
  "pure-test-pool: rerun run complete — 12/12 file(s) reported, # tests 90, # fail 0.",
];
const LATER_HANG = [
  diagnostic(LATER_ATTEMPT, "dequeued", "test/quick.test.ts"),
  diagnostic(LATER_ATTEMPT, "completed", "test/quick.test.ts"),
  diagnostic(LATER_ATTEMPT, "dequeued", HUNG),
  ...Array.from({ length: 40 }, (_, i) => `later pool output ${i}`),
];
const CANCEL = "##[error]The operation was canceled.";

const HUNG_LATER_LOG = stamp([...RECOVERED_POOL, ...LATER_HANG, CANCEL]);
const NO_LATER_POOL_LOG = stamp([...RECOVERED_POOL, CANCEL]);

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function view(logTail: string): OpenPrView {
  return {
    prNumber: 101,
    prUrl: "https://github.com/craigoley/remudero/pull/101",
    taskId: "W1-TX",
    reviewState: "none",
    checksState: "red",
    unmetCriteria: [],
    priorStrikes: 0,
    lastActivityAt: new Date(NOW).toISOString(),
    headSha: HEAD,
    headRefName: "run-unfiled-1791718425961",
    autoMergeArmed: false,
    ciFailures: [{ name: SHARD, logTail, conclusion: "CANCELLED" }],
    cancelledRequiredChecks: [{ name: SHARD, jobId: "9001" }],
  };
}

function fakeDeps(over: Partial<SweepDeps> = {}) {
  const requeued: string[] = [];
  const escalated: Array<{ check: CancelledRequiredCheck; reason: string }> = [];
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17690-`));
  dirs.push(dir);
  const deps: SweepDeps = {
    arm: () => {},
    close: () => {},
    dispatchFix: () => {},
    escalate: () => {},
    requeueCheck: async (_pr, check) => {
      requeued.push(check.name);
    },
    escalateCancelledCheck: async (_pr, check, reason) => {
      escalated.push({ check, reason });
    },
    ledgerPath: join(dir, "ledger.ndjson"),
    runId: "SWEEP-W1-T17690",
    now: () => NOW,
    ...over,
  };
  return { deps, requeued, escalated };
}

test("W1-T17690 criterion 1: a recovered pool failure does not explain a hang in a later pool", async () => {
  // The shortened tail is what the sweep really reads: it lifts the pool's lines and the hung file's line to the top.
  const shortened = extractCiFailureRegion(HUNG_LATER_LOG, 20);
  assert.match(shortened, /retained from earlier in this job/);
  assert.match(shortened, /not ok 41 - the recovered flake/);

  for (const log of [HUNG_LATER_LOG, shortened]) {
    assert.equal(deterministicTimeoutSignature(log), undefined);
  }

  const { deps, requeued } = fakeDeps();
  await runSweep([view(shortened)], deps);
  assert.deepEqual(requeued, [SHARD], "the frozen shard gets its one bounded requeue");
  const ledger = readFileSync(deps.ledgerPath, "utf8");
  assert.match(ledger, /"sweep\.check_requeued"/);
  assert.doesNotMatch(ledger, /"sweep\.check_requeue\.skipped"/);
});

test("W1-T17690 invariant: a recovered pool with no later pool keeps its signature", () => {
  for (const log of [NO_LATER_POOL_LOG, extractCiFailureRegion(NO_LATER_POOL_LOG, 20)]) {
    assert.equal(deterministicTimeoutSignature(log), "pool failure: the recovered flake fails pooled, passes isolated");
  }
});

test("W1-T17690 invariant: a repeat cancellation is not re-queued", async () => {
  const { deps, requeued, escalated } = fakeDeps({
    readLedger: () => [{ step: "sweep.check_requeued", head_sha: HEAD, check_name: SHARD }],
  });
  await runSweep([view(extractCiFailureRegion(HUNG_LATER_LOG, 20))], deps);
  assert.deepEqual(requeued, []);
  assert.equal(escalated.length, 1);
  assert.match(escalated[0]!.reason, /cancelled again/);
});
