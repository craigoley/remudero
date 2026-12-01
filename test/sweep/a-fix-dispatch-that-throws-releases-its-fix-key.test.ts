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
import { drainDetachedSweepActions, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";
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
