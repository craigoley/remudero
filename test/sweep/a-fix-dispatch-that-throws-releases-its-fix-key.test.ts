// W1-T15482 — a fix dispatch that throws releases its FIX@head claim.
//
// OBSERVED at origin/main 6a9773a8b: in the light pass, the detached fix dispatch's review-in-flight read threw (the ledger
// path was a directory, so readFileSync raised EISDIR). The pass recorded the throw as its action error with acted:false,
// yet the FIX@head key it had claimed stayed in the process's in-flight set, so every later pass on the same head in the
// same process stood down on "duplicate fix-dispatch key (...) already claimed this pass" with nothing dispatching it.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEQL_BLOCKER_DISPATCH_STEP,
  CODE_SCANNING_FIX_DISPATCH_STEP,
  drainDetachedSweepActions,
  runSweep,
  type OpenPrView,
  type SweepDeps,
} from "#test/helpers/sweep-test.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.now();
const TASK = "W1-T15482";
const DUPLICATE = /duplicate fix-dispatch key .* already claimed this pass/;

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15482-`));
  dirs.push(dir);
  return dir;
}

function view(prNumber: number, over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: TASK, headSha: `${prNumber}aaaa0`,
    reviewState: "failure", checksState: "green", autoMergeArmed: false, priorStrikes: 0,
    lastActivityAt: new Date(NOW - 60 * 60_000).toISOString(), headRefName: `run-${TASK}-1796000000000`,
    unmetCriteria: [{ claim: "a criterion", proof: "unit test: x", met: false, reason: "not done", proof_exec: "not_executable" }],
    ...over,
  };
}

function conflicted(prNumber: number): OpenPrView {
  return view(prNumber, {
    reviewState: "success", unmetCriteria: [], mergeState: "dirty",
    mergeConflict: { files: [{ path: "src/a.ts", oursDeleted: 1, theirsDeleted: 1 }], oursLog: "a ours", theirsLog: "b theirs" },
  });
}

async function pass(pr: OpenPrView, ledgerPath: string, rows: Record<string, unknown>[], hold?: Promise<void>) {
  let dispatched = 0;
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, escalate: () => {}, runId: "SWEEP-W1-T15482", now: () => NOW, detachFixWait: true,
    ledgerPath, readLedger: () => [...rows],
    appendLine: (_path, line) => { rows.push(line as Record<string, unknown>); },
    dispatchFix: async () => { dispatched++; await hold; },
  };
  await runSweep([pr], deps);
  if (hold === undefined) await drainDetachedSweepActions();
  return { dispatched, row: rows.filter(r => r.step === "sweep.disposed" && r.pr_number === pr.prNumber).at(-1)! };
}

test("W1-T15482 criterion 1: a fix dispatch that throws before it detaches releases its fix key for the next pass", async () => {
  for (const [n, pr] of [[0, view(15482)], [1, conflicted(15483)]] as const) {
    // Each case has its own head, so its key is its own. The throwing pass: the ledger path is a directory, so the dispatch's review-in-flight read raises EISDIR.
    const thrown = await pass(pr, scratch(), []);
    assert.equal(thrown.dispatched, 0, `case ${n}: nothing dispatched`);
    assert.equal(thrown.row.acted, false, `case ${n}: ${JSON.stringify(thrown.row)}`);
    assert.match(String(thrown.row.action_error), /EISDIR/, `case ${n}: the throw is the pass's action error`);

    // The next pass on the same head, in the same process, with a readable ledger, dispatches.
    const dir = scratch();
    const ledgerPath = join(dir, "ledger.ndjson");
    const rows: Record<string, unknown>[] = [];
    const next = await pass(pr, ledgerPath, rows);
    assert.doesNotMatch(String(next.row.stand_down_reason), DUPLICATE, `case ${n}: the thrown pass left no claim`);
    assert.equal(next.dispatched, 1, `case ${n}: ${JSON.stringify(next.row)}`);
  }
});

test("W1-T15482 criterion 2: a fix dispatch that detached and is still running keeps its fix key held", async () => {
  let finish!: () => void;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const ledgerPath = join(scratch(), "ledger.ndjson");
  const rows: Record<string, unknown>[] = [];
  try {
    const first = await pass(view(15484), ledgerPath, rows, hold);
    assert.equal(first.dispatched, 1);
    assert.equal(first.row.acted, true, JSON.stringify(first.row));
    const second = await pass(view(15484), ledgerPath, rows, hold);
    assert.equal(second.dispatched, 0, "a live dispatch is never doubled");
    assert.match(String(second.row.stand_down_reason), /duplicate fix-dispatch key|held by its own detached fix dispatch/);
  } finally {
    finish();
    await drainDetachedSweepActions();
  }
});

const ALERT = { ruleId: "js/file-system-race", path: "src/lib/state.ts", line: 88,
  message: "The file may have changed since it was checked." };

