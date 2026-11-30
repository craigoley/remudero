import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_SWEEP_POLICY, deriveDisposition, inconclusiveLoadLowered, reviewOutcomeTaskIdFor, runSweep, runSweepLightPass,
  type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";

const minute = 60_000;
const began = Date.now();
const pr: OpenPrView = {
  prNumber: 15007, prUrl: "https://github.com/acme/remudero/pull/15007", taskId: "W1-T15007",
  headSha: "a".repeat(40), reviewInputDigest: "b".repeat(64), checksState: "green", reviewState: "pending",
  reviewPendingSince: new Date(began).toISOString(), lastActivityAt: new Date(began).toISOString(),
  unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
};

function posted(view: OpenPrView, now: number, load1 = 40, cannotEvaluate = false) {
  return {
    step: "review.posted", state: "pending", ts: new Date(now).toISOString(),
    task_id: reviewOutcomeTaskIdFor(view), pr_url: view.prUrl, head_sha: view.headSha,
    review_input_digest: view.reviewInputDigest,
    decision_verdict: { state: "pending", ...(cannotEvaluate ? { cannotEvaluate: true } : {}), criteria: [{ met: false, proof_exec: "inconclusive_load",
      load: { start: { load1 }, end: { load1 } } }] },
  };
}

test("W1-T15007 criterion 1: full and light sweeps wait twice as long after each inconclusive rerun", async t => {
  for (const sweep of [runSweep, runSweepLightPass]) {
    const dir = mkdtempSync(join(tmpdir(), "rmd-load-backoff-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledgerPath = join(dir, "ledger.ndjson");
    const view = { ...pr, reviewPendingOwnerDead: true };
    const dispositionRows: Record<string, unknown>[] = [];
    const reviews: number[] = [];
    let now = began;
    let load1 = 40;
    const append = (_path: string, row: Record<string, unknown>) => {
      appendFileSync(ledgerPath, JSON.stringify({ ts: new Date(now).toISOString(), ...row }) + "\n");
      if (row.step === "sweep.disposed") dispositionRows.push(row);
    };
    append(ledgerPath, posted(view, now));
    const deps: SweepDeps = {
      ledgerPath, runId: "proof-load-backoff", now: () => now, sampleLoad: () => ({ load1 }), appendLine: append,
      arm: () => assert.fail("pending review cannot arm"), close: () => assert.fail("unexpected close"),
      dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
      postReview: () => {
        reviews.push(now);
        append(ledgerPath, posted(view, now, load1));
      },
    };
    const pass = () => sweep([view], deps, DEFAULT_SWEEP_POLICY);

    load1 = 30;
    await pass();
    assert.deepEqual(reviews, [began], "the first quieter sweep still retries immediately");

    for (const waitMinutes of [5, 10, 20]) {
      const lastReview = reviews.at(-1)!;
      const priorCount = reviews.length;
      load1 -= 1;
      now = lastReview + minute;
      await pass();
      assert.equal(reviews.length, priorCount, `${sweep.name} must skip this load dip`);
      assert.equal(dispositionRows.at(-1)?.disposition, "wait");
      assert.match(String(dispositionRows.at(-1)?.reason), new RegExp(`${waitMinutes - 1}m remaining`));

      now = lastReview + waitMinutes * minute - 1;
      await pass();
      assert.equal(reviews.length, priorCount, "the quieter sweep waits through the last millisecond");

      now += 1;
      load1 += 1;
      await pass();
      assert.equal(reviews.length, priorCount, "elapsed backoff still requires a strictly lower load");
      load1 -= 1;
      await pass();
      assert.equal(reviews.length, priorCount + 1);
      assert.equal(reviews.at(-1), now, "a quieter sweep can retry as soon as the wait elapses");
    }
  }
});

test("W1-T15007 criterion 2: only consecutive holds for the same head and review input delay retries", () => {
  const earlier = posted(pr, began - minute);
  const latest = posted(pr, began);
  const quieter = () => ({ load1: 20 });
  const retry = (view: OpenPrView, rows: Record<string, unknown>[]) => inconclusiveLoadLowered(view, rows, quieter, began);
  const newHead = { ...pr, headSha: "c".repeat(40) };
  const newInput = { ...pr, reviewInputDigest: "d".repeat(64) };

  assert.equal(retry(pr, [latest]), true);
  assert.equal(inconclusiveLoadLowered(pr, [latest], () => ({ load1: 40 })), false);
  assert.equal(inconclusiveLoadLowered(pr, [latest], () => ({})), false);
  assert.equal(retry(newHead, [earlier, latest, posted(newHead, began)]), true);
  assert.equal(retry(newInput, [earlier, latest, posted(newInput, began)]), true);
  assert.equal(retry(pr, [earlier, posted(newInput, began - 1), latest]), true, "returning to an older digest starts over");
  assert.equal(retry(pr, [earlier, { ...earlier, state: "success" }, latest]), true);
  assert.equal(retry(pr, [earlier, { ...earlier, review_input_digest: undefined }, latest]), true);
  assert.equal(retry(pr, [earlier, latest]), false, "only the uninterrupted series accrues a wait");
});

test("W1-T15007 criterion 2: a first cannot-evaluate load hold keeps main's delivered-hold behavior", async t => {
  for (const sweep of [runSweep, runSweepLightPass]) {
    const dir = mkdtempSync(join(tmpdir(), "rmd-load-backoff-first-cannot-evaluate-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledgerPath = join(dir, "ledger.ndjson");
    const rows: Record<string, unknown>[] = [posted(pr, began, 40, true)];
    const reviews: number[] = [];
    const deps: SweepDeps = {
      ledgerPath, runId: "proof-load-backoff-first-cannot-evaluate", now: () => began,
      sampleLoad: () => ({ load1: 20 }), readLedger: () => rows,
      appendLine: (_path, row) => { rows.push(row); },
      arm: () => assert.fail("pending review cannot arm"), close: () => assert.fail("unexpected close"),
      dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
      postReview: () => { reviews.push(began); },
    };

    await sweep([pr], deps, DEFAULT_SWEEP_POLICY);

    assert.deepEqual(reviews, [], `${sweep.name} must preserve main's first cannot-evaluate hold`);
  }
});

test("W1-T15007 criterion 1 preserves non-review waits while pacing review reruns", () => {
  const dirty = {
    ...pr,
    headRefName: "run-W1-T15007-1795992611591",
    mergeState: "dirty" as const,
    mergeableState: "unknown" as const,
    pendingProofWaitReason: "proof inconclusive under host load 2 times — backoff has 5m remaining",
  };
  const result = deriveDisposition(dirty, DEFAULT_SWEEP_POLICY, began);

  assert.equal(result.disposition, "wait");
  assert.equal(result.blocker, "conflict");
  assert.match(result.reason, /mergeability-unknown/);
  assert.match(result.reason, /escalates after .* passes on this head/);
});

test("W1-T15007 criterion 1 names the backoff while a live review owner is in flight", () => {
  const liveOwner = {
    ...pr,
    pendingProofWaitReason: "proof inconclusive under host load 2 times — backoff has 5m remaining",
  };
  const result = deriveDisposition(liveOwner, DEFAULT_SWEEP_POLICY, began);

  assert.equal(result.disposition, "wait");
  assert.equal(result.blocker, "awaiting-review");
  assert.match(result.reason, /a review is already in flight, waiting/);
  assert.match(result.reason, /backoff has 5m remaining/);
});

test("the claim rechecks the cooldown when another review finishes after sweep selection", async t => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-load-backoff-claim-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const rows: Record<string, unknown>[] = [posted(pr, began)];
  let secondPosted = false;
  const deps: SweepDeps = {
    ledgerPath, runId: "proof-load-backoff-claim", now: () => began, sampleLoad: () => ({ load1: 20 }),
    readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
    actionable: disposition => {
      if (!secondPosted && disposition === "post-review") {
        secondPosted = true;
        rows.push(posted(pr, began, 30));
      }
      return true;
    },
    arm: () => assert.fail("pending review cannot arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: () => assert.fail("the replacement hold must start the cooldown"),
  };
  await runSweep([pr], deps);
  assert.equal(secondPosted, true);
  const disposed = rows.findLast(row => row.step === "sweep.disposed");
  assert.equal(disposed?.disposition, "wait");
  assert.match(String(disposed?.reason), /5m remaining/);
});

test("W1-T15007 criterion 1: a dead-owner cannot-evaluate load hold reaches the claim after a timed-out read", async t => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-load-backoff-cannot-evaluate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const view = { ...pr, reviewPendingOwnerDead: true, reviewPendingOwnerGone: "inconclusive-load" as const };
  const rows: Record<string, unknown>[] = [{
    step: "review.posted", state: "pending", ts: new Date(began - 10 * minute).toISOString(),
    task_id: reviewOutcomeTaskIdFor(view), pr_url: view.prUrl, head_sha: view.headSha,
    review_input_digest: view.reviewInputDigest,
    unknown_reservations: [{ reason: "base-unreadable: timed out" }],
  }, posted(view, began, 40, true)];
  const reviews: number[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "proof-load-backoff-cannot-evaluate", now: () => began,
    sampleLoad: () => ({ load1: 20 }), readLedger: () => rows,
    appendLine: (_path, row) => { rows.push(row); },
    arm: () => assert.fail("pending review cannot arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: () => { reviews.push(began); },
  };

  await runSweep([view], deps);

  assert.deepEqual(reviews, [began], "the action-time claim must admit the first quieter retry");
});
