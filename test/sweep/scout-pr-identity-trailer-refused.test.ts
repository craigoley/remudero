import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendLedger, rotateLedger, type LedgerLine } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.now();
const SHA = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const REFUSED = "pr.identity_trailer.refused";
type Row = Record<string, unknown>;

function pr(overrides: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 50, prUrl: "https://github.com/acme/repo/pull/50", headSha: SHA,
    headRefName: "codex/scratch", checksState: "red", reviewState: "none",
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(NOW).toISOString(),
    ciFailures: [{ name: "head-identity-gate", logTail: "unidentified head" }, { name: "ci", logTail: "typecheck failed" }],
    ...overrides,
  };
}

const identityOnly = { ciFailures: [{ name: "head-identity-gate", logTail: "unidentified head" }] };

/** A sweep over a real ledger file, so the once-per-hold read and rotation are the production ones. */
function harness() {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}identity-refused-`));
  const ledgerPath = join(dir, "ledger.ndjson");
  const append = (path: string, row: Row) => appendLedger(path, row as LedgerLine, { ceilingBytes: Number.MAX_SAFE_INTEGER });
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, escalate: () => {}, dispatchFix: () => {},
    runId: "trailer-test", ledgerPath, now: () => NOW,
    readLedger: readLedgerLines, appendLine: append,
  };
  return {
    dir, ledgerPath, deps, append,
    refusals: () => readLedgerLines(ledgerPath).filter(row => row.step === REFUSED),
    sweep: (original = pr()) => runSweep([original], deps, DEFAULT_SWEEP_POLICY),
  };
}

test("W1-T19149: pr.identity_trailer.refused no longer recurs", async () => {
  const h = harness();
  try {
    for (let pass = 0; pass < 4; pass++) await h.sweep();
    assert.deepEqual(h.refusals().map(row => row.reason), ["other reds present"]);

    // Rotation retains the row in the live ledger, so a standing hold is not written again after it.
    const ceiling = statSync(h.ledgerPath).size * 4;
    const noise = JSON.stringify({ step: "ci.polling", run_id: "noise", task_id: "W1-NOISE", detail: "x".repeat(64) }) + "\n";
    appendFileSync(h.ledgerPath, noise.repeat(Math.ceil(ceiling / noise.length) + 50));
    assert.equal(rotateLedger(h.ledgerPath, { ceilingBytes: ceiling }).rotated, true);
    assert.equal(h.refusals().length, 1, "rotation keeps the hold's row in the live ledger");
    await h.sweep();
    await h.sweep();
    assert.equal(h.refusals().length, 1);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("W1-T19149: pr.identity_trailer.refused no longer recurs for a refused trailer plan either", async () => {
  const h = harness();
  try {
    let pass = 0;
    let pendingChecks: string[] = [];
    let judged = () => `activity judge chose wait: {"wait":0.${60 + pass},"trailer":0.${40 - pass}}`;
    h.deps.headRehome = {
      observe: async original => ({ ...original, state: "open", title: "fix: x", body: "", changedFiles: ["a.ts"],
        commitMessages: ["fix: x"], activity: [], pendingChecks }),
      judgeQuiet: async () => ({ quiet: false, reason: judged() }),
      readHead: async () => SHA,
      appendIdentityCommit: async () => NEW_HEAD,
    };
    // The production judge puts its scores in the reason, and they differ from pass to pass.
    for (; pass < 3; pass++) await h.sweep(pr(identityOnly));
    assert.equal(h.refusals().length, 1);
    assert.match(String(h.refusals()[0].reason), /chose wait: \{"wait":0\.60/);

    // A judge that stops answering is a different hold, recorded once whatever detail it gives.
    judged = () => `quietness judge unavailable: attempt ${pass}`;
    for (; pass < 6; pass++) await h.sweep(pr(identityOnly));
    assert.equal(h.refusals().length, 2);

    // So is waiting on checks, while the list of pending names shrinks.
    for (const names of [["ci", "lint"], ["lint"]]) {
      pendingChecks = names;
      await h.sweep(pr(identityOnly));
    }
    assert.deepEqual(h.refusals().slice(2).map(row => row.reason), ["checks unfinished: ci, lint"]);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("W1-T19149: the symptom is still recorded when its failure occurs", async () => {
  const h = harness();
  try {
    await h.sweep();
    await h.sweep(pr({ headSha: NEW_HEAD }));
    await h.sweep(pr({ prNumber: 60, prUrl: "https://github.com/acme/repo/pull/60" }));
    assert.deepEqual(h.refusals().map(row => [row.from_pr, row.head_sha]), [[50, SHA], [50, NEW_HEAD], [60, SHA]]);
    // The same head failing for a different reason: the trailer effects are not wired.
    await h.sweep(pr(identityOnly));
    assert.equal(h.refusals().length, 4);
    assert.match(String(h.refusals()[3].reason), /identity trailer effects not wired/);
    // A thrown attempt is a new failure each time it happens, so each one is recorded.
    await h.sweep(pr(identityOnly));
    assert.equal(h.refusals().length, 5);
    // An earlier hold that returns after a different refusal on the same head is a new occurrence.
    await h.sweep();
    assert.equal(h.refusals().length, 6);
    assert.equal(h.refusals()[5].reason, "other reds present");
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});