/** The code-scanning fix route: a mergeable head whose arm was refused on a new high CodeQL alert read at it. */
function codeScanningPr(headSha: string): { pr: OpenPrView; seed: Record<string, unknown>[] } {
  const prNumber = 15485;
  const prUrl = `https://github.com/o/r/pull/${prNumber}`;
  return {
    pr: { prNumber, prUrl, taskId: TASK, headSha, headRefName: `run-${TASK}-1796000000001`, checksState: "green",
      reviewState: "success", autoMergeArmed: false, isDraft: false, priorStrikes: 0, unmetCriteria: [],
      lastActivityAt: new Date(NOW - 60 * 60_000).toISOString(),
      codeqlHeadAlerts: { headSha, alerts: [{ alertNumber: 400, severity: "high", ...ALERT }] } },
    seed: [
      { ts: new Date(NOW - 50 * 60_000).toISOString(), run_id: "REVIEW-1", task_id: TASK, step: "review.posted", pr_url: prUrl,
        head_sha: headSha, capped: false, plan_only: false },
      { ts: new Date(NOW - 40 * 60_000).toISOString(), run_id: "DAEMON-1", task_id: TASK, step: "automerge.arm_failed",
        lane: "review", outcome: "arm-error-ignored", head_sha: headSha, pr_number: prNumber, pr_url: prUrl,
        error: "security merge blocked: new-high-or-critical-security-alert" },
    ],
  };
}

/** The CodeQL-blocker repair route: an armed head held by a CodeQL review thread on its merge commit. */
function codeqlBlockerPr(headSha: string): { pr: OpenPrView; seed: Record<string, unknown>[] } {
  const prNumber = 15486;
  return {
    pr: { prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: TASK, headSha,
      headRefName: `run-${TASK}-1796000000002`, reviewState: "success", checksState: "green", unmetCriteria: [],
      priorStrikes: 0, lastActivityAt: new Date(NOW - 60 * 60_000).toISOString(), autoMergeArmed: true, isDraft: false,
      mergeState: "clean", mergeable: true, mergeableState: "blocked",
      scannerBlocker: { kind: "codeql-singleton", headSha, mergeCommitSha: "f".repeat(40), alert: { alertNumber: 42, ...ALERT } } },
    seed: [],
  };
}

async function inlinePass(pr: OpenPrView, seed: Record<string, unknown>[], throwOn?: (row: Record<string, unknown>) => boolean) {
  const rows: Record<string, unknown>[] = [];
  const logged: string[] = [];
  let dispatched = 0;
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, postReview: () => {}, escalate: () => {}, runId: "SWEEP-W1-T15482", now: () => NOW,
    ledgerPath: join(scratch(), "ledger.ndjson"), readLedger: () => [...seed, ...rows],
    appendLine: (_path, line) => {
      const row = line as Record<string, unknown>;
      if (throwOn?.(row)) throw new Error("ENOSPC: no space left on device, write");
      rows.push(row);
    },
    log: (step) => { logged.push(step); },
    dispatchFix: async () => { dispatched++; },
  };
  await runSweep([pr], deps);
  await drainDetachedSweepActions();
  return { dispatched, logged, row: rows.filter(r => r.step === "sweep.disposed" && r.pr_number === pr.prNumber).at(-1)! };
}

test("W1-T15482 criterion 3: a claim site that throws between its claim and its dispatch leaves no claim behind", async () => {
  for (const [site, build, step, heads] of [
    ["code-scanning fix route", codeScanningPr, CODE_SCANNING_FIX_DISPATCH_STEP, ["a", "b"]],
    ["CodeQL-blocker repair route", codeqlBlockerPr, CODEQL_BLOCKER_DISPATCH_STEP, ["c", "d"]],
  ] as const) {
    // Positive control, at its own head: the route reaches its dispatch.
    const control = build(heads[0].repeat(40));
    assert.equal((await inlinePass(control.pr, control.seed)).dispatched, 1, `${site}: the route dispatches`);
    const { pr, seed } = build(heads[1].repeat(40));

    // The row the site writes after its claim and before its dispatch cannot be written: the action throws.
    const thrown = await inlinePass(pr, seed, row => row.step === step);
    assert.equal(thrown.dispatched, 0, site);
    assert.match(String(thrown.row.action_error), /ENOSPC/, `${site}: ${JSON.stringify(thrown.row)}`);
    assert.ok(thrown.logged.includes("sweep.fix.claim_released_at_pass_end"), `${site}: the pass released the claim it left`);

    const next = await inlinePass(pr, seed);
    assert.doesNotMatch(String(next.row.stand_down_reason), DUPLICATE, `${site}: the thrown pass left no claim`);
    assert.equal(next.dispatched, 1, `${site}: ${JSON.stringify(next.row)}`);
    assert.equal(next.logged.includes("sweep.fix.claim_released_at_pass_end"), false, `${site}: a dispatched claim is run, never left`);
  }
});
